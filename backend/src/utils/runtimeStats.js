'use strict'

const WINDOW_SECONDS = 300
const SAMPLE_LIMIT = 4096
const PROCESS_STARTED_AT = Math.floor(performance.timeOrigin)
const ROUTES = [
  ['GET', '/api/warehouse-tasks/:id'],
  ['POST', '/api/scan-logs'],
  ['POST', '/api/scan-logs/check'],
  ['POST', '/api/stockcheck/:id/items/:itemId/scan'],
  ['POST', '/api/stockcheck/:id/locations/:locationId/scan'],
  ['POST', '/api/print-jobs/claim-client'],
]

// 整秒分桶保留完整计数。耗时只保留每条路由最近的有界样本，读取时才排序。
function requestWindow(method, path) {
  const pattern = new RegExp('^' + path.replace(/:\w+/g, '[0-9]+') + '/?$', 'i')
  const buckets = new Array(WINDOW_SECONDS)
  const samples = []
  let next = 0
  function record(second, status, ms) {
    const slot = second % WINDOW_SECONDS
    if (buckets[slot]?.second !== second) buckets[slot] = { second, count: 0, errors: 0 }
    buckets[slot].count++
    if (status >= 400) buckets[slot].errors++
    samples[next] = { second, ms: Math.max(0, ms) }
    next = (next + 1) % SAMPLE_LIMIT
  }
  function read(second) {
    const current = b => b.second <= second && b.second > second - WINDOW_SECONDS
    let count = 0, errorCount = 0
    buckets.forEach(bucket => {
      if (!current(bucket)) return
      count += bucket.count
      errorCount += bucket.errors
    })
    const times = samples.filter(current).map(s => s.ms).sort((a, b) => a - b)
    return {
      method, path, count, errorCount, errorRate: count ? errorCount / count : null,
      sampleCount: times.length, p95Ms: times.length ? times[Math.ceil(times.length * 0.95) - 1] : null,
    }
  }
  return { method, pattern, record, read }
}

const UNKNOWN = { pendingState: 'unknown', oldestPendingMs: null, pendingSampledAt: null }

// 只在管理员读取时探测。按 (status, updated_at) 找最早一笔，连接等待和查询共用一个期限。
async function probePending(pool, timeoutMs) {
  let conn, timer, expired = false
  const work = (async () => {
    const acquired = await pool.getConnection({ timeoutMs })
    if (expired) { acquired.release(); return UNKNOWN }
    conn = acquired
    const [rows] = await conn.query(
      'SELECT /*+ MAX_EXECUTION_TIME(350) */ GREATEST(0, TIMESTAMPDIFF(MICROSECOND, updated_at, NOW(3)) DIV 1000) AS oldestPendingMs ' +
      'FROM print_jobs WHERE status=0 ' +
      'AND (expires_at IS NULL OR expires_at>NOW()) ORDER BY updated_at ASC LIMIT 1',
    )
    if (!Array.isArray(rows)) return UNKNOWN
    if (rows.length === 0) return { pendingState: 'empty', oldestPendingMs: null }
    const age = rows[0].oldestPendingMs
    const ms = typeof age === 'string' && /^\d+$/.test(age) ? Number(age) : age
    return Number.isSafeInteger(ms) && ms >= 0 ? { pendingState: 'ok', oldestPendingMs: ms } : UNKNOWN
  })()
  try {
    return await Promise.race([work, new Promise(resolve => {
      timer = setTimeout(() => { expired = true; resolve(UNKNOWN) }, timeoutMs)
    })])
  } catch {
    return UNKNOWN
  } finally {
    clearTimeout(timer)
    if (conn) {
      // 只销毁此探测独占且超时的连接，不能让尚在执行的 SELECT 回到业务池。
      if (expired) conn.destroy()
      else conn.release()
    }
  }
}

function readSource(read, project = value => value) {
  try {
    const value = read()
    // 已有内存统计均为同步读取。意外的异步源不阻塞响应，也不留下未处理的拒绝。
    if (typeof value?.then === 'function') {
      void Promise.resolve(value).catch(() => {})
      return null
    }
    return value == null ? null : project(value)
  } catch { return null }
}

