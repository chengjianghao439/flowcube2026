'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const Module = require('node:module')
const scope = require('../backend/src/utils/warehouseScope')
const tx = require('../backend/src/utils/tx')
const AppError = require('../backend/src/utils/AppError')

function load(file, stubs) {
  const filename = path.resolve(__dirname, '../backend/src', file + '.js')
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.require = name => {
    assert(Object.hasOwn(stubs, name), '缺少离线依赖 ' + name)
    return stubs[name]
  }
  mod._compile(fs.readFileSync(filename, 'utf8'), filename)
  return mod.exports
}

const codePolicy = require('../backend/src/modules/sorting-bins/sorting-bins.code')

function fixture(fault = '', schedule = null) {
  const bins = [
    { id: 1, code: 'A01', warehouse_id: 11 }, { id: 2, code: 'A02', warehouse_id: 11 },
    { id: 3, code: 'B01', warehouse_id: 12 }, { id: 4, code: 'C01', warehouse_id: 13 },
    { id: 5, code: 'Z中文', warehouse_id: 11 }, { id: 6, code: ' A01', warehouse_id: 11 },
  ]
  const printers = [
    { id: 71, warehouse_id: 11, name: '合成机甲', code: 'A', type: 1, status: 1, client_id: 'A', print_mode: 'driver', online: 1 },
    { id: 72, warehouse_id: 12, name: '合成机乙', code: 'B', type: 1, status: 1, client_id: 'B', print_mode: 'tspl_raw', online: 0 },
  ]
  const trace = []
  const jobs = []
  const operations = []
  let snapshot
  const query = async (sql, p = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (q.startsWith('SET TRANSACTION')) return []
    if (q.startsWith('INSERT INTO operation_requests')) {
      if (schedule) await schedule.insert(p, operations, jobs)
      const [key, action, user, status, request_fingerprint] = p
      if (operations.some(o => o.key === key && o.action === action && o.user === user)) {
        throw Object.assign(new Error('重复请求'), { code: 'ER_DUP_ENTRY' })
      }
      const id = operations.length + 1
      operations.push({ id, key, action, user, status, request_fingerprint })
      return [{ insertId: id }]
    }
    if (q.startsWith('SELECT * FROM operation_requests')) {
      if (snapshot) assert.match(q, /FOR SHARE$/)
      return [operations.filter(o => o.key === p[0] && o.action === p[1] && o.user === p[2])]
    }
    if (q.startsWith('SELECT action, resource_id FROM operation_requests')) {
      return [operations.filter(o => o.key === p[0] && o.user === p[1] && (o.action === p[2] || o.action.startsWith(p[2] + '.')))]
    }
    if (q.startsWith('UPDATE operation_requests')) {
      if (fault === 'receipt') throw Error('模拟回执写入失败')
      const [status, response_json, response_message, resource_type, resource_id, id] = p
      Object.assign(operations.find(o => o.id === id), { status, response_json, response_message, resource_type, resource_id })
      return [{ affectedRows: 1 }]
    }
    if (q.startsWith('SELECT id,ref_type,ref_id,job_type,warehouse_id FROM print_jobs WHERE id IN')) {
      return [jobs.filter(row=>p[0].includes(row.id)).map(row=>({...row}))]
    }
    if (q.startsWith('SELECT id,code,warehouse_id FROM sorting_bins WHERE id IN')) {
      assert.match(q,/ORDER BY id FOR SHARE$/)
      trace.push('source-lock')
      return [bins.filter(row=>p[0].includes(row.id)).map(row=>({...row}))]
    }
    if (q.includes('FROM print_jobs WHERE (ref_type,ref_id) IN')) {
      assert.match(q,/FOR UPDATE$/)
      trace.push('job-lock')
      return [jobs.filter(row=>p[0].some(([type,id])=>type===row.ref_type&&id===row.ref_id)).map(row=>({...row}))]
    }
    if (q.startsWith('SELECT id,printer_id,job_type,warehouse_id,status,content_type,content,error_message,')) {
      return [jobs.filter(row=>p[0].includes(row.id)).map(row=>({...row}))]
    }
    if (q.includes('FROM sorting_bins b')) {
      assert.match(q, /FOR SHARE OF b/)
      return [bins.filter(row => p[0].includes(row.id))]
    }
    if (q.includes('FROM sorting_bins WHERE id IN')) return [bins.filter(row => p[0].includes(row.id))]
    if (q.includes('FROM sorting_bins WHERE id=?')) return [bins.filter(row => p[0] === row.id)]
    if (q.includes('FROM printers p') || q.startsWith('SELECT warehouse_id FROM printers WHERE id=?')) {
      return [printers.filter(x => x.id === p[0])]
    }
    if (q.includes('FROM print_jobs j LEFT JOIN printers')) {
      return [jobs.filter(j => p[0].includes(j.id)).map(j => {
        const printer = printers.find(x => x.id === j.printer_id)
        return { ...j, device_id: printer?.id, device_wh: printer?.warehouse_id, client_wh: printer?.warehouse_id }
      })]
    }
    if (q.startsWith('UPDATE print_jobs SET status=?, retry_count=0')) {
      const j = jobs.find(j => j.id === p[3])
      assert.equal(j.status, p[4])
      j.status = p[0]
      trace.push('retry')
      return [{ affectedRows: 1 }]
    }
    assert.fail('意外 SQL ' + q.slice(0, 80))
  }
  const conn = {
    query,
    async beginTransaction() {
      assert(!snapshot)
      snapshot = structuredClone({ jobs, operations })
      trace.push('begin')
    },
    async commit() { schedule?.commit(operations,jobs); snapshot = null; trace.push('commit') },
    async rollback() {
      jobs.splice(0, jobs.length, ...snapshot.jobs)
      operations.splice(0, operations.length, ...snapshot.operations)
      snapshot = null
      schedule?.rollback()
      trace.push('rollback')
    },
    release() { trace.push('release') },
  }
  const pool = {
    async getConnection() { return conn },
    async query(sql, p) {
      assert(!snapshot, '持事务时又从池借连接')
      return query(sql, p)
    },
  }
  const operation = load('utils/operationRequest', {
    'node:crypto': require('node:crypto'), './runtimeLifecycle': {}, '../config/db': { pool }, './AppError': AppError,
  })
  const deps = {
    'node:crypto': require('node:crypto'), crypto: require('node:crypto'),
    '../../utils/warehouseScope': scope, '../../utils/AppError': AppError,
    '../../utils/operationRequest': operation, '../../utils/tx': tx, '../../config/db': { pool },
    '../../utils/requestKey': require('../backend/src/utils/requestKey'),
    '../../constants/permissions': { PERMISSIONS: { SORTING_BIN_MANAGE: 'bin', PRINT_PRINTER_MANAGE: 'test', PRINT_JOB_RETRY: 'retry' } },
    '../../middleware/auth': { requirePermission: p => (req, _res, next) => next(req.permission === p ? null : new Error('无权限')) },
  }
  const issue = load('modules/print-jobs/print-jobs.issue', deps)
  const render = async ({ data }) => ({ zpl: '合成内容' + data.testCode })
  const command = {
    async createWithinTransaction(executor, payload) {
      assert.equal(executor, conn)
      assert(snapshot)
      if (schedule) await schedule.before()
      if (fault === 'second' && jobs.length === 1) throw Error('模拟写入第二条失败')
      const id = jobs.length + 101
      jobs.push({
        id, status: 0, ref_type: payload.refType, ref_id: payload.refId,
        warehouse_id: payload.warehouseId, printer_id: payload.printerId, dispatch_reason: payload.dispatchReason,
        created_by: payload.createdBy, dispatch_batch: payload.dispatchBatch,
        content: payload.content, job_type: payload.jobType, copies: payload.copies,
      })
      return { id, printerCode: '合成设备', content: payload.content }
    },
  }
  const moduleDeps = { ...deps, '../print-jobs/print-jobs.issue': issue, '../print-jobs/print-jobs.command': command,
    '../print-jobs/labelRasterService': { renderLabelAsync: render } }
  const templates = load('modules/print-jobs/labelZplTemplate', {
    '../../config/db': { pool: {} },
    './labelRasterService': { renderLabelAsync: render },
    '../print-templates/print-templates.service': { async findDefaultLabel(type, db) {
      assert.equal(db, conn)
      assert.equal(type, 12)
      trace.push('template')
      return { layout: { format: 'zpl', body: '手写模板' } }
    } },
    './labelZpl': { applyZplTemplate(body, vars) {
      assert.equal(body, '手写模板')
      if (vars.bin_barcode.includes('中文')) throw new AppError('模拟制码失败', 400, 'LABEL_RENDER_INVALID')
      return '合成内容' + vars.bin_barcode
    } },
  })
  const label = load('modules/sorting-bins/sorting-bins.label', {
    ...moduleDeps, '../print-jobs/labelRasterDefaults': {}, './sorting-bins.code': codePolicy,
    '../print-jobs/labelZplTemplate': templates,
    '../print-jobs/print-dispatch': { async resolvePrinterForJob(input) {
      assert.equal(input.conn, conn)
      trace.push([input.warehouseId, input.jobType])
      const present = (input.warehouseId === 11 && input.jobType === 'rack_label')
        || (input.warehouseId === 12 && input.jobType === 'location_label')
        || (input.warehouseId === 13 && input.jobType === 'location_label' && printers.some(p=>p.id===73))
      return present ? { printerId: input.warehouseId + 60, dispatchReason: 'binding' } : null
    } },
    '../print-jobs/print-jobs.dispatch': { async getDispatchHintForJob(_code, id, db) {
      assert.equal(db, conn)
      if (fault === 'hint') throw Error('模拟提示读取失败')
      return { code: 'queued', id }
    } },
  })
  const service = load('modules/printers/printers.service', {
    ...moduleDeps, './print-client-auth': {}, '../printer-bindings/coverage': {}, './local-bindings': {},
    './print-mode': require('../backend/src/modules/printers/print-mode'),
  })
  const controller = load('modules/printers/printers.controller', {
    ...deps, './printers.service': service, '../printer-bindings/config-request': {},
    '../../utils/response': { successResponse: (_res, result) => result },
  })
  const { retry } = load('modules/print-jobs/print-jobs.command', {
    ...deps, './print-jobs.issue': issue, '../sorting-bins/sorting-bins.code': codePolicy,
    '../../utils/logger': {}, '../../engine/containerEngine': {}, './printer-health': {}, './print-jobs.helpers': {},
    './print-dispatch': {}, '../printers/print-client-auth': {}, './print-budget': {},
    './print-jobs.status': { STATUS: { FAILED: 3, PENDING: 0 }, CONTAINER_VOID_MESSAGE: 'container voided', ttlMinutes: () => 30 },
    '../packages/package-label': { isPackageLabel: () => false },
    './print-jobs.recovery': fault === 'actualRecovery' ? load('modules/print-jobs/print-jobs.recovery', {
      ...deps, '../../engine/containerEngine': {}, '../packages/package-label': { printJobType: row=>row.job_type },
      './print-jobs.status': { STATUS: { PENDING:0, PRINTING:1, DONE:2, FAILED:3, AWAITING_PRINT:4 } },
    }) : {
      lockPrintJobs: async (_db, ids) => jobs.filter(j => ids.includes(j.id)),
      retireReplacedJobs: async () => {}, SUPERSEDED: 'superseded',
    },
    './print-jobs.query': { findById: async id => ({ id, warehouseId: jobs.find(j => j.id === id).warehouse_id }) },
  })
  const opts = { userId: 41, requestKey: 'fixture-one', scopeWarehouseIds: [11, 12, 13] }
  const testPrint = (id, options = opts) => controller.testPrint({
    params: { id }, headers: { 'x-request-key': options.requestKey },
    user: { userId: options.userId, warehouseIds: options.scopeWarehouseIds },
    pda: options.deviceId ? { warehouseId: options.deviceId } : null,
  }, {}, err => { throw err })
  const other = { isWorkAction: () => false }
  const gate = load('modules/system/system.split-device', {
    '../../middleware/pdaSession': { pdaSessionOptional: () => (req, _res, next) => {
      if (req.device != null) req.pda = req.device
      next()
    } },
    '../inventory/inventory.split-receipt': { isSplitAction: other.isWorkAction },
    '../plastic-boxes/plastic-boxes.receipt': { isPlasticBoxAction: other.isWorkAction },
    '../stockcheck/stockcheck.work-receipt': { isStockcheckWorkAction: other.isWorkAction },
    '../warehouse-tasks/warehouse-work-receipt': other,
    '../warehouse-tasks/warehouse-shortage-receipt': other,
    '../transfer/transfer.work-receipt': other,
    '../inventory/inventory.case-receipt': other,
    '../print-jobs/print-jobs.raw-receipt': other,
    '../print-jobs/print-jobs.issue': issue,
    '../printer-bindings/config-receipt': other,
  })
  const noop = async () => {}
  const status = async (action, {
    userId = opts.userId, requestKey = opts.requestKey, permission = 'bin', warehouses = opts.scopeWarehouseIds,
    requestedFingerprint, isPda, pdaWarehouseId, unrelated = false,
  } = {}) => {
    const system = load('modules/system/system.controller', {
      ...deps, './system.split-device': gate, '../../utils/logger': {},
      '../../utils/response': { successResponse: (_res, result) => result },
      '../packages/packages.receipt-guard': {},
      '../inventory/inventory.split-receipt': { assertSplitReceipt: noop },
      '../sale/sale.commercial-receipts': { assertReceiptScope: noop },
      '../inbound-tasks/inbound-tasks.create-receipt': { assertInboundCreateReceipt: noop, ensureInboundCreateReceiptView: noop },
      '../inbound-tasks/inbound-tasks.edit-receipt': { assertInboundEditReceipt: noop, ensureInboundEditReceiptView: noop },
      '../print-jobs/print-jobs.reprint-intent': { ensureReprintReceiptPermission: noop, assertReprintReceiptScope: noop },
      ...(!unrelated ? { '../print-jobs/print-jobs.issue': issue } : {}),
    })
    const req = {
      query: { action, requestFingerprint: requestedFingerprint }, params: { key: requestKey },
      user: { userId, warehouseIds: warehouses }, permission, device: isPda ? { warehouseId: pdaWarehouseId } : null,
    }
    await new Promise((resolve, reject) => gate.splitReceiptDevice(req, {}, err => err ? reject(err) : resolve()))
    return system.requestStatus(req, {}, e => { throw e })
  }
  return { opts, jobs, bins, printers, operations, issue, trace, status, testPrint, retry,
    one: label.enqueuePrintLabel, batch: label.enqueueBatchPrintLabels }
}

