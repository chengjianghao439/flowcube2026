// 确定性安全策略与通用 R2 业务写入执行闸门：
// 负责权限复核、仓域复核、预检与新鲜度哈希、稳定 X-Request-Key 幂等执行、RESULT_UNKNOWN 断网回执恢复与写后回查。
import { config } from './config.js';
import { checkToolAuthorization, denialReply, isWarehouseInActorScope } from './perms.js';
import { redactSensitiveValue } from './guards.js';

const failure = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

const inProgressCodes = new Set(['REQUEST_IN_PROGRESS', 'OPERATION_REQUEST_PENDING']);

export function proposalStatus(proposal) {
  const code = proposal?.error?.code;
  if (proposal?.status === 'failed' && proposal?.error?.kind !== 'receipt_failure' && (code === 'RECEIPT_NOT_FOUND' || inProgressCodes.has(code))) {
    return 'result_unknown';
  }
  return proposal?.status;
}

export function sanitizeProposalForClient(proposal) {
  if (!proposal) return null;
  return {
    id: proposal.id,
    sessionId: proposal.sessionId,
    messageId: proposal.messageId ?? null,
    toolName: proposal.toolName,
    riskTier: proposal.riskTier,
    status: proposalStatus(proposal),
    revision: proposal.revision,
    preview: proposal.preview,
    expiresAt: proposal.expiresAt,
    result: proposal.result,
    verification: proposal.verification,
    error: proposal.status !== proposalStatus(proposal)
      ? { code: proposal.error.code, message: '原操作结果待核对，请先查询原回执。' }
      : proposal.error,
    exportable: Boolean(proposal.exportModel),
    createdAt: proposal.createdAt,
    updatedAt: proposal.updatedAt,
  };
}

function assertActorWarehouseSnapshot(actor, warehouseIds = []) {
  for (const wid of warehouseIds || []) {
    if (!isWarehouseInActorScope(actor, wid)) {
      throw failure(403, 'WAREHOUSE_SCOPE_DENIED', `目标仓库（#${wid}）超出当前账号授权仓库范围，操作已拒绝`);
    }
  }
}

function resolveIdempotencyAction(tool, args) {
  if (typeof tool.idempotencyAction === 'function') return tool.idempotencyAction(args || {});
  return tool.idempotencyAction || tool.name;
}

/**
 * 拦截模型发起的 R2 写工具调用：执行确定性 preflight，生成持久化待确认提案（不落库业务表）。
 */
export async function createR2Proposal({
  store,
  client,
  actor,
  sessionId,
  messageId = null,
  toolCallId = null,
  tool,
  args,
}) {
  const started = Date.now();
  const auth = checkToolAuthorization(actor, tool);
  if (!auth.allowed) {
    await store.recordToolAudit({
      sessionId,
      userId: actor.id,
      userName: actor.realName || actor.username,
      toolName: tool.name,
      riskTier: 'R2',
      status: 'denied',
      durationMs: Date.now() - started,
      redactedArgs: redactSensitiveValue(args),
      errorCode: 'PERMISSION_DENIED',
      errorMessage: denialReply(actor, auth.missing),
    });
    throw failure(403, 'PERMISSION_DENIED', denialReply(actor, auth.missing));
  }

  const preflightData = await tool.preflight(client, args || {}, actor);
  assertActorWarehouseSnapshot(actor, preflightData.warehouseIdsSnapshot);

  const expiresAt = new Date(Date.now() + config.previewTtlMs);
  const proposal = await store.createProposal({
    sessionId,
    messageId,
    toolCallId,
    userId: actor.id,
    toolName: tool.name,
    riskTier: 'R2',
    idempotencyAction: resolveIdempotencyAction(tool, args),
    args: args || {},
    preview: preflightData.preview,
    exportModel: preflightData.exportModel ?? null,
    preflightHash: preflightData.preflightHash,
    warehouseIdsSnapshot: preflightData.warehouseIdsSnapshot || [],
    expiresAt,
  });

  await store.recordToolAudit({
    sessionId,
    proposalId: proposal.id,
    userId: actor.id,
    userName: actor.realName || actor.username,
    toolName: tool.name,
    riskTier: 'R2',
    status: 'proposed',
    durationMs: Date.now() - started,
    redactedArgs: redactSensitiveValue(args),
  });

  return proposal;
}

