'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { EventEmitter } = require('node:events')
const { loader } = require('./helpers/offlineModuleLoader')
const { offlineRouteAccess } = require('./helpers/offlineRouteAccess')
const root = path.resolve(__dirname, '..')
const source = name => require.resolve('../backend/src/' + name)

test('运行诊断只允许已认证的系统管理员，拒绝请求不查打印队列', async () => {
  const { auth, headers } = offlineRouteAccess([])
  const sqls = []
  let roleId = 5
  const load = loader(new Map([
    [source('middleware/auth'), { authMiddleware(req, res, next) {
      return auth.authMiddleware(req, res, error => {
        if (!error) req.user.roleId = roleId
        next(error)
      })
    } }],
    [source('config/db'), { pool: {
      getAcquisitionStats: () => ({ waiting: 0, timeouts: 0, rejected: 0, maxWaitMs: 0 }),
      getConnection: async () => ({ query: async sql => { sqls.push(sql); return [[]] }, release() {} }),
    } }],
    [source('utils/operationRequest'), {}], [source('utils/logger'), {}],
    [source('modules/packages/packages.receipt-guard'), {}],
    [source('modules/system/system.split-device'), { splitReceiptDevice() {} }],
  ]))
  const router = load(source('modules/system/system.routes'))
  const get = requestHeaders => new Promise((resolve, reject) => {
    router.handle({ url: '/runtime-stats?roleId=1', method: 'GET', headers: requestHeaders }, {
      setHeader(key, value) { this[key] = value },
      status(status) { this.statusCode = status; return this },
      json(body) { resolve({ status: this.statusCode, cache: this['Cache-Control'], ...body }) },
    }, error => error ? reject(error) : resolve({ status: 404 }))
  })
  await assert.rejects(get({}), { statusCode: 401 })
  await assert.rejects(get(headers), { statusCode: 403 })
  roleId = '1'
  await assert.rejects(get(headers), { statusCode: 403 })
  assert.deepEqual(sqls, [])
  roleId = 1
  const response = await get(headers)
  assert.equal(response.status, 200)
  assert.equal(response.success, true)
  assert.match(response.cache, /no-store/)
  assert.equal(response.data.print.pendingState, 'empty')
  assert.equal(response.data.print.oldestPendingMs, null)
  assert.equal(response.data.pool.timeouts, 0)
  assert.equal(response.data.fulfillment.pending, 0)
  assert.equal(sqls.length, 1)
  assert.match(sqls[0], /^\s*SELECT\b/i)
})