test('两仓分别按原用途回退选机并同仓同批，缺机计数保留', async () => {
  const f = fixture()
  const result = await f.batch([1, 2, 2, 3, 4], f.opts)
  assert.deepEqual(result.jobIds, [101, 102, 103])
  assert.deepEqual([result.total, result.queuedCount, result.unprintableCount], [4, 3, 1])
  assert.deepEqual(f.jobs.map(j => [j.printer_id, j.job_type]), [[71, 'rack_label'], [71, 'rack_label'], [72, 'location_label']])
  assert(f.jobs.every(j => j.copies === 1 && !!j.dispatch_batch))
  assert.equal(f.jobs[0].dispatch_batch, f.jobs[1].dispatch_batch)
  assert.notEqual(f.jobs[1].dispatch_batch, f.jobs[2].dispatch_batch)
  assert.equal(f.trace.filter(row => row[0] === 11 && row[1] === 'location_label').length, 1)
  assert.equal(f.trace.filter(row => row === 'template').length, 1)
  assert.deepEqual(f.jobs.map(j => j.content), ['合成内容A01', '合成内容A02', '合成内容B01'])
  assert.equal(await f.one(4, f.opts), null)
  assert.deepEqual(await f.one(4, f.opts), { queued: false, jobId: null, replayed: true })
  assert.equal(f.trace.filter(row => row === 'template').length, 1)
  assert.equal(f.jobs.length, 3)
})