const IN_FLIGHT_PROTECTION_MS = 30_000;

function isActivelyInFlight(proposal, nowMs = Date.now()) {
  if (!['executing', 'verifying'].includes(proposal?.status)) return false;
  const updatedMs = proposal?.updatedAt ? new Date(proposal.updatedAt).getTime() : 0;
  if (!Number.isFinite(updatedMs) || updatedMs <= 0) return false;
  return (nowMs - updatedMs) < IN_FLIGHT_PROTECTION_MS;
}

function validateProposalForApproval(proposal, { actor, revision, registry }) {
  const tool = registry.get(proposal.toolName);
  if (!tool || tool.riskTier !== 'R2') {
    throw failure(400, 'PROPOSAL_TOOL_UNAVAILABLE', `写入工具 ${proposal.toolName} 不可用`);
  }
  const auth = checkToolAuthorization(actor, tool);
  if (!auth.allowed) {
    throw failure(403, 'PERMISSION_DENIED', denialReply(actor, auth.missing));
  }
  assertActorWarehouseSnapshot(actor, proposal.warehouseIdsSnapshot);

  if (proposal.status === 'succeeded') {
    return { shortCircuit: true, proposal, tool };
  }
  if (isActivelyInFlight(proposal)) {
    throw failure(409, 'PROPOSAL_IN_PROGRESS', '该操作正在执行中，请勿重复提交，稍候片刻即可查看结果', {
      proposal: sanitizeProposalForClient(proposal),
    });
  }
  if (['result_unknown', 'executing', 'verifying'].includes(proposalStatus(proposal))) {
    return { needsRecovery: true, proposal, tool };
  }
  if (proposal.sessionDeleted) {
    throw failure(409, 'PROPOSAL_SESSION_DELETED', '所属对话已删除，该待确认操作已失效');
  }
  if (proposal.status === 'rejected' || proposal.status === 'failed') {
    throw failure(409, 'PROPOSAL_ALREADY_CLOSED', `该操作已处于 ${proposal.status} 状态，无法再次确认`);
  }
  const parsedRevision = Number(revision);
  if (revision == null || revision === '' || !Number.isInteger(parsedRevision) || parsedRevision < 1) {
    throw failure(400, 'PREVIEW_REVISION_REQUIRED', '确认执行必须携带当前预览版本号（revision），请刷新确认卡后再提交', {
      proposal: sanitizeProposalForClient(proposal),
    });
  }
  if (parsedRevision !== Number(proposal.revision)) {
    throw failure(409, 'PREVIEW_REVISION_CONFLICT', '预览已更新，请先核对最新版本后再确认', { proposal: sanitizeProposalForClient(proposal) });
  }
  return { ready: true, proposal, tool };
}

/**
 * 员工点击「确认执行」后，确定性执行提案：
 * 1. 短事务行锁前置校验 2. 释放 DB 锁后无锁重新预检（避免持连接池发回环 HTTP 自锁）
 * 3. 短事务行锁 CAS 复核 revision/状态/新鲜度并写 executing 4. 释放锁后带稳定 X-Request-Key 提交
 * 5. 断网/5xx 进 result_unknown 6. 写后回查验证 → succeeded。
 */
