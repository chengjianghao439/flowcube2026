'use strict'
// Run the actual controller/services; replace only external database/dispatch boundaries.
// Removing any added warehouse filter, raw namespace or body check makes these fail.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const root = path.resolve(__dirname, '..')
const backend = path.join(root, 'backend/src')
const ExcelJS = require('../backend/node_modules/exceljs')
function loader(overrides) {
  const cache = new Map()
  function load(file) {
    file = path.resolve(file)
    if (overrides.has(file)) return overrides.get(file)
    if (cache.has(file)) return cache.get(file).exports
    const m = new Module(file, module)
    m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file)); cache.set(file, m)
    const native = m.require.bind(m)
    m.require = name => name.startsWith('.') ? load(require.resolve(path.resolve(path.dirname(file), name))) : native(name)
    const before = process.env.FLOWCUBE_SECURITY_SCOPE_BASELINE_DIR && path.join(process.env.FLOWCUBE_SECURITY_SCOPE_BASELINE_DIR, path.relative(root, file))
    m._compile(fs.readFileSync(before && fs.existsSync(before) ? before : file, 'utf8'), file)
    return m.exports
  }
  return load
}
function notificationFixture({ stockAlerts = false } = {}) {
  const calls = []
  const aliases = ['failedPrintJobs', 'inboundPrintFailures', 'overdueInboundPutaway', 'outboundPrintFailures', 'staleWavePicking', 'staleWaveSorting', 'logisticsPrintFailures']
  const pool = { async query(sql, params = []) {
    calls.push({ sql, params })
    const alias = sql.match(/COUNT\(\*\) AS (\w+)/)?.[1]
    const scope = params.find(Array.isArray)
    const visible = /AND 1=0/.test(sql) ? [] : /warehouse_id IN \(\?\)/.test(sql) ? [22, 11].filter(id => scope.includes(id)) : [22, 11]
    if (aliases.includes(alias)) return [[{ [alias]: visible.length }]]
    if (stockAlerts && alias === 'staleCount') return [[{ staleCount: 3 }]]
    if (/AS taskId/.test(sql)) return [visible.map(id => ({ taskId: id * 10 }))]
    if (/AS waveId/.test(sql)) return [visible.map(id => ({ waveId: id * 10, waveNo: 'SYNTHETIC-' + id }))]
    if (alias === 'pendingTransfer') {
      const total = /AND 1=0/.test(sql) ? 0 : /from_warehouse_id IN/.test(sql) ? Number(scope.includes(11) || scope.includes(22)) : 1
      return [[{ [alias]: total }]]
    }
    if (['unpaidPayable', 'unpaidReceivable', 'overduePayable', 'overdueReceivable'].includes(alias)) return [[{ [alias]: 7 }]]
    return [[{ [alias || 'count']: 0 }]]
  } }
  const load = loader(new Map([
    [path.join(backend, 'config/db.js'), { pool }],
    [path.join(backend, 'utils/inboundThresholds.js'), { getInboundClosureThresholds: async () => ({ printTimeoutMinutes: 10, putawayTimeoutHours: 24 }) }],
    [path.join(backend, 'engine/containerEngine.js'), { CONTAINER_STATUS: { PENDING_PUTAWAY: 4 } }],
    ...(stockAlerts ? [[path.join(backend, 'utils/supplyDemandProjection.js'), { countLowStockWithInTransit: async () => 2 }]] : []),
  ]))
  return { calls, aliases, build: load(path.join(backend, 'modules/notifications/notifications.service.js')).buildNotifications }
}
for (const [label, scope, expected, target] of [['A仓', [11], 1, 110], ['B仓', [22], 1, 220], ['多仓', [11, 22], 2, 220], ['空范围', [], 0, null], ['不限仓', null, 2, 220]]) {
  test(`通知${label}：全部仓库异常计数及跳转标识沿同一范围，财务/调拨原口径保留`, async () => {
    const f = notificationFixture(); const result = await f.build(scope, null)
    for (const alias of f.aliases) assert.equal(result.counts[alias], expected, alias)
    const targets = result.items.filter(i => ['INBOUND_PRINT_FAILED', 'INBOUND_PUTAWAY_TIMEOUT', 'OUTBOUND_PRINT_FAILED', 'WAVE_STALE_PICKING', 'WAVE_STALE_SORTING'].includes(i.code))
    if (target === null) assert.equal(targets.length, 0)
    else {
      assert.equal(targets.length, 5)
      for (const item of targets) assert.match(item.path, new RegExp(String(target)), item.code)
    }
    assert.equal(result.counts.unpaidPayable, 7); assert.equal(result.counts.overdueReceivable, 7)
    assert.equal(result.counts.pendingTransfer, scope?.length === 0 ? 0 : 1)
    // 排除同一来源后续成功的子查询也含 'package'。要按主查询、来源和状态唯一配对。
    const sources = {
      inboundPrintFailures: /FROM print_jobs j\s+INNER JOIN inventory_containers c[^\n]+j\.ref_type = 'inventory_container'/,
      overdueInboundPutaway: /FROM inventory_containers c\s+INNER JOIN inbound_tasks t/,
      outboundPrintFailures: /FROM print_jobs j\s+INNER JOIN packages p[^\n]+j\.ref_type = 'package'/,
      staleWavePicking: /FROM picking_waves\s+WHERE status = 2/,
      staleWaveSorting: /FROM picking_waves\s+WHERE status = 3/,
    }
    for (const [alias, source] of Object.entries(sources)) {
      const counts = f.calls.filter(r => r.sql.includes('COUNT(*) AS ' + alias) && source.test(r.sql))
      const targets = f.calls.filter(r => /AS (taskId|waveId)/.test(r.sql) && source.test(r.sql))
      assert.equal(counts.length, 1, alias)
      assert.equal(targets.length, 1, alias)
      const [q] = counts, [targetQ] = targets
      const authorization = sql => sql.match(/AND (?:(?:\w+\.)?warehouse_id IN \(\?\)|1=0)/g) || []
      assert.deepEqual(authorization(q.sql), authorization(targetQ.sql), 'COUNT/target must share warehouse authorization; original target-link predicates stay intact')
      assert.deepEqual(q.params, targetQ.params)
    }
  })
}
test('通知按实际岗位取数，只给具有目的页权限的用户报表或批次链接', async () => {
  const { PERMISSIONS: P } = require('../backend/src/constants/permissions')
  for (const extras of [[], [P.PICKING_WAVE_VIEW, P.REPORT_VIEW]]) {
    const f = notificationFixture({ stockAlerts: true })
    const result = await f.build([11], null, { roleId: 2, permissions: [P.INBOUND_ORDER_VIEW, P.INVENTORY_VIEW, P.PRINT_JOB_VIEW, ...extras] })
    const link = code => result.items.find(item => item.code === code)?.path
    assert.ok(f.calls.some(q => q.sql.includes('AS pendingInbound')))
    assert.ok(f.calls.some(q => q.sql.includes('AS overdueInboundPutaway') && q.sql.includes('transfer_order_id IS NULL')))
    assert.equal(link('OUTBOUND_PRINT_FAILED'), extras.length ? '/picking-waves?waveId=110&focus=print-closure' : '/settings/barcode-print-query?category=outbound&status=failed')
    assert.equal(link('LOW_STOCK'), extras.length ? '/reports/replenishment' : '/inventory')
    assert.equal(link('STALE_STOCK'), extras.length ? '/reports/inventory-aging' : '/inventory')
  }
})
function importFixture() {
  const calls = []
  const pool = { async query(sql, params = []) {
    calls.push({ sql, params })
    if (sql.includes('FROM product_items')) return [[{ code: 'SYNTHETIC-P1', name: '合成商品', unit: '件' }]]
    if (sql.includes('FROM inventory_warehouses')) {
      const scope = params.find(Array.isArray)
      return [[{ id: 11, name: '合成A仓' }, { id: 22, name: '合成B仓' }].filter(row => !/AND 1=0/.test(sql) && (!/IN \(\?\)/.test(sql) || scope.includes(row.id)))]
    }
    throw new Error('unexpected import SQL')
  } }
  const load = loader(new Map([[path.join(backend, 'config/db.js'), { pool }]]))
  return { calls, service: load(path.join(backend, 'modules/import/import.service.js')), controller: load(path.join(backend, 'modules/import/import.controller.js')) }
}
for (const [label, scope, ids, pda] of [
  ['限仓', [11], [11]], ['空范围', [], []], ['多仓', [11, 22], [11, 22]], ['不限仓', null, [11, 22]],
  ['多仓设备绑定', [11, 22], [11], { warehouseId: 11 }],
  ['不限仓账号设备绑定', null, [22], { warehouseId: 22 }],
  ['设备与账号无交集', [11], [], { warehouseId: 22 }],
]) {
  test(`库存模板${label}：真实XLSX参考页与填报页一致，只读生成`, async () => {
    const f = importFixture(); let buffer; let failure
    await f.controller.downloadStockTemplate({ user: { warehouseIds: scope }, pda, query: { warehouseIds: [22] } }, { setHeader() {}, send(b) { buffer = b } }, e => { failure = e })
    assert.ifError(failure)
    const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(buffer)
    const values = (name, col) => workbook.getWorksheet(name).getColumn(col).values.slice(2).map(Number)
    assert.deepEqual(values('仓库参考', 1), ids)
    assert.deepEqual(values('库存初始化', 2), ids)
    assert.deepEqual(workbook.worksheets.map(w => w.name), ['库存初始化', '仓库参考'])
    assert.ok(f.calls.every(q => /^SELECT /.test(q.sql)))
  })
}
function printFixture() {
  const state = { nextId: 100, queries: [], jobs: new Map(), operations: new Map() }
  const conn = {
    async beginTransaction() { this.snapshot = structuredClone({ jobs: state.jobs, operations: state.operations }) },
    async commit() { this.snapshot = null },
    async rollback() { if (this.snapshot) { state.jobs = this.snapshot.jobs; state.operations = this.snapshot.operations; this.snapshot = null } },
    release() {},
    async query(sql, params = []) {
      state.queries.push({ sql, params })
      if (/INSERT INTO operation_requests/.test(sql)) {
        const key = JSON.stringify(params.slice(0, 3))
        if (state.operations.has(key)) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' })
        const row = { id: state.nextId++, request_key: params[0], action: params[1], user_id: params[2], status: params[3] }
        state.operations.set(key, row); return [{ insertId: row.id }]
      }
      if (/SELECT \*\s+FROM operation_requests/.test(sql)) return [[state.operations.get(JSON.stringify(params.slice(0, 3)))].filter(Boolean)]
      if (/UPDATE operation_requests/.test(sql)) {
        const row = [...state.operations.values()].find(r => r.id === params[5]); assert.ok(row)
        Object.assign(row, { status: params[0], response_json: params[1], response_message: params[2], resource_type: params[3], resource_id: params[4] }); return [{ affectedRows: 1 }]
      }
      if (/SELECT id FROM print_jobs\s+WHERE job_unique_key\s*=/.test(sql)) {
        const activeStatuses = params.slice(1, -2)
        const whId = params[params.length - 2]
        const jType = params[params.length - 1]
        return [[...state.jobs.values()].filter(j => j.job_unique_key === params[0] && activeStatuses.includes(j.status) && j.warehouse_id === whId && j.job_type === jType).map(j => ({ id: j.id }))]
      }
      if (/SELECT id FROM print_jobs WHERE job_unique_key LIKE/.test(sql)) return [[...state.jobs.values()].filter(j => j.job_unique_key?.startsWith(params[0].slice(0, -1)) && j.created_by === params[1]).sort((a,b) => b.id-a.id).slice(0,1).map(j => ({ id: j.id }))]
      if (/WHERE j.id=\?/.test(sql)) return [[state.jobs.get(Number(params[0]))].filter(Boolean)]
      if (/INSERT INTO print_jobs/.test(sql)) {
        const columns = sql.match(/INSERT INTO print_jobs\s*\(([^)]+)\)/)[1].split(',').map(v => v.trim())
        const row = { id: state.nextId++ }; let index = 0
        for (const col of columns) row[col] = col === 'created_by_name' ? '合成人员' + params[index++] : col === 'expires_at' ? (index++, '2030-01-01') : params[index++]
        state.jobs.set(row.id, row); return [{ insertId: row.id }]
      }
      if (/FROM printers/.test(sql)) return [[{ id: 3, code: 'SYNTHETIC-P', status: 1, warehouse_id: 11 }]]
      throw new Error('Unexpected print SQL: ' + sql)
    },
  }
  const pool = { query: conn.query.bind(conn), getConnection: async () => conn }
  const overrides = new Map([
    [path.join(backend, 'config/db.js'), { pool }],
    [path.join(backend, 'utils/logger.js'), { warn() {} }],
    [path.join(backend, 'utils/inboundThresholds.js'), { DEFAULT_INBOUND_THRESHOLDS: { printTimeoutMinutes: 10 } }],
    [path.join(backend, 'engine/containerEngine.js'), { CONTAINER_STATUS: {} }],
    [path.join(backend, 'engine/inventoryEngine.js'), { MOVE_TYPE: {} }],
    [path.join(backend, 'modules/print-jobs/print-dispatch.js'), { normalizeJobType: j => j || 'product_label', resolvePrinterForJob: async () => ({ printerId: 3 }) }],
    [path.join(backend, 'modules/print-jobs/printer-health.js'), {}],
    [path.join(backend, 'modules/printers/print-client-auth.js'), {}],
  ])
  const load = loader(overrides)
  const command = load(path.join(backend, 'modules/print-jobs/print-jobs.command.js'))
  overrides.set(path.join(backend, 'modules/print-jobs/print-jobs.service.js'), { create: command.create })
  const controller = load(path.join(backend, 'modules/print-jobs/print-jobs.controller.js'))
  const body = { printerId: 3, warehouseId: 11, jobType: 'waybill', jobUniqueKey: 'waybill:711', title: '本人合成标签', contentType: 'zpl', content: '^XA^FDBODY-A^FS^XZ', copies: 1 }
  async function send(value = body, actor = 7, scope = [11], key = 'original-raw-key') {
    let result; let failure
    await controller.create({ body: value, headers: key ? { 'x-request-key': key } : {}, user: { userId: actor, warehouseIds: scope } }, { status() { return this }, json(value) { result = value.data } }, e => { failure = e })
    if (failure) throw failure
    return result
  }
  return { state, command, conn, send, body }
}
test('CREATE-only raw不命中同仓业务/他人namespace，不返回ackToken；领域原键仍可回放', async () => {
  const f = printFixture()
  const original = await f.command.createWithinTransaction(f.conn, { ...f.body, createdBy: 99, refType: 'waybill', refId: 711, content: '^XA^FDBUSINESS-SYNTHETIC^FS^XZ' })
  f.state.jobs.get(original.id).ack_token = 'synthetic-nonauth-ack-fixture'
  const own = await f.send()
  assert.notEqual(own.id, original.id)
  assert.equal(own.createdBy, 7); assert.equal(own.content, f.body.content); assert.match(own.jobUniqueKey, /^raw:/)
  assert.equal(Object.hasOwn(own, 'ackToken'), false)
  assert.equal((await f.command.createWithinTransaction(f.conn, { ...f.body, createdBy: 99 })).id, original.id)
})
test('raw本人原key/完整body返回原任务；修改正文、份数、目标或忽略字段均409且零新任务', async () => {
  const f = printFixture(); const own = await f.send()
  assert.equal((await f.send({ ...f.body })).id, own.id)
  for (const diff of [{ content: '^XA^FDBODY-B^FS^XZ' }, { copies: 2 }, { title: '改标题' }, { printerId: 4 }, { jobType: 'product_label' }, { extra: 'ignored-but-bound' }]) {
    await assert.rejects(f.send({ ...f.body, ...diff }), { statusCode: 409, code: 'IDEMPOTENCY_CONFLICT' })
    assert.equal(f.state.jobs.size, 1)
  }
})
test('不同actor使用同key独立，本人范围撤销原回放403；空scope和无仓资源仍拒绝', async () => {
  const f = printFixture(); const a = await f.send(); const b = await f.send(f.body, 8)
  assert.notEqual(a.id, b.id); assert.equal(b.createdBy, 8)
  await assert.rejects(f.send(f.body, 7, [22]), { statusCode: 403, code: 'WAREHOUSE_SCOPE_DENIED' })
  await assert.rejects(f.send(f.body, 7, []), { statusCode: 403 })
  await assert.rejects(f.send({ ...f.body, warehouseId: null }, 7, [11]), { statusCode: 403 })
  assert.equal(f.state.jobs.size, 2)
})
test('raw回放须核actual job身份，不能将被篡改resource或body回执当本人结果', async () => {
  const f = printFixture(); const a = await f.send(); f.state.jobs.get(a.id).created_by = 99
  await assert.rejects(f.send(), { statusCode: 409 })
  assert.equal(f.state.jobs.size, 1)
})
test('raw实际任务范围变化后原POST仍403，不依赖旧载荷头仓', async () => {
  const f = printFixture(); const a = await f.send(); f.state.jobs.get(a.id).warehouse_id = 22
  await assert.rejects(f.send(f.body, 7, [11]), { statusCode: 403, code: 'WAREHOUSE_SCOPE_DENIED' })
  assert.equal(f.state.jobs.size, 1)
})
test('raw回执TTL清理但打印历史仍在时：原body保留原任务、改body409，失败任务也不重新入队', async () => {
  const f = printFixture(); const a = await f.send(); f.state.operations.clear(); f.state.jobs.get(a.id).status = 3
  assert.equal((await f.send()).id, a.id); assert.equal(f.state.jobs.size, 1)
  f.state.operations.clear()
  await assert.rejects(f.send({ ...f.body, content: '^XA^FDCHANGED^FS^XZ' }), { statusCode: 409, code: 'IDEMPOTENCY_CONFLICT' })
  assert.equal(f.state.jobs.size, 1); assert.equal(f.state.operations.size, 0)
})
test('raw沿body旧uniqueKey保护本人重试；无key PDA正文保持每次合法新建', async () => {
  const f = printFixture(); const old = await f.send(f.body, 7, [11], null)
  assert.equal((await f.send(f.body, 7, [11], null)).id, old.id)
  const { jobUniqueKey: _key, ...pda } = f.body
  const first = await f.send(pda, 7, [11], null); const second = await f.send(pda, 7, [11], null)
  assert.notEqual(first.id, second.id); assert.match(first.jobUniqueKey, /^raw:/); assert.equal(first.content, pda.content)
})
test('raw拒绝客户端业务/请求人元数据；预算在正文指纹及数据库写前仍有效', async () => {
  const f = printFixture()
  for (const body of [{ ...f.body, refId: 9 }, { ...f.body, createdById: 99 }]) await assert.rejects(f.send(body), { statusCode: 400 })
  await assert.rejects(f.send({ ...f.body, content: 'x'.repeat(1024 * 1024 + 1) }), { code: 'PRINT_CONTENT_BUDGET_EXCEEDED' })
  assert.equal(f.state.jobs.size, 0)
})

