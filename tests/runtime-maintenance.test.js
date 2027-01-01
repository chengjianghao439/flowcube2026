'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const { loader } = require('./helpers/offlineModuleLoader')

const root = path.resolve(__dirname, '..')

function runtime(options = {}) {
  const { createRuntimeStats } = require('../backend/src/utils/runtimeStats')
  return createRuntimeStats({ getPool: () => null, getRefreshStats: () => null, ...options })
}

test('履约补扫保留上轮耗时，运行中展示本轮年龄，失败不泄露单据或游标', async () => {
  const { createFallbackScanner } = require('../backend/src/modules/fulfillment/fulfillment.fallback')
  const { createRefreshQueue } = require('../backend/src/modules/fulfillment/fulfillment.refresh-queue')
  let clock = 1000
  const now = () => clock
  const scanner = createFallbackScanner(now)
  const queue = createRefreshQueue({ now, process: async () => { throw Error('synthetic secret') } })
  queue.notify('sale', 98765432)
  await queue.run()
  await scanner.run({
    types: ['sale'], list: async () => [{ id: 98765432 }],
    sync: async () => { clock += 17; throw Error('synthetic secret') },
  })
  assert.equal(scanner.stats().lastDurationMs, 17)
  const stats = runtime({ now, getRefreshStats: () => ({ ...queue.stats(), fallback: scanner.stats() }) })
  const blocked = Promise.withResolvers()
  const running = scanner.run({ types: ['sale'], list: () => blocked.promise })
  clock += 2000
  const { fulfillment } = await stats.snapshot()
  assert.equal(fulfillment.pending, 1)
  assert.equal(fulfillment.failed, 1)
  assert.equal(fulfillment.oldestPendingMs, 2017)
  assert.equal(fulfillment.fallback.running, true)
  assert.equal(fulfillment.fallback.runningMs, 2000)
  assert.equal(fulfillment.fallback.lastDurationMs, 17)
  assert.equal(fulfillment.fallback.lastSuccessfulAt, null)
  assert.equal(fulfillment.fallback.failures, 1)
  assert.equal(fulfillment.fallback.lastFailureAt, 1017)
  assert.doesNotMatch(JSON.stringify(fulfillment), /types|cursor|98765432|secret/)
  blocked.resolve([])
  await running
  const done = (await stats.snapshot()).fulfillment.fallback
  assert.equal(done.lastDurationMs, 2000)
  assert.equal(done.lastSuccessfulAt, clock)
  assert.equal(done.runningMs, null)
})