for (const fault of ['render', 'second', 'hint', 'receipt']) {
  test('整批事务不留半批或假回执 ' + fault, async () => {
    const f = fixture(fault)
    await assert.rejects(f.batch(fault === 'render' ? [1, 2, 5] : [1, 2], f.opts), /模拟/)
    assert.deepEqual(f.jobs, [])
    assert.deepEqual(f.operations, [])
    assert.deepEqual(f.trace.slice(-2), ['rollback', 'release'])
  })
}

test('拒绝空白别名、越仓和不存在，不允许新的请求键覆盖旧失效意图', async () => {
  const f = fixture()
  await assert.rejects(f.batch([1, 6], f.opts), { code: 'SORTING_BIN_CODE_AMBIGUOUS' })
  await assert.rejects(f.batch([1, 3], { ...f.opts, scopeWarehouseIds: [11] }), { statusCode: 403 })
  await assert.rejects(f.batch([1, 99], f.opts), { statusCode: 404 })
  await assert.rejects(f.batch([1], { ...f.opts, requestKey: 'reprint-v2-1000000000000-old' }), { code: 'PRINT_ISSUE_EXPIRED' })
  assert.deepEqual(f.jobs, [])
  assert.deepEqual(f.operations, [])
})

test('同键原提交与原确认不重复入队，换集合拒绝，明确新键和无键仍能另办', async () => {
  const f = fixture()
  const a = await f.batch([2, 1], f.opts)
  f.jobs[0].status = 2
  f.jobs[1].status = 3
  const repeated = await f.batch([1, 2, 2], f.opts)
  assert.deepEqual(repeated.jobIds, a.jobIds)
  assert.equal(repeated.replayed, true)
  await assert.rejects(f.batch([1, 3], f.opts), { statusCode: 409 })
  await assert.rejects(f.batch([2], f.opts), { statusCode: 409 })
  assert.equal(f.jobs.length, 2)
  const another = await f.batch([1, 2], { ...f.opts, requestKey: 'fixture-new' })
  assert.deepEqual(another.jobIds, [103, 104])
  assert.notEqual(f.jobs[0].dispatch_batch, f.jobs[2].dispatch_batch)
  const single = await f.one(1, f.opts)
  f.jobs[4].status = 2
  assert.equal((await f.one(1, f.opts)).id, single.id)
  await assert.rejects(f.one(2, f.opts), { statusCode: 409 })
  await f.one(1, { userId: 41 })
  assert.equal(f.jobs.length, 6)
})

