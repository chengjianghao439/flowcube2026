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

test('诊断、慢请求、设备拒绝和鉴权审计只记录安全路径，保留用户、请求和原始筛选条件', async () => {
  const logs = [], audits = [], samples = []
  const write = (...args) => logs.push(args)
  const load = loader(new Map([
    [source('config/env'), { env: { NODE_ENV: 'test' } }],
    [source('utils/errorTracking'), { initializeErrorTracking() {}, captureUnexpectedError() {} }],
    [source('modules/pda/pda.sessions.service'), {}],
    [source('utils/logger'), { warn: write, info: write, error: write, slowApi: write }],
    [source('utils/runtimeStats'), { recordRequest: (...args) => samples.push(args) }],
    [source('config/db'), { pool: { async query(sql, args) {
      assert.match(sql, /INSERT INTO auth_audit_logs/)
      audits.push(args)
      return [{ insertId: 1 }]
    } } }],
  ]))
  const requestLogger = load(source('middleware/requestLogger'))
  const errorHandler = load(source('middleware/errorHandler'))
  const denied = load(source('middleware/pdaSession')).pdaSessionRequired()
  const { recordAuthAudit } = load(source('modules/auth/auth-audit.service'))
  const { getRequestContext } = load(source('utils/requestContext'))
  const AppError = load(source('utils/AppError'))
  const marker = 'synthetic-private-value'
  const requests = [
    ['/api/customers?keyword=' + marker, '/api/customers'],
    ['/api/warehouse-tasks/16?warehouseId=2&ref=' + marker, '/api/warehouse-tasks/16'],
    ['/api/system/request-status/' + marker + '?action=test', '/api/system/request-status/:key'],
    ['/api/system/request-status/ab%2F' + marker, '/api/system/request-status/:key'],
    ['/api/packages/barcode/' + marker, '/api/packages/barcode/:barcode'],
    ['/api/inventory/product-by-barcode/' + marker, '/api/inventory/product-by-barcode/:barcode'],
    ['/api/locations/code/' + marker, '/api/locations/code/:code'],
    ['/api/supplier-refunds/operations/' + marker, '/api/supplier-refunds/operations/:id'],
    ['/api/disposals/handling-operations/' + marker, '/api/disposals/handling-operations/:id'],
    ['/api/syst%65m/request-status/' + marker, '/api/:value'],
    ['/api/a%3Fb%3D' + marker + '/tail', '/api/:value'],
    ['/api/assistant/sessions/a%2F' + marker, '/api/assistant/sessions/:value'],
    ['/downloads/file%20' + marker + '?test=1', '/downloads/:value'],
  ]
  for (const [originalUrl, expected] of requests) {
    const params = originalUrl.startsWith('/api/assistant/') ? { id: 'a/' + marker } : { id: '16' }
    const req = { method: 'GET', originalUrl, url: originalUrl, params, query: { keyword: marker }, user: { userId: 8 }, headers: { 'x-request-id': 'synthetic-event' } }
    const res = Object.assign(new EventEmitter(), {
      setHeader() {}, getHeader() {}, status(n) { this.statusCode = n; return this }, json(data) { this.body = data },
    })
    const begin = logs.length
    const throughResponse = async () => {
      await recordAuthAudit({ eventType: 'permission_denied', title: '合成权限拒绝', userId: 8 })
      await denied(req, res, error => assert.equal(error.code, 'PDA_SESSION_REQUIRED'))
      errorHandler(new AppError('合成拒绝', 403, 'PERMISSION_DENIED'), req, res, () => {})
      res.emit('finish')
      assert.equal(getRequestContext().path, expected)
    }
    let completed
    requestLogger(req, res, () => { completed = throughResponse() })
    await completed
    assert.equal(req.originalUrl, originalUrl)
    assert.equal(req.query.keyword, marker)
    assert.equal(req.requestId, 'synthetic-event')
    assert.equal(res.statusCode, 403)
    assert.equal(res.body.code, 'PERMISSION_DENIED')
    assert.equal(audits.at(-1)[8], expected)
    assert.equal(audits.at(-1)[4], 8)
    assert.equal(audits.at(-1)[6], 'synthetic-event')
    assert.equal(samples.at(-1)[1], expected)
    const recent = logs.slice(begin)
    assert.ok(recent.some(args => args[1]?.route === expected && args[1]?.userId === 8))
    assert.ok(recent.some(args => args[1]?.path === expected && args[1]?.code === 'PERMISSION_DENIED'))
    if (params.id === '16') assert.ok(recent.some(args => args[1]?.refNo === '16'))
    assert.ok(recent.some(args => args[0] === 'GET' && args[1] === expected))
    assert.doesNotMatch(JSON.stringify([recent, audits.at(-1)]), /synthetic-private-value|%2F|%3F/)
  }
})