export async function approveProposal({ store, client, actor, proposalId, revision, registry }) {
  const started = Date.now();
  let prepared = null;
  let tool = null;

  // 第一阶段（短事务行锁，零外部 HTTP）：校验状态、权限、仓域与 revision，随后立刻释放 DB 锁
  const precheck = await store.withProposalLock(proposalId, actor.id, async (proposal) => {
    return validateProposalForApproval(proposal, { actor, revision, registry });
  });
  if (precheck.shortCircuit) {
    return { status: 'succeeded', proposal: precheck.proposal, alreadyDone: true };
  }
  if (precheck.needsRecovery) {
    return recoverProposal({ store, client, actor, proposalId, registry });
  }
  tool = precheck.tool;

  // 第二阶段（无 DB 锁）：执行预检与最新仓域校验，彻底避免持连接池发起回环 HTTP 导致连接池自锁
  const fresh = await tool.preflight(client, precheck.proposal.args, actor);
  assertActorWarehouseSnapshot(actor, fresh.warehouseIdsSnapshot);

  // 第三阶段（短事务行锁 CAS，零外部 HTTP）：复核期间未被并发确认/改版/删会话，再置为 executing 或刷新预览
  const expectedRevision = Number(revision);
  const gateOutcome = await store.withProposalLock(proposalId, actor.id, async (proposal, update) => {
    const recheck = validateProposalForApproval(proposal, { actor, revision: expectedRevision, registry });
    if (recheck.shortCircuit || recheck.needsRecovery) return recheck;

    const isExpired = Date.now() > new Date(proposal.expiresAt).getTime();
    if (isExpired || fresh.preflightHash !== proposal.preflightHash) {
      const nextRev = Number(proposal.revision || 1) + 1;
      const refreshed = await update({
        status: 'pending_confirm',
        revision: nextRev,
        preview: {
          ...fresh.preview,
          alerts: [
            ...(fresh.preview.alerts || []),
            {
              severity: 'warning',
              title: isExpired ? '确认预览已过期并自动刷新' : '提交前发现业务数据已变动',
              detail: isExpired
                ? '原预览超过有效期，已按当前最新价格/库存/余额重新试算，请再次核对后点击确认。'
                : '价格、可用量、余额或单据状态自上次预览后发生变化，已为您更新最新明细，请核对新版后再次确认。',
            },
          ],
        },
        exportModel: fresh.exportModel ?? proposal.exportModel,
        preflightHash: fresh.preflightHash,
        expiresAt: new Date(Date.now() + config.previewTtlMs),
      });
      return { refreshed: true, proposal: refreshed };
    }

    const executing = await update({ status: 'executing', error: null });
    prepared = fresh;
    return { proceed: true, proposal: executing };
  });

  if (gateOutcome.shortCircuit) {
    return { status: 'succeeded', proposal: gateOutcome.proposal, alreadyDone: true };
  }
  if (gateOutcome.needsRecovery) {
    return recoverProposal({ store, client, actor, proposalId, registry });
  }
  if (gateOutcome.refreshed) {
    return { status: 'refreshed', proposal: gateOutcome.proposal };
  }

  const activeProposal = gateOutcome.proposal;
  let execResult;
  try {
    execResult = await tool.execute(client, activeProposal.args, activeProposal.requestKey, prepared);
  } catch (err) {
    const isInProgressConflict = err?.status === 409 && inProgressCodes.has(err?.code);
    const isUnknown = err?.kind === 'unknown' || err?.status >= 500 || err?.status === 408 || err?.status === 429 || isInProgressConflict;
    const nextStatus = isUnknown ? 'result_unknown' : 'failed';
    const errorObj = {
      kind: isUnknown ? 'unknown' : (err?.kind || 'business'),
      code: err?.code || (isUnknown ? 'RESULT_UNKNOWN' : 'EXECUTION_FAILED'),
      message: err?.message || '业务写入失败',
      data: err?.data ?? null,
    };
    const updated = await store.withProposalLock(activeProposal.id, actor.id, (latest, update) => {
      if (['succeeded', 'failed'].includes(proposalStatus(latest))) return latest;
      return update({ status: nextStatus, error: errorObj });
    });
    if (updated.status === 'succeeded') return { status: 'succeeded', proposal: updated };
    await store.recordToolAudit({
      sessionId: updated.sessionId,
      proposalId: updated.id,
      userId: actor.id,
      userName: actor.realName || actor.username,
      toolName: tool.name,
      riskTier: 'R2',
      status: 'error',
      durationMs: Date.now() - started,
      redactedArgs: redactSensitiveValue(activeProposal.args),
      errorCode: errorObj.code,
      errorMessage: errorObj.message,
    });
    return { status: updated.status, proposal: updated, error: updated.error };
  }

  const verifying = await store.withProposalLock(activeProposal.id, actor.id, (latest, update) => {
    if (latest.status === 'succeeded') return latest;
    return update({ status: 'verifying', result: execResult });
  });
  if (verifying.status === 'succeeded') return { status: 'succeeded', proposal: verifying };

  let verification = { verified: true };
  if (typeof tool.verify === 'function') {
    try {
      verification = await tool.verify(client, execResult, activeProposal.args, actor, prepared);
    } catch (vErr) {
      verification = { verified: false, warning: vErr?.message || '回查核验超时，请打开对应业务页面确认' };
    }
  }

  const done = await store.updateProposal(activeProposal.id, actor.id, {
    status: 'succeeded',
    result: execResult,
    verification,
    error: null,
  });

  await store.recordToolAudit({
    sessionId: done.sessionId,
    proposalId: done.id,
    userId: actor.id,
    userName: actor.realName || actor.username,
    toolName: tool.name,
    riskTier: 'R2',
    status: 'ok',
    durationMs: Date.now() - started,
    redactedArgs: redactSensitiveValue(activeProposal.args),
  });

  return { status: 'succeeded', proposal: done };
}