test('宽前缀查询仍受账号、岗位、原仓、当前仓和设备范围限制，未绑定被跳过的仓也校验', async () => {
  const f = fixture()
  const first = await f.batch([1, 3, 4], f.opts)
  const r = await f.status('print')
  assert.equal(r.printIssueVersion, 1)
  assert.deepEqual(r.data.result.jobIds, first.jobIds)
  assert.deepEqual(Object.keys(r.data).sort(), ['action', 'fingerprint', 'result', 'version'])
  assert.doesNotMatch(JSON.stringify(r), /合成设备|合成内容|ackToken|credential|printerName|members/)
  assert.equal((await f.status(f.issue.BATCH, { userId: 42 })).status, 'not_found')
  await assert.rejects(f.status('print', { permission: 'test' }), /无权限/)
  await assert.rejects(f.status('print', { warehouses: [11, 12] }), { statusCode: 403 })
  await assert.rejects(f.status('print', { isPda: true, pdaWarehouseId: 11 }), { statusCode: 403 })
  await assert.rejects(f.status('print', { isPda: true }), { statusCode: 403 })
  await assert.rejects(f.status('print', { requestedFingerprint: '0'.repeat(64) }), { statusCode: 409 })
  f.printers[0].warehouse_id = 27
  await assert.rejects(f.status('print'), { statusCode: 403 })
  f.printers[0].warehouse_id = 11
  f.bins[2].warehouse_id = 27
  await assert.rejects(f.status('print'), { statusCode: 403 })
  await assert.rejects(f.batch([1, 3, 4], f.opts), { statusCode: 403 })
  assert.equal(f.jobs.length, 2)
})

