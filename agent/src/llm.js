// LLM 适配层：兼容 OpenAI Chat Completions 协议及 DeepSeek（含 reasoning_content / 流式 tool_calls）。
// 支持首字节超时自动重试 1 次（仅在未发出任何流式增量且客户端未主动中止时触发），抗网络偶发抖动。
// 模型名严格读取环境变量（config.model.name / config.model.fastName），代码绝不写死模型名。
import { config } from './config.js';

function resolveCfg({ baseUrl, apiKey, model, fast = false } = {}) {
  const chosenModel = model ?? (fast ? (config.model.fastName || config.model.name) : config.model.name);
  return {
    baseUrl: baseUrl ?? config.model.baseUrl,
    apiKey: apiKey ?? config.model.apiKey,
    model: chosenModel,
  };
}

export function isModelConfigured(overrides = {}) {
  const cfg = resolveCfg(overrides);
  return Boolean(cfg.baseUrl && cfg.apiKey && cfg.model);
}

function modelError(code = 'MODEL_INVALID_RESPONSE', message = '模型响应不完整，请稍后重试。') {
  return Object.assign(new Error(message), { code, status: 502 });
}

function assertFinishReason(reason) {
  if (reason != null && !['stop', 'tool_calls'].includes(reason)) {
    throw modelError('MODEL_INCOMPLETE', '模型未完成本次回复，未执行本步工具。请缩小范围后重试。');
  }
}

function validateCompletion(result, reason) {
  assertFinishReason(reason);
  if (reason === 'tool_calls' && !result.toolCalls.length) throw modelError();
  if (!result.content.trim() && !result.toolCalls.length) throw modelError('MODEL_EMPTY_RESPONSE', '没有收到有效回复，请稍后重试。');
  const ids = new Set();
  for (const call of result.toolCalls) {
    if (!call?.id || ids.has(call.id) || !call.function?.name || (call.type && call.type !== 'function')) throw modelError();
    ids.add(call.id);
  }
  return result;
}

async function readJsonCompletion(res) {
  let data;
  try { data = await res.json(); } catch { throw modelError(); }
  if (data?.error) throw modelError('MODEL_UPSTREAM_ERROR', '模型服务暂时不可用，请稍后重试。');
  const choice = data?.choices?.[0];
  return validateCompletion(normalizeMessagePayload(choice?.message, data?.usage), choice?.finish_reason);
}

function mergeToolCallDelta(acc, deltaCall) {
  const idx = Number.isInteger(deltaCall?.index) ? deltaCall.index : acc.length;
  if (!deltaCall || idx < 0 || idx > acc.length) throw modelError();
  if (!acc[idx]) {
    acc[idx] = {
      id: deltaCall?.id || `call_${idx}`,
      type: deltaCall?.type || 'function',
      function: { name: '', arguments: '' },
    };
  }
  const slot = acc[idx];
  if (deltaCall?.id) slot.id = deltaCall.id;
  if (deltaCall?.type) slot.type = deltaCall.type;
  if (deltaCall?.function?.name) slot.function.name += deltaCall.function.name;
  if (deltaCall?.function?.arguments) slot.function.arguments += deltaCall.function.arguments;
}

function normalizeMessagePayload(message, usage = null) {
  return {
    content: typeof message?.content === 'string' ? message.content : '',
    reasoningContent: typeof message?.reasoning_content === 'string'
      ? message.reasoning_content
      : (typeof message?.reasoning === 'string' ? message.reasoning : ''),
    toolCalls: Array.isArray(message?.tool_calls) ? message.tool_calls : [],
    usage: usage ? {
      inputTokens: Number(usage.prompt_tokens || 0),
      outputTokens: Number(usage.completion_tokens || 0),
      totalTokens: Number(usage.total_tokens || 0),
    } : null,
  };
}