test('操作审计保留原单号和会话关联，诊断日志不回显私有标识和请求条件', async () => {
  const persisted = [], diagnostics = []
  const load = loader(new Map([
    [source('utils/logger'), {
      warn: (...args) => diagnostics.push(args), info: (...args) => diagnostics.push(args),
      error: (...args) => diagnostics.push(args), slowApi() {},
    }],
    [source('config/db'), { pool: {
      async query(sql, args) {
        assert.match(sql, /INSERT INTO operation_logs/)
        persisted.push(args)
        return [{ insertId: persisted.length }]
      },
      async getConnection() {
        return { async query() { throw Error('synthetic-finalize-failure') }, release() {} }
      },
    } }],
  ]))
  const requestLogger = load(source('middleware/requestLogger'))
  const opLogger = load(source('middleware/opLogger'))
  const id = '00000000-0000-4000-8000-000000000002'
  const card = '/api/assistant/proposals/' + id + '/approve-stream'
  for (const [path, stored] of [
    [card, card], ['/api/purchase/71/reject', '/api/purchase/71/reject'],
    ['/api/assistant/proposals/test%2Fprotected/approve-stream', '/api/assistant/proposals/:value'],
  ]) {
    const req = {
      user: { userId: 7, username: '合成' }, headers: {}, originalUrl: path + '?q=private-filter',
      method: 'POST', body: { remark: '合成操作说明' },
    }
    const res = Object.assign(new EventEmitter(), {
      statusCode: 400, setHeader() {}, getHeader() {}, json() { this.emit('finish') },
    })
    await new Promise((resolve, reject) => {
      res.once('finish', resolve)
      requestLogger(req, res, () => opLogger(req, res, err => err ? reject(err) : res.json({ success: false })))
    })
    const [actor, , action, method, captured, , body] = persisted.at(-1)
    assert.equal(actor, 7)
    assert.equal(action, 'POST ' + stored)
    assert.equal(method, 'POST')
    assert.equal(captured, stored)
    assert.equal(JSON.parse(body).remark, '合成操作说明')
  }
  assert.equal(diagnostics.filter(args => args.at(-1) === 'OPLOG').length, 3)
  assert.ok(!JSON.stringify(diagnostics).includes(id))
  assert.doesNotMatch(JSON.stringify([persisted, diagnostics]), /%2F|protected|private-filter/)
})

function diagnosticFixture(pool) {
  const warnings = []
  const load = loader(new Map([
    [source('config/db'), { pool }],
    [source('config/env'), { env: { NODE_ENV: 'test' } }],
    [source('utils/errorTracking'), { initializeErrorTracking() {}, captureUnexpectedError() { assert.fail('预期异常不应上报') } }],
    [source('utils/logger'), { warn: (...args) => warnings.push(args) }],
  ]))
  const handler = load(source('middleware/errorHandler'))
  function capture(error, req, status, code, message, data = null) {
    const res = { status(n) { this.statusCode = n; return this }, json(body) { this.body = body } }
    handler(error, { method: 'POST', requestId: 'offline-42', user: { userId: 7 }, ...req }, res, assert.fail)
    assert.equal(res.statusCode, status)
    assert.deepEqual(res.body, { success: false, code, message, data })
    assert.equal(warnings.length, 1)
    const [label, meta, moduleName] = warnings.pop()
    assert.equal(meta.requestId, 'offline-42')
    assert.equal(meta.userId, 7)
    assert.equal(meta.code, code)
    return { label, meta, moduleName }
  }
  return { load, capture }
}

test('业务诊断保留扫码失败的请求、操作和仓库错误码，原箱码只返回调用方', async () => {
  const barcode = 'I654321'
  const { load, capture } = diagnosticFixture({ async getConnection() {
    return {
      async beginTransaction() {}, async rollback() {}, release() {},
      async query(sql, args) {
        if (sql.includes('FROM warehouse_racks')) return [[{ id: 2, warehouse_id: 8, status: 1 }]]
        assert.match(sql, /FROM inventory_containers/)
        assert.deepEqual(args, [barcode])
        return [[{ warehouse_id: 9, barcode }]]
      },
    }
  } })
  const { bindProductToRack } = load(source('modules/racks/rack-bindings.service'))
  const body = { rackId: 2, scanCode: barcode }
  const error = await bindProductToRack(body, null, { scopeWarehouseIds: [8], pdaWarehouseId: 8 }).catch(e => e)
  const route = '/api/racks/bindings'
  const log = capture(error, { originalUrl: route, body }, 403, 'PDA_WAREHOUSE_MISMATCH', '库存条码「' + barcode + '」不属于当前仓库')
  assert.equal(body.scanCode, barcode)
  assert.ok(!JSON.stringify(log).includes(barcode))
  assert.match(log.label, /^\[AppError\]/)
  assert.equal(log.moduleName, 'ERR')
  assert.equal(log.meta.method, 'POST')
  assert.equal(log.meta.path, route)
  assert.equal(log.meta.statusCode, 403)
})