test('指定测试机不走用途选择，记录登录人及提交时模式，改机拒绝且原键不随模式更新重建', async () => {
  const f = fixture()
  const first = await f.testPrint(72)
  assert.equal(first.printMode, 'tspl_raw')
  assert.equal(first.online, false)
  assert.equal(f.jobs[0].printer_id, 72)
  assert.equal(f.jobs[0].dispatch_reason, 'test_print')
  assert.equal(f.jobs[0].created_by, 41)
  f.printers[1].print_mode = 'driver'
  assert.equal((await f.testPrint(72)).jobId, first.jobId)
  assert.equal((await f.status('print', { permission: 'test' })).data.result.printMode, 'tspl_raw')
  await assert.rejects(f.testPrint(71), { statusCode: 409 })
  assert.equal(f.jobs.length, 1)
  const second = await f.testPrint(72, { ...f.opts, requestKey: 'another-test' })
  assert.equal(second.printMode, 'driver')
  assert.equal(f.jobs.length, 2)
  f.jobs[0].printer_id = 71
  await assert.rejects(f.status(f.issue.TEST, { permission: 'test' }), { statusCode: 409 })
})

test('人工重试失败之后的旧键只查原号，新点击能重试，领取中和已完成不允许开启', async () => {
  const f = fixture()
  const first = await f.one(1, f.opts)
  const job = f.jobs[0]
  job.status = 3
  assert.equal((await f.retry(first.id, [11], f.opts)).id, first.id)
  assert.equal(job.status, 0)
  job.status = 3
  assert.equal((await f.retry(first.id, [11], f.opts)).replayed, true)
  assert.equal(job.status, 3)
  assert.equal(f.trace.filter(x => x === 'retry').length, 1)
  await f.retry(first.id, [11], { ...f.opts, requestKey: 'manual-new' })
  assert.equal(f.trace.filter(x => x === 'retry').length, 2)
  for (const state of [1, 2]) {
    f.jobs[0].status = state
    await assert.rejects(f.retry(first.id, [11], { ...f.opts, requestKey: 'next' + state }), { statusCode: 409 })
  }
  f.bins[0].warehouse_id = 91
  await assert.rejects(f.status(f.issue.RETRY, { permission: 'retry' }), { statusCode: 403 })
})

test('损坏的回执和绑定到另一格的任务不返回、不再入队', async () => {
  const f = fixture()
  await f.one(1, f.opts)
  f.jobs[0].ref_id = 2
  await assert.rejects(f.status('print'), { statusCode: 409 })
  await assert.rejects(f.one(1, f.opts), { statusCode: 409 })
  f.jobs[0].ref_id = 1
  f.operations[0].response_json = '{'
  await assert.rejects(f.status('print'), { statusCode: 409 })
  await assert.rejects(f.one(1, f.opts), { statusCode: 409 })
  assert.equal(f.jobs.length, 1)
})