async function singleStreamAttempt({
  cfg,
  payload,
  onTextDelta,
  onReasoningDelta,
  signal,
  doFetch,
  firstByteTimeoutMs,
  totalTimeoutMs,
}) {
  const ctrl = new AbortController();
  let reader;
  let gotFirstByte = false;
  let firstByteTimedOut = false;

  const firstByteTimer = setTimeout(() => {
    if (!gotFirstByte) {
      firstByteTimedOut = true;
      ctrl.abort(new Error('MODEL_FIRST_BYTE_TIMEOUT'));
    }
  }, firstByteTimeoutMs);
  const totalTimer = setTimeout(() => ctrl.abort(new Error('MODEL_TIMEOUT')), totalTimeoutMs);

  const onExternalAbort = () => ctrl.abort(signal.reason || new Error('ABORTED'));
  if (signal) {
    if (signal.aborted) {
      clearTimeout(firstByteTimer);
      clearTimeout(totalTimer);
      const abortErr = new Error('请求已取消');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const res = await doFetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const err = new Error(`模型服务返回 ${res.status}，请稍后重试。`);
      err.status = res.status >= 500 ? 503 : res.status;
      err.code = 'MODEL_UPSTREAM_ERROR';
      err.retryable = res.status >= 500 || res.status === 429 || res.status === 408;
      throw err;
    }

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (!contentType.includes('text/event-stream') || !res.body) {
      gotFirstByte = true;
      clearTimeout(firstByteTimer);
      const out = await readJsonCompletion(res);
      if (out.reasoningContent) onReasoningDelta?.(out.reasoningContent);
      if (out.content) onTextDelta?.(out.content);
      return out;
    }

    reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let content = '';
    let reasoningContent = '';
    const toolCalls = [];
    let usage = null;
    let receivedDone = false;
    let finishReason = null;

    const processLine = (rawLine) => {
      const line = rawLine.trim();
      if (receivedDone || !line || line.startsWith(':')) return;
      if (/^event:\s*error$/i.test(line)) throw modelError('MODEL_UPSTREAM_ERROR', '模型服务中断，请稍后重试。');
      if (!line.startsWith('data:')) return;
      const rawData = line.slice(5).trim();
      if (!rawData) return;
      if (rawData === '[DONE]') {
        receivedDone = true;
        return;
      }
      let chunk;
      try { chunk = JSON.parse(rawData); } catch { throw modelError(); }
      if (chunk?.error) throw modelError('MODEL_UPSTREAM_ERROR', '模型服务中断，请稍后重试。');
      if (chunk?.usage) usage = chunk.usage;
      const choice = chunk?.choices?.[0];
      if (choice?.finish_reason != null) {
        assertFinishReason(choice.finish_reason);
        finishReason = choice.finish_reason;
      }
      const delta = choice?.delta;
      if (!delta) return;
      const rDelta = typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
      if (rDelta) {
        reasoningContent += rDelta;
        onReasoningDelta?.(rDelta);
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        content += delta.content;
        onTextDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) mergeToolCallDelta(toolCalls, tc);
      }
    };

    while (!receivedDone) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!gotFirstByte) {
        gotFirstByte = true;
        clearTimeout(firstByteTimer);
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) processLine(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) processLine(line);
    }

    if (!receivedDone && !finishReason) throw modelError('MODEL_INCOMPLETE');
    return validateCompletion({
      content,
      reasoningContent,
      toolCalls: toolCalls.filter(Boolean),
      usage: usage ? {
        inputTokens: Number(usage.prompt_tokens || 0),
        outputTokens: Number(usage.completion_tokens || 0),
        totalTokens: Number(usage.total_tokens || 0),
      } : null,
    }, finishReason);
  } catch (err) {
    if (signal?.aborted) throw Object.assign(new Error('请求已取消'), { name: 'AbortError' });
    if (!gotFirstByte && !signal?.aborted) {
      err.retryableBeforeFirstByte = firstByteTimedOut || err?.retryable || err?.name === 'TypeError' || err?.code === 'ECONNRESET';
    }
    throw err;
  } finally {
    clearTimeout(firstByteTimer);
    clearTimeout(totalTimer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

/**
 * 原生流式 + Tool Calling 推理请求。
 * 首字节前如遇连接抖动/25s 首字节超时/5xx，自动安全重试 1 次（绝不重复发已输出增量）。
 */
export async function streamModelCompletion({
  messages,
  tools = [],
  temperature = 0.2,
  onTextDelta,
  onReasoningDelta,
  signal,
  baseUrl,
  apiKey,
  model,
  fast = false,
  fetchImpl,
  firstByteTimeoutMs = 25000,
  timeoutMs = 90000,
  maxPreByteRetries = 1,
} = {}) {
  const cfg = resolveCfg({ baseUrl, apiKey, model, fast });
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
    const err = new Error('小满模型服务未配置（缺少 AGENT_MODEL_BASE_URL / AGENT_MODEL_API_KEY / AGENT_MODEL_NAME）');
    err.code = 'MODEL_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }

  const doFetch = fetchImpl || fetch;
  const payload = {
    model: cfg.model,
    messages,
    temperature,
    max_tokens: Number(process.env.AGENT_MAX_OUTPUT_TOKENS) || 4096,
    stream: true,
    stream_options: { include_usage: true },
    ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
  };

  let lastErr;
  for (let attempt = 0; attempt <= maxPreByteRetries; attempt++) {
    try {
      return await singleStreamAttempt({
        cfg,
        payload,
        onTextDelta,
        onReasoningDelta,
        signal,
        doFetch,
        firstByteTimeoutMs,
        totalTimeoutMs: timeoutMs,
      });
    } catch (err) {
      lastErr = err;
      if (attempt < maxPreByteRetries && err?.retryableBeforeFirstByte && !signal?.aborted) {
        await new Promise(r => setTimeout(r, 400));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * 轻量辅助调用（用于自动生成会话标题、长会话上下文摘要），不流式、低温度。
 */
export async function callFastModel({ messages, temperature = 0.1, signal, baseUrl, apiKey, model, fetchImpl, timeoutMs = 20000 } = {}) {
  const cfg = resolveCfg({ baseUrl, apiKey, model, fast: true });
  if (signal?.aborted || !cfg.baseUrl || !cfg.apiKey || !cfg.model) return null;
  const doFetch = fetchImpl || fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await doFetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        temperature,
        max_tokens: Number(process.env.AGENT_FAST_MAX_OUTPUT_TOKENS) || 1024,
        stream: false,
      }),
    });
    if (!res.ok || signal?.aborted) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const result = await readJsonCompletion(res);
    return signal?.aborted || result.toolCalls.length ? null : result;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}