/**
 * 断网/5xx 进入 result_unknown 后，使用原 requestKey 查询极序回执（严禁换键重提交）。
 */
export async function recoverProposal({ store, client, actor, proposalId, registry }) {
  const proposal = await store.getProposal(proposalId, actor.id);
  if (!proposal) throw failure(404, 'PROPOSAL_NOT_FOUND', '操作提案不存在');
  const tool = registry.get(proposal.toolName);
  if (!tool) throw failure(400, 'PROPOSAL_TOOL_UNAVAILABLE', `工具 ${proposal.toolName} 不可用`);
  const auth = checkToolAuthorization(actor, tool);
  if (!auth.allowed) throw failure(403, 'PERMISSION_DENIED', denialReply(actor, auth.missing));
  assertActorWarehouseSnapshot(actor, proposal.warehouseIdsSnapshot);
  const status = proposalStatus(proposal);
  if (['succeeded', 'failed'].includes(status)) return { status, proposal, recovered: true };
  if (!['result_unknown', 'executing', 'verifying'].includes(status)) {
    throw failure(409, 'PROPOSAL_NOT_SUBMITTED', '只有已提交的操作才能核对原结果');
  }
  if (isActivelyInFlight(proposal)) {
    throw failure(409, 'PROPOSAL_IN_PROGRESS', '该操作仍在执行中，请稍候片刻后再核对结果', {
      proposal: sanitizeProposalForClient(proposal),
    });
  }

  const action = proposal.idempotencyAction || resolveIdempotencyAction(tool, proposal.args);
  let receipt;
  let error;
  try {
    receipt = await client.requestStatus(proposal.requestKey, action);
  } catch (err) {
    if (err?.kind === 'auth') throw err;
    error = { code: 'RECEIPT_QUERY_FAILED', message: err?.message || '查询原回执未完成，请稍后核对。' };
  }

  let patch;
  if (receipt?.status === 'success') {
    const result = receipt.data ?? { id: receipt.resourceId };
    let verification = { recoveredFromReceipt: true, verified: true };
    if (typeof tool.verify === 'function') {
      try {
        verification = { ...(await tool.verify(client, result, proposal.args, actor, proposal)), recoveredFromReceipt: true };
      } catch (err) {
        verification = { recoveredFromReceipt: true, verified: false, warning: err?.message || '回查异常' };
      }
    }
    patch = { status: 'succeeded', result, verification, error: null };
  } else if (receipt?.status === 'failed') {
    patch = { status: 'failed', error: { kind: 'receipt_failure', code: receipt.code || 'ORIGINAL_FAILED', message: receipt.message || '原请求已确认失败' } };
  } else {
    error ??= receipt?.status === 'pending'
      ? { code: 'RECEIPT_PENDING', message: receipt.message || '原操作仍在处理中，请稍后核对。' }
      : { code: 'RECEIPT_NOT_FOUND', message: '暂未查到原操作结果，请先核对原单据，切勿重复提交。' };
    patch = { status: 'result_unknown', error };
  }
  // HTTP 查询在锁外完成。迟到的结果不能覆盖其他查询已经证实的终态。
  let recordedSuccess = false;
  const outcome = await store.withProposalLock(proposal.id, actor.id, async (latest, update) => {
    const current = proposalStatus(latest);
    if (['succeeded', 'failed'].includes(current)) {
      return { status: current, proposal: latest, recovered: true };
    }
    const updated = await update(patch);
    recordedSuccess = updated.status === 'succeeded';
    return { status: updated.status, proposal: updated, recovered: updated.status !== 'result_unknown', error: updated.error };
  });
  if (recordedSuccess) {
    await store.recordToolAudit({
      sessionId: proposal.sessionId, proposalId: proposal.id, userId: actor.id,
      userName: actor.realName || actor.username, toolName: tool.name,
      riskTier: 'R2', status: 'recovered', durationMs: 0,
    });
  }
  return outcome;
}