test('打印提交和重放沿用账号与设备交集，路由保留岗位校验', async () => {
  const f = fixture()
  await assert.rejects(f.testPrint(72, { ...f.opts, deviceId: 11 }), { statusCode: 403 })
  assert.equal(f.jobs.length, 0)
  const first = await f.testPrint(72, { ...f.opts, deviceId: 12 })
  await assert.rejects(f.testPrint(72, { ...f.opts, deviceId: 11 }), { statusCode: 403 })
  assert.equal((await f.testPrint(72, { ...f.opts, deviceId: 12 })).jobId, first.jobId)
  assert.equal(f.jobs.length, 1)
  const routes = module => fs.readFileSync(path.resolve(__dirname, '../backend/src/modules', module, module + '.routes.js'), 'utf8')
  assert.match(routes('printers'), /router\.post\('\/:id\/test-print',\s*pdaSessionOptional\(\),\s*requirePermission\(PERMISSIONS\.PRINT_PRINTER_MANAGE\)/)
  const binRoutes = routes('sorting-bins')
  assert.match(binRoutes, /router\.post\('\/:id\/print-label',\s*pdaSessionOptional\(\),\s*requirePermission\(PERMISSIONS\.SORTING_BIN_MANAGE\)/)
  assert.match(binRoutes, /router\.post\('\/print-labels',\s*pdaSessionOptional\(\),\s*requirePermission\(PERMISSIONS\.SORTING_BIN_MANAGE\)/)
})

test('未命中回执仅按四种明确动作及岗位声明协议，其他查询不加载打印协议', async () => {
  const f = fixture()
  for (const [action, permission] of [[f.issue.ONE, 'bin'], [f.issue.BATCH, 'bin'], [f.issue.TEST, 'test'], [f.issue.RETRY, 'retry']]) {
    const r = await f.status(action, { permission })
    assert.equal(r.status, 'not_found')
    assert.equal(r.printIssueVersion, 1)
    assert.ok(Number.isSafeInteger(r.printIssueTimeMs) && Math.abs(r.printIssueTimeMs - Date.now()) < 30000)
    assert.equal(r.data, null)
    await assert.rejects(f.status(action, { permission: 'other' }), /无权限/)
  }
  for (const action of ['print', 'print.raw', 'print.printerTest.123', 'purchase.create', 'sale.create']) {
    const r = await f.status(action, { unrelated: true })
    assert.equal(r.status, 'not_found')
    assert.equal(r.printIssueVersion, undefined)
    assert.equal(r.printIssueTimeMs, undefined)
  }
})

test('设备范围同时限制明确动作与宽前缀，普通单仓操作仍能查到本人原任务', async () => {
  const f = fixture()
  const single = await f.one(1, f.opts)
  for (const action of [f.issue.ONE, 'print']) {
    const r = await f.status(action, { isPda: true, pdaWarehouseId: 11 })
    assert.equal(r.data.result.jobId, single.id)
    await assert.rejects(f.status(action, { isPda: true, pdaWarehouseId: 12 }), { statusCode: 403 })
  }
})

test('原回执用户及任务发起人须匹配，历史人工重试可以由获授权的另一人办理', async () => {
  const f = fixture()
  const job = await f.one(1, f.opts)
  const raw = f.operations[0].response_json
  const original = JSON.parse(raw)
  f.operations[0].response_json = JSON.stringify({ ...original, actorId: 42 })
  await assert.rejects(f.status(f.issue.ONE), { statusCode: 409 })
  await assert.rejects(f.one(1, f.opts), { statusCode: 409 })
  f.operations[0].response_json = raw
  f.jobs[0].created_by = 42
  await assert.rejects(f.status('print'), { statusCode: 409 })
  await assert.rejects(f.one(1, f.opts), { statusCode: 409 })
  assert.equal(f.jobs.length, 1)
  f.jobs[0].status = 3
  assert.equal((await f.retry(job.id, [11], f.opts)).id, job.id)
  const history = await f.status(f.issue.RETRY, { permission: 'retry' })
  assert.equal(history.data.result.id, job.id)
  assert.equal(f.jobs[0].created_by, 42)
  assert.equal(f.jobs.length, 1)
})

function codesFixture() {
  const writes = []
  const saved = [{ id: 9, code: ' 旧格', warehouse_id: 11, remark: '前', capacity: 2 }]
  const captures = []
  const query = async (sql,p=[]) => {
    const text=sql.replace(/\s+/g,' ').trim()
    if(text.startsWith('SELECT id FROM sorting_bins WHERE warehouse_id='))return [saved.filter(row=>row.warehouse_id===p[0]&&row.code===p[1])]
    if(text.startsWith('INSERT INTO sorting_bins ')){
      const id=saved.length+9
      saved.push({id,code:p[0],warehouse_id:p[1],remark:p[2]||null})
      writes.push(p[0])
      return [{insertId:id}]
    }
    if(text.startsWith('SELECT warehouse_id FROM sorting_bins WHERE id='))return [saved.filter(row=>row.id===p[0])]
    if(text.startsWith('UPDATE sorting_bins SET remark=?, capacity=?')){
      assert(!text.includes('code='))
      const row=saved.find(r=>r.id===p[2])
      row.remark=p[0];row.capacity=p[1]
      return [{affectedRows:1}]
    }
    assert.fail('unexpected query')
  }
  let capture
  const conn = {query, async beginTransaction(){capture=structuredClone(saved)}, async commit(){capture=null}, async rollback(){saved.splice(0,saved.length,...capture)},release(){}}
  const pool = {query,async getConnection(){return conn}}
  const svc=load('modules/sorting-bins/sorting-bins.service',{
    '../../config/db': {pool}, '../../utils/AppError': AppError, '../../utils/tx':tx, '../../utils/warehouseScope':scope,
    '../../utils/operationRequest':{
      beginResourceOperationRequest:()=>assert.fail('建格不应申请释放回执'),
      completeOperationRequest:()=>assert.fail('建格不应完成释放回执'),
    },
    '../../constants/warehouseTaskStatus':{}, '../../utils/unitConversion':{}, '../../engine/containerEngine':{},
    '../warehouse-tasks/warehouse-tasks.sorting-bin':{autoAssignAfterCommit:async()=>captures.push('assign')},
    '../warehouses/warehouse-references':{lockWarehouseReferences:async()=>captures.push('lock')},
    './sorting-bins.code':codePolicy,
  })
  return {svc,writes,saved,captures}
}

test('单建拒绝首尾或纯空白，保留中间空格和旧格位非格号资料',async()=>{
  const {svc,writes,saved,captures}=codesFixture()
  for(const code of [' A01','A01 ','\tA01','A01\n','　A01','A01\u00a0','   ']){
    await assert.rejects(svc.create({warehouseId:11,code},[11]),e=>e.statusCode===400&&e.code==='SORTING_BIN_CODE_AMBIGUOUS')
  }
  assert.deepEqual(writes,[])
  assert.deepEqual(captures,[])
  await svc.create({warehouseId:11,code:'A 01'},[11])
  assert.deepEqual(writes,['A 01'])
  assert.deepEqual(captures,['lock','assign'])
  await svc.update(9,{remark:'后',capacity:5},[11])
  assert.deepEqual(saved[0],{id:9,code:' 旧格',warehouse_id:11,remark:'后',capacity:5})
  await assert.rejects(svc.create({warehouseId:12,code:' X'},[11]),{statusCode:403})
})

test('批量按最终格号判定，前缀末尾空格生成中间空格仍保留，重号不二次分配',async()=>{
  const f=codesFixture()
  const create=prefix=>f.svc.batchCreate({warehouseId:11,prefix,from:1,to:2},[11])
  for(const prefix of [' A','\tA','　','\u00a0B']){
    await assert.rejects(create(prefix),e=>e.statusCode===400&&e.code==='SORTING_BIN_CODE_AMBIGUOUS')
  }
  assert.deepEqual(f.writes,[])
  assert.deepEqual(f.captures,[])
  const valid=await create('A ')
  assert.deepEqual(valid.map(x=>x.code),['A 01','A 02'])
  assert.deepEqual(await create('A '),[])
  assert.deepEqual(f.captures,['lock','assign'])
})

test('已排队历史异常格位不回改，原键只读且新键拒绝，不影响同仓正常格',async()=>{
  const f=fixture()
  const original=await f.one(1,f.opts)
  const stored=structuredClone(f.jobs)
  f.bins[0].code=' A01'
  const old=await f.one(1,f.opts)
  assert.equal(old.replayed,true)
  assert.equal(old.id,original.id)
  await assert.rejects(f.one(1,{...f.opts,requestKey:'new'}),{code:'SORTING_BIN_CODE_AMBIGUOUS'})
  await assert.rejects(f.batch([2,1],{...f.opts,requestKey:'new-batch'}),{code:'SORTING_BIN_CODE_AMBIGUOUS'})
  assert.deepEqual(stored,f.jobs)
  assert.equal(f.operations.length,1)
  const other=await f.one(2,{...f.opts,requestKey:'normal'})
  assert.notEqual(other.id,original.id)
  assert.equal(f.jobs.length,2)
})
test('无绑定仓按原规则跳过并保留离线已绑定仓，单格原回执不随重新绑定新印',async()=>{
  const f=fixture()
  f.bins[3].code=' C01'
  const mixed=await f.batch([4,3,2,1],f.opts)
  assert.deepEqual([mixed.total,mixed.queuedCount,mixed.unprintableCount],[4,3,1])
  assert.deepEqual(f.jobs.map(j=>j.warehouse_id),[11,11,12])
  assert.equal(f.jobs[0].dispatch_batch,f.jobs[1].dispatch_batch)
  assert.notEqual(f.jobs[1].dispatch_batch,f.jobs[2].dispatch_batch)
  const no=await f.one(4,{...f.opts,requestKey:'unbound'})
  assert.equal(no,null)
  f.printers.push({id:73,warehouse_id:13})
  const skipped = await f.one(4,{...f.opts,requestKey:'unbound'})
  assert.deepEqual(skipped, { replayed:true, queued:false, jobId:null })
  assert.equal(f.operations.length,2)
  assert.equal(f.jobs.length,3)
  await assert.rejects(f.one(4,{...f.opts,requestKey:'new-after-bind'}),{code:'SORTING_BIN_CODE_AMBIGUOUS'})
  assert.equal(f.jobs.length,3)
})
test('旧客户端无键第三格渲染失败整批零入队。明确重新选取正常格后可正常印',async()=>{
  const f=fixture()
  const legacy={userId:41,scopeWarehouseIds:[11,12]}
  await assert.rejects(f.batch([1,2,5],legacy),{code:'LABEL_RENDER_INVALID'})
  assert.equal(f.jobs.length,0)
  assert.equal(f.operations.length,0)
  const response=await f.batch([1,2],legacy)
  assert.equal(response.queuedCount,2)
})
test('同一请求内 100 个唯一格号全数入队，101 格拒绝，反序原键只查首批',async()=>{
  const f=fixture()
  f.bins.splice(0,f.bins.length,...Array.from({length:101},(_,i)=>({id:i+1,code:'T'+String(i+1),warehouse_id:11})))
  const ids=f.bins.map(b=>b.id)
  await assert.rejects(f.batch(ids,f.opts),{code:'SORTING_BIN_PRINT_IDS_INVALID'})
  assert.equal(f.jobs.length,0)
  const first=await f.batch(ids.slice(0,100),f.opts)
  assert.equal(first.queuedCount,100)
  assert.equal(f.trace.filter(row => row === 'template').length,1)
  assert.equal(new Set(f.jobs.map(j => j.content)).size,100)
  assert.equal(new Set(first.jobIds).size,100)
  assert.equal(new Set(f.jobs.map(j=>j.dispatch_batch)).size,1)
  const replay=await f.batch(ids.slice(0,100).reverse(),f.opts)
  assert.equal(replay.replayed,true)
  assert.deepEqual(replay.jobIds,first.jobIds)
  assert.equal(f.jobs.length,100)
})


test('旧失败标签原格号有前导空白，ref_code 被去空白，手工重新出纸仍应拒绝',async()=>{
  const f=fixture('actualRecovery')
  const old=await f.one(1,f.opts)
  // 模拟旧版已存任务。旧制码和 ref_code 均丢掉首尾空白，只有原格位保留真实编号。
  f.bins[0].code=' A01'
  Object.assign(f.jobs[0],{status:3,ref_code:'A01'})
  const before=structuredClone(f.jobs)
  await assert.rejects(f.retry(old.id,[11],{...f.opts,requestKey:'manual-legacy'}),
    e=>e.statusCode===400&&e.code==='SORTING_BIN_CODE_AMBIGUOUS')
  assert.deepEqual(f.jobs,before)
  assert.equal(f.operations.length,1)
  assert(f.trace.includes('source-lock'))
  assert(f.trace.indexOf('source-lock')<f.trace.indexOf('job-lock'))
  assert.equal(f.trace.includes('retry'),false)
})
test('过去成功办理的重试原键只查，不更改现已排队或已领取的任务，不改写异常源格号',async()=>{
  const f=fixture('actualRecovery')
  const old=await f.one(1,f.opts)
  f.jobs[0].status=3
  const retryOpts={...f.opts,requestKey:'retry-record'}
  await f.retry(old.id,[11],retryOpts)
  f.bins[0].code='A01 '
  for(const status of [0,1,2,3]){
    f.jobs[0].status=status
    const r=await f.retry(old.id,[11],retryOpts)
    assert.equal(r.replayed,true)
    assert.equal(r.id,old.id)
    assert.equal(f.jobs[0].status,status)
  }
  assert.equal(f.trace.filter(x=>x==='source-lock').length,1)
  assert.equal(f.trace.filter(x=>x==='retry').length,1)
  for(const status of [0,1,2]) {
    f.jobs[0].status=status
    await assert.rejects(f.retry(old.id,[11],{...f.opts,requestKey:'next-'+status}),{code:'PRINT_JOB_STATE_CONFLICT'})
    assert.equal(f.jobs[0].status,status)
  }
  assert.equal(f.bins[0].code,'A01 ')
})
test('旧客户端无请求键只在明确人工重试时验证异常来源，中间空格的失败任务保留重试',async()=>{
  const f=fixture('actualRecovery')
  const original=await f.one(1,f.opts)
  f.jobs[0].status=3
  f.bins[0].code='　A01'
  await assert.rejects(f.retry(original.id,[11],{}),{code:'SORTING_BIN_CODE_AMBIGUOUS'})
  assert.equal(f.jobs[0].status,3)
  f.bins[0].code='A 01'
  f.jobs[0].ref_code='A 01'
  assert.equal((await f.retry(original.id,[11],{})).id,original.id)
  assert.equal(f.jobs[0].status,0)
  assert.equal(f.operations.length,1)
})


for (const mode of ['same','changed','first-rollback','ack-lost']) {
  test('两连接同键唯一行等待的内存模型 '+mode, async()=>{
    const locked=Promise.withResolvers()
    const blocked=Promise.withResolvers()
    const proceed=Promise.withResolvers()
    const released=Promise.withResolvers()
    const trace=[]
    let modelLock,rows=[],committed=[],failedReply=false,txCount=0
    function session(n){
      return {
        async insert(p,operations,jobs) {
          const key=JSON.stringify(p.slice(0,3))
          if(!modelLock){
            modelLock=key
            assert.equal(n,1)
            locked.resolve()
            trace.push('owned')
          }else{
            assert.equal(modelLock,key)
            trace.push('wait')
            blocked.resolve()
            await released.promise
            trace.push('continue')
          }
          operations.splice(0,operations.length,...structuredClone(rows))
          jobs.splice(0,jobs.length,...structuredClone(committed))
        },
        async before() {
          if(n===1){await proceed.promise}
        },
        commit(operations,jobs){
          txCount++
          rows=structuredClone(operations)
          committed=structuredClone(jobs)
          trace.push('commit'+n)
          released.resolve()
        },
        rollback(){
          trace.push('rollback'+n)
          released.resolve()
        },
      }
    }
    const first=fixture(mode==='first-rollback'?'second':'',session(1))
    const second=fixture('',session(2))
    const left=first.batch([1,2],first.opts).then(value=>{
      if(mode==='ack-lost'){failedReply=true;throw Error('acknowledgement lost')}
      return value
    }).then(r=>({r}),e=>({e}))
    await locked.promise
    const right=second.batch(mode==='changed'?[1,3]:[2,1],second.opts).then(r=>({r}),e=>({e}))
    await blocked.promise
    assert.equal(committed.length,0)
    proceed.resolve()
    const [a,b]=await Promise.all([left,right])
    assert.equal(committed.length,2)
    assert.equal(rows.length,1)
    assert.deepEqual(committed.map(j=>j.ref_id),[1,2])
    assert.equal(new Set(committed.map(j=>j.dispatch_batch)).size,1)
    assert.equal(trace[0],'owned')
    assert.equal(trace[1],'wait')
    if(mode==='first-rollback'){
      assert.match(a.e.message,/模拟写入第二条失败/)
      assert.equal(b.r.queuedCount,2)
      assert.equal(b.r.replayed,undefined)
      assert.equal(txCount,1)
      assert(trace.indexOf('rollback1')<trace.indexOf('continue'))
    }else{
      if(mode==='ack-lost'){assert(failedReply);assert.match(a.e.message,/lost/)}
      else assert.equal(a.r.queuedCount,2)
      assert(trace.indexOf('commit1')<trace.indexOf('continue'))
      if(mode==='changed'){
        assert.equal(b.e.statusCode,409)
        assert.equal(txCount,1)
      }else{
        assert.equal(b.r.replayed,true)
        assert.equal(b.r.queuedCount,2)
        assert.equal(txCount,2)
      }
    }
  })
}
