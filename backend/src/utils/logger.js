/**
 * 极序 Flow 分级日志工具
 *
 * 级别：info → warn → error
 * 格式：[时间戳] [级别] [模块] 消息 {meta}
 * 生产环境：info 以上全部输出
 * 开发环境：同上 + 错误堆栈
 *
 * 慢接口阈值：SLOW_MS（默认 800ms）
 */

const IS_DEV = process.env.NODE_ENV !== 'production'
const SLOW_MS = parseInt(process.env.SLOW_API_MS || '800', 10)
const { getRequestContext } = require('./requestContext')

// ── 日志集中检索（P2-12）：配置 LOKI_URL 时把 warn/error 级日志合批异步推送到 Grafana Loki ──
// 使用有界环形缓冲（上限 200 条，满 50 条或每 2s 批量单飞刷出），防止日志风暴触发大量并发 fetch。
const LOKI_URL = String(process.env.LOKI_URL || '').trim()
const LOKI_LABELS = { app: 'flowcube-backend', env: process.env.NODE_ENV || 'development' }
const LOKI_MAX_QUEUE = 200
const LOKI_BATCH_SIZE = 50
const LOKI_FLUSH_INTERVAL_MS = 2000
const lokiQueue = []
let lokiFlushTimer = null
let lokiFlushing = null
let lastLokiFailureAt = -Infinity

function reportLokiFailure(reason) {
  const now = Date.now()
  if (now - lastLokiFailureAt < 60_000) return
  lastLokiFailureAt = now
  console.error('[logger] loki push failed:', reason)
}

function scheduleLokiFlush() {
  if (lokiFlushTimer || lokiFlushing || !lokiQueue.length) return
  if (typeof setTimeout !== 'function') {
    lokiFlushTimer = true
    Promise.resolve().then(() => {
      lokiFlushTimer = null
      flushLokiQueue()
    })
    return
  }
  lokiFlushTimer = setTimeout(() => {
    lokiFlushTimer = null
    flushLokiQueue()
  }, LOKI_FLUSH_INTERVAL_MS)
  lokiFlushTimer.unref?.()
}

function flushLokiQueue() {
  if (!LOKI_URL || lokiFlushing || !lokiQueue.length) return
  const batch = lokiQueue.splice(0, LOKI_BATCH_SIZE)
  const body = JSON.stringify({ streams: [{ stream: LOKI_LABELS, values: batch }] })
  lokiFlushing = fetch(LOKI_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(2000) })
    .then(response => {
      if (!response.ok) reportLokiFailure(`HTTP ${response.status}`)
      return response.body?.cancel()
    })
    .catch(error => reportLokiFailure(error?.name || 'network error'))
    .finally(() => {
      lokiFlushing = null
      if (lokiQueue.length >= LOKI_BATCH_SIZE) flushLokiQueue()
      else if (lokiQueue.length > 0) scheduleLokiFlush()
    })
}

// 正常退出时发送不足一批的尾部记录，仍与已在途的请求串行。共享停机总期限。
async function drainLoki(timeoutMs) {
  if (!LOKI_URL || (!lokiFlushing && !lokiQueue.length)) return
  let timer
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  try {
    while (lokiFlushing || lokiQueue.length) {
      if (lokiFlushTimer) {
        clearTimeout(lokiFlushTimer)
        lokiFlushTimer = null
      }
      if (!lokiFlushing) flushLokiQueue()
      if (await Promise.race([lokiFlushing, deadline]) === false) {
        reportLokiFailure('shutdown timeout')
        break
      }
    }
  } finally { clearTimeout(timer) }
}

function pushToLoki(level, msg, meta) {
  if (!LOKI_URL) return
  const line = JSON.stringify({ level, msg, meta: meta || {}, requestId: (getRequestContext() || {}).requestId || null })
  if (lokiQueue.length >= LOKI_MAX_QUEUE) lokiQueue.shift()
  lokiQueue.push([String(Date.now() * 1000000), line])
  if (lokiQueue.length >= LOKI_BATCH_SIZE) flushLokiQueue()
  else scheduleLokiFlush()
}
function emit(level, msg, meta, module_) {
  if (level === 'warn' || level === 'error') pushToLoki(level, `[${module_}] ${msg}`, meta)
}

function timestamp() {
  // 北京时间字面量（+8h 偏移 + UTC 字段，不依赖进程 TZ）——日志时间与业务时区一致
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${String(d.getUTCMilliseconds()).padStart(3, '0')}`
}

function fmt(level, module_, msg, meta) {
  const ctx = getRequestContext() || {}
  const mergedMeta = { ...(meta || {}) }
  if (ctx.requestId && !mergedMeta.requestId) {
    mergedMeta.requestId = ctx.requestId
  }
  const m = module_ ? `[${module_}] ` : ''
  const metaStr = mergedMeta && Object.keys(mergedMeta).length
    ? ' ' + JSON.stringify(mergedMeta)
    : ''
  return `[${timestamp()}] [${level}] ${m}${msg}${metaStr}`
}

const logger = {
  drainLoki,
  /**
   * 常规信息
   * @param {string} msg
   * @param {object} [meta]
   * @param {string} [module_]
   */
  info(msg, meta = {}, module_ = '') {
    console.log(fmt('INFO ', module_, msg, meta))
  },

  /**
   * 警告（慢接口、数据异常等）
   * @param {string} msg
   * @param {object} [meta]
   * @param {string} [module_]
   */
  warn(msg, meta = {}, module_ = '') {
    emit('warn', msg, meta, module_)
    console.warn(fmt('WARN ', module_, msg, meta))
  },

  /**
   * 错误（业务异常、系统错误）
   * @param {string} msg
   * @param {Error|object} [err]
   * @param {object} [meta]
   * @param {string} [module_]
   */
  error(msg, err = null, meta = {}, module_ = '') {
    emit('error', msg, { ...(err instanceof Error ? { err: err.message } : {}), ...(meta || {}) }, module_)
    const base = fmt('ERROR', module_, msg, meta)
    if (err instanceof Error) {
      const stack = IS_DEV ? `\n${err.stack}` : ` (${err.message})`
      console.error(base + stack)
    } else {
      console.error(base, err || '')
    }
  },

  /**
   * 慢接口自动警告（在 requestLogger 中调用）
   * @param {string} method
   * @param {string} path
   * @param {number} ms
   */
  slowApi(method, path, ms) {
    if (ms >= SLOW_MS) {
      logger.warn(`慢接口 ${method} ${path} 耗时 ${ms}ms（阈值 ${SLOW_MS}ms）`, { ms, path }, 'PERF')
    }
  },
}

module.exports = logger