export async function rejectProposal({ store, actor, proposalId, reason = '' }) {
  let newlyRejected = null;
  const result = await store.withProposalLock(proposalId, actor.id, async (proposal, update) => {
    if (['succeeded', 'executing', 'verifying', 'result_unknown'].includes(proposalStatus(proposal))) {
      throw failure(409, 'PROPOSAL_CANNOT_REJECT', '该操作已提交或正在核验结果，不能取消');
    }
    if (proposal.status === 'rejected') return proposal;
    newlyRejected = await update({
      status: 'rejected',
      error: reason ? { code: 'USER_REJECTED', message: String(reason).slice(0, 300) } : null,
    });
    return newlyRejected;
  });
  if (newlyRejected && typeof store.recordToolAudit === 'function') {
    await store.recordToolAudit({
      sessionId: newlyRejected.sessionId,
      proposalId: newlyRejected.id,
      userId: actor.id,
      userName: actor.realName || actor.username,
      toolName: newlyRejected.toolName,
      riskTier: newlyRejected.riskTier || 'R2',
      status: 'rejected',
      durationMs: 0,
      errorCode: 'USER_REJECTED',
      errorMessage: reason ? String(reason).slice(0, 300) : '员工取消待确认操作',
    });
  }
  return result;
}

/**
 * 轻量事实与写操作宣称守卫：
 * 若本轮没有实际成功的 R2 提案，阻止模型宣称"我已为你创建/核销/退款/提交单据"。
 */
export function verifyResponseGrounding({ content, hasSucceededWrite = false }) {
  const text = String(content || '');
  if (!text.trim()) return { ok: true };
  if (!hasSucceededWrite) {
    const falseExec = /(?:我(?:已经|已|刚才|刚)|(?:已经|已)(?:帮你|替你|为你))\s*(?:成功)?(?:创建|新建|生成|登记|核销|退款|审批通过|提交审批|发货|出库|取消订单|删除)/;
    if (falseExec.test(text)) {
      return {
        ok: false,
        reason: 'FALSE_WRITE_CLAIM',
        safeNote: '\n\n> 注：本轮未实际执行任何业务写入；如需落库，请告知具体参数由小满生成待确认卡片供你核对后确认。',
      };
    }
  }
  return { ok: true };
}