test('打印等待年龄只在诊断时限时读取，合并并发，缓存零值、空队列和故障', async () => {
  let clock = 0, reads = 0, released = 0, acquisitions = 0
  const sqls = []
  const pool = {
    getAcquisitionStats() { return { waiting: 0, timeouts: 0, rejected: 0, maxWaitMs: 3, extra: 'private' } },
    async getConnection({ timeoutMs }) {
      acquisitions++
      assert.ok(timeoutMs > 0 && timeoutMs <= 500)
      return {
        async query(sql) {
          sqls.push(sql)
          if (++reads === 1) return [[{ oldestPendingMs: 0, content: 'private' }]]
          if (reads === 2) return [[]]
          if (reads === 3) throw Error('private database error')
          if (reads === 4) return [[{ oldestPendingMs: null }]]
          return [[{ oldestPendingMs: '1729' }]]
        },
        release() { released++ },
      }
    },
  }
  const stats = runtime({ now: () => clock, getPool: () => pool })
  for (let i = 0; i < 200; i++) stats.recordRequest('POST', '/api/scan-logs', 200, 1)
  assert.equal(acquisitions, 0)
  for (const [pendingState, age] of [['ok', 0], ['empty', null], ['unknown', null], ['unknown', null], ['ok', 1729]]) {
    const responses = await Promise.all([stats.snapshot(), stats.snapshot()])
    clock += 4999
    responses.push(await stats.snapshot())
    for (const response of responses) {
      assert.equal(response.print.pendingState, pendingState)
      assert.equal(response.print.oldestPendingMs, age)
      assert.doesNotMatch(JSON.stringify(response), /private|content|database error/)
    }
    clock++
  }
  assert.equal(acquisitions, 5)
  assert.equal(released, 5)
  assert.equal(sqls.length, 5)
  for (const sql of sqls) {
    assert.match(sql, /^\s*SELECT\b.*MAX_EXECUTION_TIME\(\d+\)/i)
    assert.match(sql, /FROM print_jobs\s+WHERE status\s*=\s*0/i)
    assert.doesNotMatch(sql, /claimed_client_id|dispatched_at/i, '重试可保留历史认领人，只有当前待打印状态决定是否计时')
    assert.match(sql, /expires_at IS NULL OR expires_at\s*>\s*NOW\(/i)
    assert.match(sql, /ORDER BY updated_at ASC\s+LIMIT 1/i)
    assert.doesNotMatch(sql, /content|credential|ack_token|FOR UPDATE/i)
  }
})

test('真实有界池等待与累计超时分开，迟到连接归还，不继续查过期的诊断请求', async () => {
  const { boundPoolAcquisition } = require('../backend/src/utils/boundedPool')
  const delayed = Promise.withResolvers()
  const pool = boundPoolAcquisition({ getConnection: () => delayed.promise }, { timeoutMs: 12, warnCooldownMs: Number.MAX_SAFE_INTEGER })
  const stats = runtime({ getPool: () => pool, timeoutMs: 80 })
  const reading = stats.snapshot()
  assert.equal(pool.getAcquisitionStats().waiting, 1)
  const result = await reading
  assert.equal(result.pool.waiting, 0)
  assert.equal(result.pool.timeouts, 1)
  assert.equal(result.pool.rejected, 0)
  assert.equal(result.print.pendingState, 'unknown')
  assert.equal(result.print.oldestPendingMs, null)
  let released = 0, queried = 0
  delayed.resolve({ release() { released++ }, query() { queried++ } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(released, 1)
  assert.equal(queried, 0)
  const second = await stats.snapshot()
  assert.equal(second.processStartedAt, result.processStartedAt)
  assert.equal(second.pool.timeouts - result.pool.timeouts, 0)
})

test('连接和查询分别卡住时诊断仍可返回，放弃迟到查询并销毁挂起连接', async () => {
  for (const during of ['acquire', 'query']) {
    const delayed = Promise.withResolvers()
    let destroyed = 0, released = 0, reads = 0
    const conn = {
      query() { reads++; return delayed.promise },
      release() { released++ }, destroy() { destroyed++ },
    }
    const pool = { getConnection: () => during === 'acquire' ? delayed.promise : conn }
    const stats = runtime({ getPool: () => pool, timeoutMs: 12 })
    const { print } = await stats.snapshot()
    assert.equal(print.pendingState, 'unknown')
    assert.equal(print.oldestPendingMs, null)
    if (during === 'acquire') delayed.resolve(conn)
    else delayed.reject(Error('delayed SQL failure'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(destroyed, during === 'query' ? 1 : 0)
    assert.equal(released, during === 'acquire' ? 1 : 0)
    assert.equal(reads, during === 'query' ? 1 : 0)
  }
})

test('指标源故障独立降级，不输出私有信息，停采不运行额外查询', async () => {
  let reads = 0
  const fail = () => { throw Error('private source error') }
  const pool = { getAcquisitionStats: fail, getConnection: () => { reads++; fail() } }
  const options = { getPool: () => pool, getRefreshStats: fail }
  const stats = runtime(options)
  stats.recordRequest('POST', '/api/scan-logs', 200, 1)
  const response = await stats.snapshot()
  assert.equal(response.pool, null)
  assert.equal(response.fulfillment, null)
  assert.equal(response.print.pendingState, 'unknown')
  assert.equal(response.requests.find(r => r.path === '/api/scan-logs').count, 1)
  assert.doesNotMatch(JSON.stringify(response), /private|source error/)
  const before = reads
  const disabled = runtime({ ...options, enabled: false })
  disabled.recordRequest('POST', '/api/scan-logs', 200, 1)
  const stopped = await disabled.snapshot()
  assert.equal(stopped.enabled, false)
  assert.equal(stopped.requests, null)
  assert.equal(stopped.print, null)
  assert.equal(reads, before)
})

test('畸形数据不能冒充空队列，不把非数值的耗时和改派行数写进指标', async () => {
  const pool = {
    getConnection: () => ({ query: async () => [{ message: 'private' }], release() {} }),
    getAcquisitionStats: () => ({ waiting: 'private', rejected: -1, maxWaitMs: 0 }),
  }
  const stats = runtime({ getPool: () => pool })
  stats.recordRequest('POST', '/api/scan-logs', 200, 'private')
  stats.recordReroute('rerouted', 'private')
  const response = await stats.snapshot()
  assert.equal(response.print.pendingState, 'unknown')
  assert.equal(response.print.reroutedRows, 0)
  assert.equal(response.print.reroutedBatches, 0)
  assert.equal(response.requests.find(r => r.path === '/api/scan-logs').sampleCount, 0)
  assert.deepEqual(response.pool, { waiting: null, timeouts: null, rejected: null, maxWaitMs: 0 })
  assert.doesNotMatch(JSON.stringify(response), /private/)
})

test('同步统计源意外返回未完成或拒绝的 Promise 时立即降级，不能引发未处理拒绝', async () => {
  const stats = runtime({
    getPool: () => ({ getAcquisitionStats: () => Promise.reject(Error('synthetic stats failure')) }),
    getRefreshStats: () => new Promise(() => {}),
  })
  const response = await stats.snapshot()
  assert.equal(response.pool, null)
  assert.equal(response.fulfillment, null)
  await new Promise(resolve => setImmediate(resolve))
})

test('改派只计已提交的行，原机恢复、锁竞争和状态变更跳过，候选耗尽与事务失败单列', async () => {
  const source = name => require.resolve('../backend/src/' + name)
  const events = []
  const cases = ['move', 'none', 'changed', 'claimed', 'recovered', 'originalLocked', 'locked', 'commit', 'move']
  const targetLookups = [], updates = []
  let commits = 0, rollbacks = 0, released = 0, pageCalls = 0
  const commitError = Error('private failed commit')
  const binding = { binding_id: 10, printer_id: 2, owner_wh: 8, warehouse_id: 8, status: 1, online: 1, client_id: 'private-target' }
  const pool = {
    async query(sql) {
      if (sql.includes('MAX(id)')) return [[{ ceiling: '100' }]]
      if (++pageCalls === 3) throw Error('synthetic page failure')
      return [cases.map((_, i) => ({ id: String(2 * i + 1), dispatch_batch: String(i + 1), printer_id: 1, client_id: 'private-original' }))]
    },
    async getConnection() {
      let current, firstId, clientLocked = false
      return {
        async beginTransaction() {},
        async commit() { if (current === 'commit') throw commitError; commits++ },
        async rollback() { rollbacks++ },
        release() { released++ },
        async query(sql, params) {
          if (sql.includes('FROM print_clients WHERE')) {
            assert.match(sql, /FOR UPDATE/)
            assert.deepEqual(params, ['private-original'])
            clientLocked = true
            return [[{ client_id: 'private-original' }]]
          }
          if (sql.includes('FROM print_jobs j WHERE')) {
            assert.equal(clientLocked, true, '先锁原电脑再锁批次明细')
            assert.match(sql, /dispatch_batch=\?[\s\S]*FOR UPDATE/)
            const index = Number(params[0]) - 1
            current = cases[index]
            firstId = 2 * index + 1
            return [[firstId, firstId + 1].map(id => ({ id: String(id), printer_id: 1, warehouse_id: 8, job_type: 'product_label',
              dispatch_reason: 'binding', status: 0, claimed_client_id: current === 'claimed' ? 'private-claimed' : null }))]
          }
          if (sql.includes('FROM print_jobs j JOIN printers p')) {
            assert.match(sql, /FOR SHARE NOWAIT/)
            assert.deepEqual(params, [String(firstId)])
            if (current === 'originalLocked') throw Object.assign(Error('private original lock'), { code: 'ER_LOCK_NOWAIT' })
            return [[{ client_id: 'private-original', usable: current === 'recovered' ? 1 : 0 }]]
          }
          if (sql.includes('FROM printer_bindings')) {
            if (sql.includes('FOR SHARE NOWAIT')) {
              if (current === 'locked') throw Object.assign(Error('private lock'), { code: 'ER_LOCK_NOWAIT' })
              return [[current === 'changed' ? { ...binding, online: 0 } : binding]]
            }
            targetLookups.push(current)
            return [current === 'none' ? [] : [binding]]
          }
          if (sql.includes('UPDATE print_jobs SET printer_id=')) {
            assert.deepEqual(params, [binding.printer_id, [String(firstId), String(firstId + 1)]])
            updates.push(current)
            return [{ affectedRows: 2 }]
          }
          throw Error('unexpected SQL in reroute fixture')
        },
      }
    },
  }
  const load = loader(new Map([
    [source('config/db'), { pool }], [source('config/env'), { env: {} }], [source('utils/logger'), {}],
    [source('utils/warehouseScope'), {}], [source('modules/printers/print-client-auth'), {}],
    [source('modules/print-jobs/print-jobs.query'), {}], [source('modules/print-jobs/printer-health'), {}],
    [source('modules/print-jobs/print-jobs.status'), { STATUS: { PENDING: 0 } }],
    [path.join(root, 'backend/src/utils/runtimeStats.js'), { recordReroute: (...args) => events.push(args) }],
  ]))
  const { rerouteWaitingJobs } = load(source('modules/print-jobs/print-jobs.dispatch'))
  const first = rerouteWaitingJobs()
  assert.equal(rerouteWaitingJobs(), first)
  await assert.rejects(first, error => error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === commitError)
  assert.deepEqual(targetLookups, ['move', 'none', 'changed', 'locked', 'commit', 'move'])
  assert.deepEqual(updates, ['move', 'commit', 'move'])
  assert.equal(commits, 8)
  assert.equal(rollbacks, 1)
  assert.equal(released, 9)
  cases.splice(1)
  assert.equal(await rerouteWaitingJobs(), 2)
  await assert.rejects(rerouteWaitingJobs(), /synthetic page failure/)
  assert.ok(events.length, '真实改派分页必须记录指标')
  const stats = runtime()
  for (const event of events) stats.recordReroute(...event)
  const { print } = await stats.snapshot()
  assert.equal(print.scans, 3)
  assert.equal(print.scanFailures, 1)
  assert.equal(print.scannedBatches, 10)
  assert.equal(print.skippedBatches, 5)
  assert.equal(print.unmatchedBatches, 1)
  assert.equal(print.failedBatches, 1)
  assert.equal(print.reroutedBatches, 3)
  assert.equal(print.reroutedRows, 6)
  assert.doesNotMatch(JSON.stringify(events), /private|client|printer|warehouse|id|binding/)
})

test('第 51 个候选仅做翻页判断，统计失败不能改变分页结果或异常', async () => {
  const { createReroutePager } = require('../backend/src/modules/print-jobs/reroute-pager')
  const events = []
  const failed = new Error('private SQL error')
  const tick = createReroutePager({
    upper: async () => '51',
    page: async after => after === '0' ? Array.from({ length: 51 }, (_, i) => ({ id: String(i + 1) })) : [{ id: '51' }],
    visit: async row => { if (row.id === '51') throw failed; return 2 },
    observe(...args) {
      events.push(args)
      if (events.length === 2) return Promise.reject(Error('synthetic asynchronous failure'))
      throw Error('synthetic sampler failure')
    },
  })
  assert.equal(await tick(), 100)
  assert.ok(events.length, '分页统计应由真实访问驱动')
  const stats = runtime()
  for (const event of events) stats.recordReroute(...event)
  assert.equal((await stats.snapshot()).print.scannedBatches, 50)
  await assert.rejects(tick(), error => error instanceof AggregateError && error.errors[0] === failed)
  await new Promise(resolve => setImmediate(resolve))
})

async function withLoki(fetch) {
  const diagnostics = [], output = []
  const module = { exports: {} }
  const filename = path.join(root, 'backend/src/utils/logger.js')
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, require: () => ({ getRequestContext: () => ({}) }),
    process: { env: { NODE_ENV: 'test', LOKI_URL: 'http://127.0.0.1/loki-fixture' } },
    console: { error: (...args) => diagnostics.push(args), warn: (...args) => output.push(args) },
    fetch, AbortSignal,
  }, { filename })
  for (let i = 0; i < 5; i++) module.exports.warn('fixture warning')
  assert.equal(output.length, 5, 'local output is synchronous')
  await new Promise(resolve => setImmediate(resolve))
  return diagnostics
}

test('Loki 204 succeeds, refusal and timeout are visible without flooding local diagnostics', async () => {
  assert.equal((await withLoki(async () => ({ ok: true, status: 204 }))).length, 0)
  for (const status of [429, 503]) {
    const lines = await withLoki(async () => ({ ok: false, status }))
    assert.equal(lines.length, 1)
    assert.match(lines.flat().join(' '), new RegExp(String(status)))
  }
  const timeout = await withLoki(async () => { throw Object.assign(new Error('fixture timeout'), { name: 'TimeoutError' }) })
  assert.equal(timeout.length, 1)
  assert.match(timeout.flat().join(' '), /TimeoutError/)
})

test('backend Compose forwards the logistics and runtime sampling switches into the container', () => {
  const main = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8')
  const override = fs.readFileSync(path.join(root, 'docker-compose.prod.yml'), 'utf8')
  const backend = main.split(/^  backend:/m)[1].split(/^  [a-z][\w-]*:/m)[0]
  assert.match(backend, /^\s+DISABLE_RUNTIME_STATS: \$\{DISABLE_RUNTIME_STATS:-0\}$/m)
  assert.doesNotMatch(override, /^\s+DISABLE_RUNTIME_STATS:/m)
  assert.match(backend, /^\s+LOGISTICS_WORKER_ENABLED: \$\{LOGISTICS_WORKER_ENABLED:-1\}$/m)
  assert.doesNotMatch(override, /^\s+LOGISTICS_WORKER_ENABLED:/m, 'production must not override the requested switch')
})

test('retention batches stop at row and time budgets and do not pile onto the same pool', async () => {
  const { cleanupRetentionRows } = require('../backend/src/utils/retentionCleanup')
  const sizes = []
  const total = await cleanupRetentionRows(async size => {
    sizes.push(size)
    return [{ affectedRows: size }]
  }, { now: () => 0 })
  assert.deepEqual(sizes, [500, 500, 500, 500])
  assert.equal(total, 2000)

  let now = 0
  const expired = await cleanupRetentionRows(async size => {
    now += 500
    return [{ affectedRows: size }]
  }, { now: () => now })
  assert.equal(expired, 500)

  let release
  const live = cleanupRetentionRows(() => new Promise(resolve => { release = resolve }))
  try {
    assert.equal(await cleanupRetentionRows(() => assert.fail('an overlapping retention worker must yield')), 0)
  } finally {
    release([{ affectedRows: 1 }])
    assert.equal(await live, 1)
  }
})

test('a staggered task is tracked before start and cancellation prevents its first tick', async () => {
  const { createRuntimeLifecycle } = require('../backend/src/utils/runtimeLifecycle')
  const timers = [], cancelled = []
  const runtime = createRuntimeLifecycle({
    setIntervalFn: fn => ({ fn }), clearIntervalFn: timer => cancelled.push(timer),
    setTimeoutFn: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer },
    clearTimeoutFn: timer => cancelled.push(timer),
  })
  let calls = 0
  runtime.startTask('retention', () => { calls++ }, 1000, { initialDelayMs: 300, immediate: true })
  assert.equal(timers[0]?.ms, 300)
  assert.equal(calls, 0)
  runtime.stopTasks()
  assert.deepEqual(cancelled, timers)
  timers[0].fn()
  await runtime.waitForTasks()
  assert.equal(calls, 0)
})

test('JSON 调试、解析失败及向上抛出的异常都不回显业务内容', () => {
  const warnings = [], errors = [], target = { exports: {} }
  const filename = path.join(root, 'backend/src/utils/safeJsonParse.js')
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: target, process: { env: { FLOWCUBE_DEBUG_JSON: '1' } },
    console: { warn: (...args) => warnings.push(args), error: (...args) => errors.push(args) },
  }, { filename })
  const { safeJsonParse } = target.exports
  assert.equal(safeJsonParse('\ufeff {"tracking":"synthetic-private"} ', 'shipment').tracking, 'synthetic-private')
  for (const value of ['synthetic-private', '{"synthetic-private":}', JSON.stringify({ item: 'synthetic-private' }) + 'x']) {
    assert.throws(() => safeJsonParse(value, 'shipment', { logBeforeParse: false }), err => {
      assert.equal(err.name, 'SyntaxError')
      assert.ok(!String(err.stack).includes('synthetic-private') && !err.cause)
      return true
    })
  }
  assert.throws(() => safeJsonParse('   ', 'shipment'), /空内容/)
  assert.equal(errors.length, 4)
  assert.equal(warnings.length, 1)
  assert.match(JSON.stringify(errors), /shipment/)
  assert.match(JSON.stringify(warnings), /length=/)
  assert.ok(!JSON.stringify([warnings, errors]).includes('synthetic-private'))
})