// 只在本模块的上下文里启用缓存与合成时钟，不改变测试进程环境。
function cachedNotifications(target = 'pendingPurchase', failFirst = false) {
  const ready = Promise.withResolvers(), gate = Promise.withResolvers()
  let now = 1_700_000_000_000, reads = 0
  const scopes = []
  const pool = { async query(sql, params = []) {
    const alias = sql.match(/COUNT\(\*\) AS (\w+)/)?.[1]
    if (alias !== target) return alias ? [[{ [alias]: 0 }]] : [[]]
    const seq = ++reads
    scopes.push(Array.from(params.find(Array.isArray) || []))
    if (seq === 1) {
      ready.resolve()
      await gate.promise
      if (failFirst) throw Error('模拟计数失败')
    }
    return [[{ [alias]: seq === 1 ? 8 : 3 }]]
  } }
  const file = path.join(backend, 'modules/notifications/notifications.service.js')
  const load = loader(new Map([
    [path.join(backend, 'config/db.js'), { pool }],
    [path.join(backend, 'utils/inboundThresholds.js'), { getInboundClosureThresholds: async () => ({ printTimeoutMinutes: 10, putawayTimeoutHours: 24 }) }],
    [path.join(backend, 'engine/containerEngine.js'), { CONTAINER_STATUS: {} }],
    [path.join(backend, 'engine/approvalEngine.js'), { countPendingTasks: async (_db, { userId }) => userId }],
    [path.join(backend, 'utils/supplyDemandProjection.js'), { countLowStockWithInTransit: async () => 0 }],
  ]))
  const vm = require('node:vm')
  const clock = { now: () => now }
  const cacheModule = { exports: {} }
  const helper = path.join(backend, 'utils/cachedRead.js')
  vm.runInNewContext(fs.readFileSync(helper, 'utf8'), { module: cacheModule, Date: clock }, { filename: helper })
  const context = {
    module: { exports: {} },
    require: name => name === '../../utils/cachedRead' ? cacheModule.exports : load(require.resolve(path.resolve(path.dirname(file), name))),
    process: { env: { NODE_ENV: 'cache-fixture' }, execArgv: [] },
  }
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), context, { filename: file })
  const permitted = target === 'pendingPurchase' ? 'purchase.order.view' : 'inventory.view'
  const run = async (userId = 72, scope = [6, 7], permissions = [permitted]) => {
    const result = await context.module.exports.buildNotifications(scope, userId, { roleId: 7, permissions })
    return result.counts[target]
  }
  return { run, scopes, ready: ready.promise, release: gate.resolve, advance: ms => { now += ms }, reads: () => reads }
}