test('业务诊断保留单号与主键，无错误码的提示和附加数据不随日志回显', () => {
  const { load, capture } = diagnosticFixture()
  const AppError = load(source('utils/AppError'))
  const message = '请先核对商品「合成私有商品」及箱贴 L654321'
  const data = { scanCode: 'I456789' }
  for (const [body, expected] of [[{ orderNo: 'SO-42' }, 'SO-42'], [{ ref_no: 'RQ-3' }, 'RQ-3'], [{}, '77']]) {
    const req = { originalUrl: '/api/sale/77', params: { id: '77' }, body }
    const log = capture(new AppError(message, 409, data), req, 409, null, message, data)
    assert.equal(log.meta.refNo, expected)
    assert.equal(log.meta.statusCode, 409)
    assert.doesNotMatch(JSON.stringify(log), /合成私有商品|L654321|I456789/)
  }
})

test('校验诊断不回显 Zod 严格模式的未知字段，完整提示仍按原顺序返回', () => {
  const { capture } = diagnosticFixture()
  const { z } = require('../backend/node_modules/zod')
  const body = { name: '', 'synthetic-private-field': true }
  const { error } = z.object({ name: z.string().min(1, '请输入名称') }).strict().safeParse(body)
  const message = error.issues.map(issue => issue.message).join('；')
  assert.match(message, /^请输入名称；.*synthetic-private-field/)
  const log = capture(error, { originalUrl: '/api/racks/areas', body }, 400, 'VALIDATION_ERROR', message)
  assert.doesNotMatch(JSON.stringify(log), /synthetic-private-field/)
  assert.match(log.label, /^\[ZodError\]/)
  assert.equal(log.moduleName, 'VALID')
  assert.equal(log.meta.method, 'POST')
  assert.equal(log.meta.path, '/api/racks/areas')
  assert.equal(log.meta.statusCode, 400)
  assert.equal(log.meta.issueCount, 2)
})

test('提前断线与正常完成分开记录，诊断使用原请求号，不把断线当成功或业务失败', () => {
  const logs = [], samples = []
  const load = loader(new Map([
    [source('utils/runtimeStats'), { recordRequest: (...args) => samples.push(args) }],
    [source('utils/logger'), {
      info: (message, meta) => logs.push([message, meta, getRequestContext()?.requestId]),
      warn: (message, meta) => logs.push([message, meta, getRequestContext()?.requestId]), slowApi() {},
    }],
  ]))
  const { runWithRequestContext, getRequestContext } = load(source('utils/requestContext'))
  const requestLogger = load(source('middleware/requestLogger'))
  for (const event of ['close', 'finish']) {
    const req = { method: 'POST', originalUrl: '/api/scan-logs?barcode=fixture-private', user: { userId: 7 }, headers: { 'x-request-id': 'req-' + event } }
    const res = Object.assign(new EventEmitter(), { statusCode: 200, setHeader() {}, getHeader() {} })
    requestLogger(req, res, () => {})
    runWithRequestContext({ requestId: 'different-id' }, () => { res.emit(event); res.emit('close') })
  }
  assert.equal(logs.length, 2)
  assert.deepEqual(logs.map(r => r[2]), ['req-close', 'req-finish'])
  assert.equal(logs[0][1].userId, 7)
  assert.notEqual(logs[0][1].status, 200)
  assert.equal(logs[1][1].status, 200)
  assert.doesNotMatch(JSON.stringify(logs), /fixture-private/)
  assert.equal(samples.length, 1)
  assert.equal(samples[0][2], 200)
})

test('断线时排空等待操作意图、结果以及实际领取的打印轮询日志，轮询空结果仍免记', async () => {
  for (const mode of ['intent', 'result', 'claim', 'empty']) {
    const gate = Promise.withResolvers()
    let released = 0, inserts = 0, delivered = 0
    const pool = {
      async query() { inserts++; if (mode !== 'result') await gate.promise; return [{ insertId: 11 }] },
      async getConnection() { return { async query() { await gate.promise }, release() { released++ } } },
    }
    const load = loader(new Map([[source('config/db'), { pool }], [source('utils/logger'), { error() { assert.fail('日志写入失败') } }]]))
    const { httpDrain } = load(source('utils/httpDrain'))
    const opLogger = load(source('middleware/opLogger'))
    const req = { method: 'POST', user: { userId: 7 }, originalUrl: ['intent', 'result'].includes(mode) ? '/api/scan-logs' : '/api/print-jobs/claim-client' }
    const res = { statusCode: 200, json() { delivered++ } }
    opLogger(req, res, err => { assert.ifError(err); res.json({ success: true, data: mode === 'empty' ? [] : [{ id: 7 }] }) })
    let closed = false
    const drain = httpDrain.waitForHandlers().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    const earlyClose = closed
    gate.resolve()
    await drain
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(earlyClose, mode === 'empty', mode)
    assert.equal(inserts, mode === 'empty' ? 0 : 1)
    assert.equal(released, ['intent', 'result'].includes(mode) ? 1 : 0)
    assert.equal(delivered, 1)
  }
})