test('小满过期审计按时间索引限量清理，短批不反复计数且删父会话再次核对两类子记录', async () => {
  const source = fs.readFileSync(path.join(root, 'backend/src/scheduler.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  assert.match(source, /DELETE FROM ai_tool_audit_logs WHERE created_at < DATE_SUB\(NOW\(\), INTERVAL \? DAY\) ORDER BY created_at LIMIT \?/)
  const calls = []
  const db = { async query(sql) {
    calls.push(sql)
    if (sql.includes('FROM ai_sessions s')) return [[{ id: 'session' }]]
    if (sql.includes('SELECT COUNT(*)')) return [[{ cnt: 0 }]]
    if (sql.includes('DELETE FROM ai_sessions')) {
      for (const table of ['ai_session_messages', 'ai_action_proposals']) assert.ok(sql.includes('NOT EXISTS (SELECT 1 FROM ' + table))
      return [{ affectedRows: 0 }]
    }
    return [{ affectedRows: 1 }]
  } }
  const sourceFile = name => require.resolve('../backend/src/' + name)
  const load = loader(new Map([
    [sourceFile('config/db'), { pool: db }],
    [sourceFile('modules/logistics/logistics.worker'), {}],
    [sourceFile('utils/operationRequest'), {}],
  ]))
  const { cleanupStaleDeletedAiSessions } = load(sourceFile('scheduler'))
  const stats = await cleanupStaleDeletedAiSessions(db)
  assert.equal(stats.deletedSessions, 0)
  assert.equal(calls.length, 5)
})

test('正常退出等待已启用的诊断队列，包含单条尾批和已发送批次，不并发重发', async () => {
  const { createGracefulShutdown } = require(path.join(root, 'backend/src/utils/gracefulShutdown'))
  const file = path.join(root, 'backend/src/utils/logger.js')
  for (const count of [1, 51]) {
    const target = { exports: {} }, batches = [], events = []
    const gate = Promise.withResolvers()
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
      module: target, require: () => ({ getRequestContext: () => ({}) }),
      process: { env: { NODE_ENV: 'test', LOKI_URL: 'https://example.invalid/synthetic' } },
      console: { error() {}, log() {}, warn() {} }, setTimeout, clearTimeout, AbortSignal,
      fetch: async (_, { body }) => {
        batches.push(JSON.parse(body).streams[0].values.length)
        await gate.promise
        return { ok: true, status: 204 }
      },
    }, { filename: file })
    const logger = target.exports
    const shutdown = createGracefulShutdown({
      lifecycle: { beginDrain() {}, stopTasks() {}, waitForTasks() {} },
      logger, getServer: () => null, closePool: () => events.push('pool'), exit: () => events.push('exit'),
    })
    for (let n = 0; n < count; n++) logger.warn('synthetic')
    const done = shutdown('SIGTERM')
    await new Promise(resolve => setImmediate(resolve))
    const before = [events.slice(), batches.slice()]
    gate.resolve()
    assert.equal(await done, 0)
    assert.deepEqual(before, [['pool'], [Math.min(count, 50)]])
    assert.deepEqual(events, ['pool', 'exit'])
    assert.deepEqual(batches, count === 1 ? [1] : [50, 1])
  }
})