// 只复制明确允许的数值和状态，源对象中的错误、游标、业务信息不进入快照。
function numbers(source, names) {
  return Object.fromEntries(names.map(name => {
    const value = source[name]
    return [name, Number.isSafeInteger(value) && value >= 0 ? value : null]
  }))
}

function refreshSnapshot(stats, now) {
  const { fallback } = stats
  const running = typeof fallback?.running === 'boolean' ? fallback.running : null
  return {
    ...numbers(stats, ['pending', 'failed', 'oldestPendingMs', 'lastDurationMs']),
    running: typeof stats.running === 'boolean' ? stats.running : null,
    fallback: fallback ? {
      ...numbers(fallback, ['failures', 'lastDurationMs', 'lastCompletedAt', 'lastSuccessfulAt', 'lastFailureAt']),
      running,
      runningMs: running && Number.isSafeInteger(fallback.lastStartedAt) ? Math.max(0, now - fallback.lastStartedAt) : null,
    } : null,
  }
}

function createRuntimeStats({
  enabled = process.env.DISABLE_RUNTIME_STATS !== '1', now = Date.now,
  getPool = () => require('../config/db').pool,
  getRefreshStats = () => require('../modules/fulfillment/fulfillment.refresh').getRefreshStats(),
  timeoutMs = 500, cacheMs = 5000,
} = {}) {
  const requests = ROUTES.map(([method, path]) => requestWindow(method, path))
  const reroute = {
    scans: 0, scanFailures: 0, scannedBatches: 0, reroutedBatches: 0, reroutedRows: 0,
    unmatchedBatches: 0, skippedBatches: 0, failedBatches: 0,
  }
  let cached, pending

  function recordRequest(method, url, status, ms) {
    if (!enabled || (method !== 'POST' && method !== 'GET')) return
    if (!Number.isInteger(status) || !Number.isFinite(ms)) return
    const path = url.split('?', 1)[0]
    const route = requests.find(r => r.method === method && r.pattern.test(path))
    if (route) route.record(Math.floor(now() / 1000), status, ms)
  }

  function recordReroute(event, rows) {
    if (!enabled) return
    switch (event) {
      case 'scan': reroute.scans++; break
      case 'scanFailure': reroute.scanFailures++; break
      case 'visit': reroute.scannedBatches++; break
      case 'rerouted':
        if (Number.isSafeInteger(rows) && rows > 0) {
          reroute.reroutedBatches++
          reroute.reroutedRows += rows
        }
        break
      case 'unmatched': reroute.unmatchedBatches++; break
      case 'skipped': reroute.skippedBatches++; break
      case 'failed': reroute.failedBatches++; break
    }
  }

  function readPending(pool) {
    if (cached && now() < cached.pendingSampledAt + cacheMs) return cached
    if (!pending) pending = probePending(pool, timeoutMs)
      .catch(() => UNKNOWN)
      .then(data => {
        cached = { ...data, pendingSampledAt: now() }
        return cached
      })
      .finally(() => { pending = null })
    return pending
  }

  async function snapshot() {
    const pool = readSource(getPool)
    const age = enabled && pool ? await readPending(pool) : UNKNOWN
    const sampledAt = now()
    return {
      enabled, sampledAt, processStartedAt: PROCESS_STARTED_AT, windowMs: WINDOW_SECONDS * 1000,
      requests: enabled ? requests.map(r => r.read(Math.floor(sampledAt / 1000))) : null,
      // waiting 是当前值，timeouts/rejected 用同一 processStartedAt 的后一次累计值减前一次。
      pool: readSource(() => pool?.getAcquisitionStats(), stats => numbers(stats, ['waiting', 'timeouts', 'rejected', 'maxWaitMs'])),
      fulfillment: readSource(getRefreshStats, stats => refreshSnapshot(stats, sampledAt)),
      print: enabled ? { ...reroute, ...age } : null,
    }
  }
  return { recordRequest, recordReroute, snapshot }
}

module.exports = { createRuntimeStats, ...createRuntimeStats() }