test('通知并发冷读仅复用同用户、同仓库范围与相同有效权限，不跨空仓和全部仓', async () => {
  const f = cachedNotifications()
  const initial = f.run()
  await f.ready
  const same = Array.from({ length: 5 }, () => f.run(72, [7, 6]))
  const isolated = [f.run(73), f.run(72, [6]), f.run(72, []), f.run(72, null), f.run(72, [6, 7], [])]
  await new Promise(resolve => setImmediate(resolve))
  f.release()
  assert.deepEqual(await Promise.all([initial, ...same]), Array(6).fill(8))
  assert.deepEqual(await Promise.all(isolated), [3, 3, 3, 3, 0])
  assert.equal(f.reads(), 5)
  assert.equal(await f.run(), 8)
  f.advance(30_000)
  assert.equal(await f.run(), 3)
  assert.equal(f.reads(), 6)
})

for (const [target, ttl] of [['pendingPurchase', 30_000], ['staleCount', 300_000]]) {
  const user = target === 'staleCount' ? 73 : 72
  test(target + ' 在有效期内合并并发失败、释放占位，后续可重新冷读', async () => {
    const f = cachedNotifications(target, true)
    const first = f.run()
    await f.ready
    const second = f.run(user, [7, 6])
    await new Promise(resolve => setImmediate(resolve))
    f.release()
    const results = await Promise.allSettled([first, second])
    assert.deepEqual(results.map(x => x.status), ['rejected', 'rejected'])
    assert.equal(f.reads(), 1)
    assert.equal(await f.run(), 3)
    assert.equal(f.reads(), 2)
  })
  for (const expiry of ['到期', '容量清空']) {
    test(target + ' ' + expiry + '后不等待旧请求，迟到成功或失败均不覆盖新值', async () => {
      for (const fail of [false, true]) {
        const f = cachedNotifications(target, fail)
        const first = f.run()
        await f.ready
        if (expiry === '到期') f.advance(ttl)
        else {
          const count = target === 'staleCount' ? 105 : 205
          for (let i = 1; i <= count; i++) await f.run(1000 + i, [1000 + i])
        }
        const before = f.reads()
        const renewed = f.run(user, [7, 6])
        await new Promise(resolve => setImmediate(resolve))
        const beforeRelease = f.reads()
        f.release()
        if (fail) await assert.rejects(first, /模拟计数失败/)
        else assert.equal(await first, 8)
        assert.equal(beforeRelease, before + 1)
        assert.equal(await renewed, 3)
        assert.equal(await f.run(target === 'staleCount' ? 74 : 72), 3)
        assert.equal(f.reads(), beforeRelease)
      }
    })
  }
}