test('启动时初始化下载目录但不枚举安装包或输出本地路径', () => {
  const src = fs.readFileSync(path.join(root, 'backend/src/app.js'), 'utf8')
  const start = src.indexOf('const downloadsPath =')
  const end = src.indexOf('function logDeprecatedDownloadsAccess', start)
  assert.ok(start >= 0 && end > start)
  for (const exists of [false, true]) {
    const dir = '/synthetic/downloads'
    const created = [], logs = [], scans = []
    const log = (...args) => logs.push(args)
    vm.runInNewContext(src.slice(start, end), {
      path, env: { APP_UPDATE_DOWNLOADS_DIR: dir }, console: { log, warn: log },
      fs: {
        existsSync: p => p === dir && exists,
        mkdirSync: (p, options) => created.push([p, options.recursive]),
        readdirSync() { scans.push(1); return ['synthetic-private'] },
      },
    })
    assert.deepEqual(created, exists ? [] : [[dir, true]])
    assert.equal(scans.length, 0)
    assert.doesNotMatch(JSON.stringify(logs), /synthetic/)
  }
})

test('按编号清理的一次只读筛选计入 4 条语句上限，超时、空批和重入均不派发额外 SQL', async () => {
  const { cleanupRetentionRows } = require('../backend/src/utils/retentionCleanup')
  const calls = []
  const selectIds = async size => {
    calls.push(['select',size])
    return Array.from({length:size}, (_,i) => i+1)
  }
  const remove = async (limit, ids) => {
    assert.ok(ids?.length && ids.length <= 500)
    assert.equal(limit, ids.length)
    calls.push(['delete',ids[0],ids.at(-1)])
    return [{affectedRows:ids.length}]
  }
  assert.equal(await cleanupRetentionRows(remove, { now:()=>0, selectIds }), 1500)
  assert.deepEqual(calls, [['select',1500],['delete',1,500],['delete',501,1000],['delete',1001,1500]])
  calls.length = 0
  assert.equal(await cleanupRetentionRows(remove, { selectIds:() => [4,5], now:()=>0 }), 2)
  assert.deepEqual(calls, [['delete',4,5]])
  calls.length = 0
  assert.equal(await cleanupRetentionRows(remove, { selectIds:()=>[] }), 0)
  let now = 0
  assert.equal(await cleanupRetentionRows(remove, { selectIds: async () => {
    assert.equal(await cleanupRetentionRows(remove),0)
    now = 500
    return [4]
  }, now:()=>now }),0)
  assert.deepEqual(calls, [])
  await assert.rejects(cleanupRetentionRows(remove, { selectIds: async () => { throw Error('scan failed') } }), /scan failed/)
  assert.equal(await cleanupRetentionRows(remove, { selectIds: () => [5], now:()=>0 }),1)
})