test('每次请求完成时只记录一次，采集抛错或异步拒绝不干扰日志和请求上下文', async () => {
  const records = [], logs = []
  const load = loader(new Map([
    [path.join(root, 'backend/src/utils/runtimeStats.js'), { recordRequest(...args) {
      records.push(args)
      if (records.length === 1) throw Error('synthetic sampler failure')
      return Promise.reject(Error('synthetic asynchronous failure'))
    } }],
    [source('utils/logger'), {
      warn: () => logs.push('warn'), slowApi: () => logs.push('slowApi'),
    }],
  ]))
  const requestLogger = load(source('middleware/requestLogger'))
  const { getRequestContext } = load(source('utils/requestContext'))
  for (let i = 0; i < 2; i++) {
    const req = { method: 'POST', originalUrl: '/api/scan-logs', headers: { 'x-request-id': 'test-request' } }
    const res = Object.assign(new EventEmitter(), { statusCode: 409, setHeader() {}, getHeader() {} })
    requestLogger(req, res, () => {
      assert.equal(getRequestContext().requestId, 'test-request')
      assert.equal(records.length, i)
      res.emit('finish')
    })
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(logs, ['warn', 'slowApi', 'warn', 'slowApi'])
  assert.equal(records.length, 2)
  assert.deepEqual(records[0].slice(0, 3), ['POST', '/api/scan-logs', 409])
  assert.ok(records[0][3] >= 0)
})

test('五分钟按模板聚合，计数和错误率覆盖完整窗口，P95 使用有界样本', async () => {
  const { createRuntimeStats } = require('../backend/src/utils/runtimeStats')
  let now = 1_000_000
  const stats = createRuntimeStats({ now: () => now, getPool: () => null, getRefreshStats: () => null })
  const empty = await stats.snapshot()
  assert.equal(empty.windowMs, 300000)
  const templates = [
    ['GET', '/api/warehouse-tasks/:id'],
    ['POST', '/api/scan-logs'],
    ['POST', '/api/scan-logs/check'],
    ['POST', '/api/stockcheck/:id/items/:itemId/scan'],
    ['POST', '/api/stockcheck/:id/locations/:locationId/scan'],
    ['POST', '/api/print-jobs/claim-client'],
  ]
  assert.deepEqual(empty.requests.map(r => [r.method, r.path]), templates)
  for (const r of empty.requests) {
    assert.equal(r.count, 0)
    assert.equal(r.sampleCount, 0)
    assert.equal(r.errorRate, null)
    assert.equal(r.p95Ms, null)
  }
  for (const [method, path] of templates) {
    const url = path.replace(/:\w+/g, '918273645') + '/?device=private-device'
    stats.recordRequest(method, url, 200, 0)
    stats.recordRequest(method === 'POST' ? 'GET' : 'POST', url, 500, 99)
  }
  for (const url of ['/api/warehouse-tasks/todo', '/api/warehouse-tasks/17/items', '/api/health', '/api/ready']) {
    stats.recordRequest('GET', url, 500, 99)
  }
  stats.recordRequest('POST', '/api/scan-logs/error', 500, 99)
  for (let i = 1; i <= 19; i++) stats.recordRequest('GET', '/api/warehouse-tasks/' + i, i === 1 ? 400 : i === 2 ? 503 : 200, i)
  const first = await stats.snapshot()
  assert.deepEqual(first.requests[0], { method: 'GET', path: templates[0][1], count: 20, errorCount: 2, errorRate: 0.1, sampleCount: 20, p95Ms: 18 })
  for (const r of first.requests.slice(1)) {
    assert.equal(r.count, 1)
    assert.equal(r.errorRate, 0)
    assert.equal(r.p95Ms, 0)
  }
  assert.doesNotMatch(JSON.stringify(first.requests), /918273645|private-device|\?/)
  now += 1000
  for (let i = 0; i < 5000; i++) stats.recordRequest('POST', '/api/scan-logs', 409, 4)
  now += 299000
  const next = await stats.snapshot()
  assert.equal(next.requests[0].count, 0)
  assert.equal(next.requests[1].count, 5000)
  assert.equal(next.requests[1].sampleCount, 4096)
  assert.equal(next.requests[1].p95Ms, 4)
  assert.equal(next.requests[1].errorRate, 1)
  now += 1000
  assert.deepEqual((await stats.snapshot()).requests, empty.requests)
})
function run(args, dsn) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['backend/scripts/check-error-tracking.js', ...args], {
      cwd: root, env: { ...process.env, SENTRY_DSN: dsn, NODE_ENV: 'test', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '' },
    })
    let stdout = '', stderr = '', timedOut = false
    const deadline = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, 7000)
    child.stdout.on('data', c => { stdout += c })
    child.stderr.on('data', c => { stderr += c })
    child.on('close', status => { clearTimeout(deadline); resolve({ status, stdout, stderr, timedOut }) })
  })
}
test('错误上报配置检查缺配置失败，默认不发送事件', async () => {
  const missing = await run([], '')
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /未配置/)
  const configured = await run([], 'https://fixture@example.invalid/1')
  assert.equal(configured.status, 0, configured.stderr)
  assert.doesNotMatch(configured.stdout, /example.invalid|fixture/)
})
for (const responseCode of [200, 403, 0]) {
  test(`真实Sentry HTTP传输对接收端${responseCode}作准确判定`, async () => {
    const requests = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => { requests.push({ path: req.url, body }); if (responseCode) { res.writeHead(responseCode); res.end('{}') } })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const r = await run(['--send-test'], `http://fixture@127.0.0.1:${server.address().port}/1`)
      assert.equal(r.timedOut, false, '接收端不响应时探针必须自行限时退出')
      assert.equal(r.status, responseCode === 200 ? 0 : 1, r.stdout + r.stderr)
      assert.equal(requests.length, 1)
      assert.match(requests[0].body, /Flowcube observability probe/)
      assert.doesNotMatch(requests[0].body, /client_report/, '探针不能再发送失败统计请求')
      assert.doesNotMatch(requests[0].body, /DB_PASSWORD|Authorization/)
      if (responseCode === 200) assert.match(r.stdout, /接收端已接受/)
      else assert.doesNotMatch(r.stdout, /接收端已接受/)
    } finally { await new Promise(resolve => server.close(resolve)) }
  })
}