test('共享读取遇到同步异常也释放占位，进行中与已完成结果共同受容量约束', async () => {
  const { cachedRead } = require('../backend/src/utils/cachedRead')
  const cache = new Map()
  const read = (key, load) => cachedRead(cache, key, 30_000, 2, load)
  let starts = 0
  const bad = () => { starts++; throw Error('模拟同步异常') }
  const rejected = await Promise.allSettled([read('a', bad), read('a', bad)])
  assert.deepEqual(rejected.map(x => x.status), ['rejected', 'rejected'])
  assert.equal(starts, 1)
  assert.equal(cache.size, 0)
  assert.equal(await read('a', () => 3), 3)
  const held = Promise.withResolvers()
  const pending = read('b', () => held.promise)
  assert.equal(cache.size, 2)
  assert.equal(await read('c', () => 5), 5)
  assert.ok(cache.size <= 2)
  assert.equal(cache.has('b'), false)
  const renewed = read('b', () => 6)
  held.resolve(4)
  assert.equal(await pending, 4)
  assert.equal(await renewed, 6)
  assert.equal(await read('b', () => 7), 6)
  assert.ok(cache.size <= 2)
})

test('通知查询参数与缓存键使用同一份仓库范围快照', async () => {
  const f = cachedNotifications()
  const scope = [6]
  const pending = f.run(72, scope)
  scope.push(7)
  await f.ready
  f.release()
  await pending
  assert.deepEqual(f.scopes, [[6]])
  assert.equal(await f.run(72, [6]), 8)
  assert.equal(await f.run(72, scope), 3)
})
