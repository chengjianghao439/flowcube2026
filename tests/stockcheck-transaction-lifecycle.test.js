'use strict'

// Real service exits with a transactional DB double. The live MySQL proof is
// recorded separately; these tests guard release ordering and replay semantics.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { loader } = require('./helpers/offlineModuleLoader')

const serviceFile = require.resolve('../backend/src/modules/stockcheck/stockcheck.service')
const local = createRequire(serviceFile)
const scanSource = () => fs.readFileSync(local.resolve('./stockcheck.scan'), 'utf8').replace(/^[ \t]*\/\/[^\r\n]*/gm, '')
const scanMethods = ['saveItemContainerScans', 'saveLocationContainerScans']
const AppError = require('../backend/src/utils/AppError')
const operator = { userId: 4, realName: '事务测试' }

// 所有相对依赖共享同一个数据库替身，包括拆分后的查询和仓库范围检查。
function offline(pool, mocks = {}, scanMutation) {
  const overrides = new Map([
    [local.resolve('../../config/db'), { pool }],
    [local.resolve('../../utils/AppError'), AppError],
    ...Object.entries(mocks).map(([name, value]) => [local.resolve(name), value]),
  ])
  const load = loader(overrides)
  if (scanMutation) {
    const filename = local.resolve('./stockcheck.scan')
    const module = { exports: {} }
    vm.runInNewContext(scanMutation, {
      module, exports: module.exports,
      require: name => name.startsWith('.') ? load(local.resolve(name)) : local(name),
    }, { filename })
    overrides.set(filename, module.exports)
  }
  return { api: load(serviceFile), load }
}

test('盘点服务不再暴露手填实盘入口，扫码模块只导出两种保存且不反向依赖服务或查询', () => {
  const { api, load } = offline({})
  const scan = load(local.resolve('./stockcheck.scan'))
  assert.equal(api.updateItems, undefined, '禁止绕过 PDA 按账面填充或覆盖实盘')
  assert.deepEqual(Object.keys(api).sort(), [
    'findAll', 'findById', 'create', 'confirmDraft', 'removeDraftItem',
    'requestApproval', 'approveDiff', 'rejectDiff', 'registerSurplusEntry', 'confirmSurplusBarcode',
    'submit', 'refreshItem', 'cancel', 'listPendingScanChecks', 'getScanItems', ...scanMethods,
  ].sort())
  assert.deepEqual(Object.keys(scan).sort(), scanMethods)
  for (const method of scanMethods) {
    assert.equal(typeof scan[method], 'function')
    assert.equal(api[method], scan[method])
  }
  assert.doesNotMatch(scanSource(), /require\(['"]\.\/stockcheck\.(?:service|query)\b/)
})

test('盘点服务保留四个只读入口，直接复用查询模块', () => {
  const { api, load } = offline({})
  const query = load(local.resolve('./stockcheck.query'))
  const methods = ['findAll', 'findById', 'getScanItems', 'listPendingScanChecks']
  assert.deepEqual(Object.keys(query).sort(), methods)
  for (const method of methods) {
    assert.equal(typeof query[method], 'function')
    assert.equal(api[method], query[method])
  }
})

test('盘点列表、总数与 PDA 待盘任务均按空范围或指定仓库过滤并绑定参数', async () => {
  for (const scope of [[], [3, 7]]) {
    const calls = []
    const pool = { async query(sql, params) {
      calls.push({ sql, params })
      return [sql.includes('COUNT(*) AS total') ? [{ total: 0 }] : []]
    } }
    const snapshot = require('./helpers/readSnapshotFixture').attachReadSnapshot(pool)
    const { api } = offline(pool)
    await api.findAll({ status: 0, page: 2, pageSize: 5, keyword: 'SC', scopeWarehouseIds: scope })
    snapshot.assertRead()
    await api.listPendingScanChecks(scope)
    assert.equal(calls.length, 3)
    const [list, count, pending] = calls
    const scopeArgs = scope.length ? [scope] : []
    const filters = ['%SC%', '%SC%', 0, ...scopeArgs]
    for (const { sql } of [list, count]) {
      assert.match(sql, scope.length ? /\bAND warehouse_id IN \(\?\)/ : /\bAND 1=0\b/)
    }
    assert.match(count.sql, /COUNT\(\*\) AS total/)
    assert.match(pending.sql, scope.length ? /\bAND ic\.warehouse_id IN \(\?\)/ : /\bAND 1=0\b/)
    assert.deepEqual(list.params, [...filters, 5, 5])
    assert.deepEqual(count.params, filters)
    assert.deepEqual(pending.params, scopeArgs)
  }
})

function scanReadPool(query, events) {
  return { async getConnection() {
    events.push('acquire')
    return {
      async query(sql, params) {
        if (/^(SET|START) TRANSACTION/.test(sql)) { events.push(sql); return [{}] }
        return query(sql, params)
      },
      async commit() { events.push('commit') },
      async rollback() { events.push('rollback') },
      release() { events.push('release') },
    }
  } }
}

const scanSnapshot = ['acquire', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY']

test('盘点详情和扫码明细只读取单头即拒绝空范围和异仓，缺失单据返回 404', async () => {
  for (const method of ['findById', 'getScanItems']) {
    for (const scope of [[], [99], [3]]) {
      let reads = 0
      const events = []
      const query = async (sql, params) => {
        assert.match(sql, /FROM inventory_checks WHERE id=\? AND deleted_at IS NULL/)
        assert.deepEqual(params, [5])
        reads++
        return [scope[0] === 3 ? [] : [{ warehouse_id: 3 }]]
      }
      const { api } = offline(scanReadPool(query, events))
      await assert.rejects(api[method](5, scope), scope[0] === 3
        ? { statusCode: 404 }
        : { statusCode: 403, code: 'WAREHOUSE_SCOPE_DENIED' })
      assert.equal(reads, 1)
      assert.deepEqual(events, [...scanSnapshot, 'rollback', 'release'])
    }
  }
})

test('扫码账面分母、逐箱回显和库位预期均排除锁定容器，盘零与异位版本保持原值', async () => {
  const calls = []
  const events = []
  const { api } = offline(scanReadPool(async (sql, params) => {
    assert.deepEqual(events, scanSnapshot)
    assert.match(sql, /^\s*SELECT\b/i)
    assert.doesNotMatch(sql, /\bFOR (?:UPDATE|SHARE)\b/i)
    calls.push({ sql, params })
    if (sql.includes('FROM inventory_checks')) return [[{ id: 5, warehouse_id: 3, status: 1 }]]
    if (sql.includes('FROM inventory_check_items ici')) return [[{
      id: 8, product_id: 7, book_qty: '2.25', actual_qty: '0.00',
      book_container_count: 1, book_loose_box_count: 1, scanned_container_count: 1,
    }]]
    if (sql.includes('FROM inventory_check_surplus_entries')) return [[]]
    if (sql.includes('FROM inventory_check_item_containers s')) return [[{
      check_item_id: 8, container_id: 9, barcode: 'B9', counted_qty: '0.00', container_book_qty: null,
      scanned_location_id: 4, expected_location_id: 3, visible_scanned_id: 4, visible_expected_id: 3, location_mismatch: 1,
    }]]
    if (sql.includes('FROM inventory_containers c')) return [[{
      container_id: 10, product_id: 7, location_id: 3, barcode: 'B10', remaining_qty: '2.25',
    }]]
    if (sql.includes('FROM warehouse_locations')) return [[{ id: 4, code: 'L4' }]]
    assert.fail(sql)
  }, events))
  const detail = await api.getScanItems(5, [3])
  assert.deepEqual(events, [...scanSnapshot, 'commit', 'release'])
  assert.deepEqual(calls.map(c => c.params), [[5], [3, 3, 3, 5], [[8]], [3, 3, 3, 3, [8]], [[7], 3], [3, [4]]])
  assert.match(calls[1].sql, /locked_by_task_id IS NOT NULL\s*\) AS has_locked/)
  const counts = [...calls[1].sql.matchAll(/FROM inventory_containers c([^)]*)\) AS book_(?:loose_box|container)_count/g)]
  assert.equal(counts.length, 2)
  assert.match(counts[1][1], /c\.container_type = 2/)
  const echo = calls[3].sql.match(/CASE WHEN (.*?)\s+THEN c\.remaining_qty END AS container_book_qty/s)
  assert.ok(echo)
  for (const filter of [counts[0][1], counts[1][1], calls[4].sql, echo[1]]) {
    assert.match(filter, /c\.warehouse_id = \?/)
    assert.match(filter, /c\.status = 1\b/)
    assert.match(filter, /c\.deleted_at IS NULL/)
    assert.match(filter, /c\.locked_by_task_id IS NULL/)
  }
  for (const filter of [counts[0][1], counts[1][1], calls[4].sql]) assert.match(filter, /c\.remaining_qty > 0\b/)
  const [item] = detail.items
  assert.deepEqual([item.bookQty, item.actualQty, item.scans[0].containerBookQty], [2.25, 0, null])
  assert.equal(detail.mismatchCount, 1)
  assert.equal(item.scans[0].formalVersion, '1c2318def21f4f76')
  assert.equal(item.formalVersion, 'ec58e94766852f9a')
  assert.deepEqual(detail.scopeLocations.map(l => [l.id, l.formalVersion]), [[3, 'bd8b42858194533e'], [4, '1c2318def21f4f76']])
})

function harness({ replay = false, status = 1, fault = null, empty = false, scanMutation } = {}) {
  const calls = [], staged = [], committed = []
  const queries = []
  const head = { id: 5, warehouse_id: 3, check_no: 'SC-TX', status }
  const item = { id: 8, product_id: 7, product_name: '事务测试商品', unit: '个', book_qty: 2, actual_qty: 2, diff_qty: 0 }
  // 第二项在本位空扫。建单时已有该箱的账面摘要，才能区别于缺少基准的历史单。
  const emptyCountBaseline = {
    digest: require('node:crypto').createHash('sha256').update('[3,10,[]][10,"TX-II",6,2.25]').digest('hex'),
    locations: [], baseline: true,
  }
  const stock = { product_id: 7, product_code: 'TX7', product_name: item.product_name, unit: '个', quantity: 2 }
  const receipt = { itemId: 8, scannedContainers: 1, actualQty: 2, bookQty: 2, diffQty: 0 }
  let active = false
  const conn = {
    async beginTransaction() { assert.equal(active, false); active = true; calls.push('begin') },
    async commit() {
      calls.push('commit')
      if (fault === 'commit') throw new Error('injected commit failure')
      committed.push(...staged); staged.length = 0; active = false
    },
    async rollback() { calls.push('rollback'); staged.length = 0; active = false },
    release() { calls.push('release'); assert.equal(active, false, 'connection returned with an active transaction') },
    async query(sql, params) {
      queries.push({ sql, params })
      // 真正执行 operationRequest，以连接上的 SQL 验证资源动作、复用回执和失败终态。
      if (sql.includes('FROM operation_requests')) {
        if (!sql.includes('FOR SHARE')) return [[]]
        return [[{ id: 17, status: 1, response_json: JSON.stringify(receipt) }]]
      }
      if (sql.startsWith('INSERT INTO operation_requests')) {
        calls.push('receipt')
        if (replay) throw Object.assign(new Error('duplicate key'), { code: 'ER_DUP_ENTRY' })
        return [{ insertId: 17 }]
      }
      if (sql.startsWith('UPDATE operation_requests')) {
        calls.push(params[0] === 2 ? 'fail' : 'complete')
        if (fault === 'receipt') throw new Error('injected receipt failure')
        staged.push(sql)
        return [{ affectedRows: 1 }]
      }
      calls.push(sql)
      if (sql === 'SAVEPOINT before_scan') return [{}]
      if (sql === 'ROLLBACK TO SAVEPOINT before_scan') { staged.length = 0; return [{}] }
      if (fault === 'query' && sql.startsWith('DELETE FROM inventory_check_item_containers')) throw new Error('injected query failure')
      if (fault === 'batch' && sql.startsWith('UPDATE inventory_check_items')) throw new Error('injected batch failure')
      if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) { staged.push(sql); return [{ insertId: 5, affectedRows: 1 }] }
      if (sql.startsWith('SET TRANSACTION')) return [{}]
      if (sql.includes('FROM inventory_checks')) return [[head]]
      if (sql.includes('FROM warehouse_locations')) return [[{ id: 6, code: 'L6', warehouse_id: 3 }]]
      if (sql.includes('SELECT DISTINCT product_id FROM inventory_containers')) return [empty ? [] : [{ product_id: 7 }, { product_id: 10 }]]
      if (sql.includes('FROM inventory_containers') && sql.includes('locked_by_task_id IS NOT NULL')) return [[]]
      if (sql.includes('FROM inventory_containers') && sql.includes('ORDER BY product_id, id')) {
        const boxes = [
          { id: 9, barcode: 'TX-I', product_id: 7, remaining_qty: 2, location_id: 6, container_type: 2 },
          { id: 10, barcode: 'TX-II', product_id: 10, remaining_qty: 2.25, location_id: 6, container_type: 1 },
        ]
        return [boxes.filter(box => params[1].includes(box.product_id))]
      }
      if (sql.includes('FROM inventory_containers c') && sql.includes('c.barcode IN')) {
        return [[{ id: 9, barcode: 'TX-I', remaining_qty: 2, initial_qty: 2, product_id: 7, warehouse_id: 3, location_id: 6, status: 1, container_type: 2 }]]
      }
      if (sql.includes('FROM inventory_check_items') && sql.includes('product_code') && sql.includes('FOR UPDATE')) {
        return [[item, { id: 11, product_id: 10, book_qty: '2.25', actual_qty: null, count_scope_json: emptyCountBaseline }]]
      }
      if (sql.includes('GROUP BY check_item_id')) {
        return [[{ check_item_id: 8, total_qty: sql.includes('SUM(counted_qty)') ? '2.00' : '0.10', scanned_ids: [9] }]]
      }
      if (sql.includes('JOIN product_items')) return [empty ? [] : [stock]]
      if (sql.includes('FROM product_items')) return [[{ id: 7, name: item.product_name, allow_decimal_qty: 0 }]]
      if (sql.includes('FROM inventory_check_item_containers')) return [[]]
      if (sql.includes('FROM inventory_check_surplus_entries')) return [sql.includes('SUM(') ? [{ total: 0 }] : []]
      if (sql.includes('FROM inventory_check_items')) return [[item]]
      if (sql.includes('FROM inventory_containers')) {
        if (sql.includes('SUM(')) return [[{ qty: 2, product_id: 7, warehouse_id: 3 }]]
        return [[{ id: 9, barcode: 'TX-I', remaining_qty: 2, initial_qty: 2, product_id: 7, warehouse_id: 3, status: 1, container_type: 2 }]]
      }
      throw new Error(`Unexpected SQL: ${sql}`)
    },
  }
  const pool = { getConnection: async () => conn }
  const { api } = offline(pool, {
    '../../utils/codeGenerator': { generateDailyCode: async () => 'SC-TX' },
    '../../engine/containerEngine': {
      CONTAINER_STATUS: { ACTIVE: 1, EMPTY: 2, VOID: 3, PENDING_PUTAWAY: 4, REJECTED: 6 },
      SOURCE_TYPE: {},
      lockStockDimension: async () => { calls.push('stock-lock') },
      isInvalidatedOldContainer: () => false,
    },
    '../../engine/inventoryEngine': { MOVE_TYPE: {} },
    '../print-jobs/print-jobs.service': { enqueueQtyChangedContainerLabels: async () => [] },
    '../../utils/logger': {},
  }, scanMutation)
  return { api, calls, queries, committed, receipt, item, active: () => active }
}

function invoke(h, method, opts = {}) {
  const scope = opts.scope ?? [3]
  if (method === 'create') return h.api.create({ warehouseId: 3, warehouseName: '事务仓', operator, scopeWarehouseIds: scope })
  if (method === 'refreshItem') return h.api.refreshItem(5, 8, scope, {
    operator, requestKey: 'refresh-key', pdaWarehouseId: 3, expectedFormalVersion: 'empty', ...opts,
  })
  if (method === 'cancel') return h.api.cancel(5, scope, { pdaWarehouseId: 3, ...opts })
  if (method === 'submit') return h.api.submit(5, operator, scope, 'same-key', opts.pdaWarehouseId ?? 3)
  const target = method === 'saveLocationContainerScans' ? 6 : 8
  const { requestKey = 'same-key', pdaWarehouseId = 3, expectedFormalVersion = 'empty' } = opts
  return h.api[method](5, target, opts.scans ?? [{ barcode: 'TX-I', countedQty: 2 }], operator, scope, requestKey, pdaWarehouseId, expectedFormalVersion)
}

test('审批同单同状态下必须复核对应实盘版本，旧审批被拒绝且不留部分写入', async () => {
  for (const action of ['rejectDiff', 'approveDiff']) {
    const h = harness({ status: 4 })
    const actor = action === 'approveDiff' ? operator : { operator, reason: '核对' }
    await assert.rejects(h.api[action](5, actor, [3], 3, { expectedReviewVersion: 'outdated', requestKey: 'rev-1' }),
      { code: 'STOCKCHECK_REVIEW_CHANGED' })
    assert.equal(h.calls.includes('commit'), false)
    assert.deepEqual(h.committed, [])
    assert.equal(h.active(), false)
  }
})

test('取消已下发的盘点与草稿取消分开保存回执，写回执失败则取消回滚', async () => {
  for (const draftOnly of [true, false]) {
    const h = harness({ status: draftOnly ? 0 : 1, fault: 'receipt' })
    const opts = { draftOnly, operator, pdaWarehouseId: draftOnly ? undefined : 3, requestKey: 'cancel-1' }
    await assert.rejects(h.api.cancel(5, [3], opts), /injected receipt failure/)
    const action = draftOnly ? 'stockcheck.cancel-draft.5' : 'stockcheck.cancel.5'
    assert.ok(h.queries.some(q => q.sql.startsWith('INSERT INTO operation_requests') && q.params.includes(action)))
    assert.deepEqual(h.committed, [])
    assert.equal(h.active(), false)
  }
})

test('电脑取消草稿在锁内验证状态，已下发的任务不能取消或作废现场盘盈', async () => {
  for (const status of [0, 1, 4, 5]) {
    const h = harness({ status })
    const operation = h.api.cancel(5, [3], { draftOnly: true })
    if (status === 0) await operation
    else await assert.rejects(operation, { code: 'STOCKCHECK_NOT_DRAFT' })
    assert.equal(h.queries.some(q => /inventory_containers|inventory_check_surplus_entries/.test(q.sql)), false)
    assert.equal(h.calls.includes('commit'), status === 0)
    assert.equal(h.active(), false)
  }
})

test('已下发的盘点取消、提审、审核与驳回都必须在本任务仓的 PDA 上进行', async () => {
  for (const [pdaWarehouseId, code] of [[null, 'PDA_DEVICE_WAREHOUSE_REQUIRED'], [4, 'PDA_WAREHOUSE_MISMATCH']]) {
    for (const method of ['cancel', 'requestApproval', 'approveDiff', 'rejectDiff']) {
      const h = harness({ status: method === 'cancel' || method === 'requestApproval' ? 1 : 4 })
      const operation = method === 'cancel' ? invoke(h, method, { pdaWarehouseId })
        : h.api[method](5, operator, [3], pdaWarehouseId)
      await assert.rejects(operation, { code })
      assert.deepEqual(h.committed, [])
      assert.equal(h.active(), false)
    }
  }
  const draft = harness({ status: 0 })
  await assert.rejects(invoke(draft, 'cancel'), { code: 'STOCKCHECK_NOT_ISSUED' })
  assert.deepEqual(draft.committed, [])
})

for (const method of ['create', 'refreshItem', 'cancel', 'submit', ...scanMethods]) {
  const defaultStatus = method === 'submit' ? 5 : 1
  test(`${method}: success commits once before release`, async () => {
    const h = harness({ status: defaultStatus })
    await invoke(h, method)
    assert.equal(h.calls.filter(x => x === 'commit').length, 1)
    assert.equal(h.calls.includes('rollback'), false)
    assert.deepEqual(h.calls.slice(-2), ['commit', 'release'])
    assert.equal(h.active(), false)
  })
  test(`${method}: a commit error rolls back before release`, async () => {
    const h = harness({ fault: 'commit', status: defaultStatus })
    await assert.rejects(invoke(h, method), /injected commit failure/)
    assert.deepEqual(h.calls.slice(-3), ['commit', 'rollback', 'release'])
    assert.deepEqual(h.committed, [])
  })
  test(`${method}: current warehouse denial has no commit or leaked transaction`, async () => {
    const h = harness({ status: defaultStatus })
    await assert.rejects(invoke(h, method, { scope: [99] }), e => e instanceof AppError && e.statusCode === 403)
    assert.equal(h.calls.includes('commit'), false)
    assert.equal(h.calls.includes('receipt'), false)
    assert.equal(h.active(), false)
    assert.deepEqual(h.committed, [])
    if (method !== 'create') assert.deepEqual(h.calls.slice(-2), ['rollback', 'release'])
  })
}

for (const method of ['submit', ...scanMethods]) {
  const defaultStatus = method === 'submit' ? 5 : 1
  test(`${method}: a successful original receipt ends its transaction before release`, async () => {
    const h = harness({ replay: true, status: 2 })
    assert.deepEqual(await invoke(h, method), h.receipt)
    assert.deepEqual(h.calls.slice(-3), ['receipt', 'rollback', 'release'])
    assert.equal(h.calls.includes('complete'), false)
    assert.deepEqual(h.committed, [])
  })
  test(`${method}: revoked current scope rejects even a terminal original receipt`, async () => {
    const h = harness({ replay: true, status: 2 })
    await assert.rejects(invoke(h, method, { scope: [] }), e => e.statusCode === 403)
    assert.equal(h.calls.includes('receipt'), false)
    assert.deepEqual(h.calls.slice(-2), ['rollback', 'release'])
  })
  test(`${method}: receipt write error rolls back all staged writes`, async () => {
    const h = harness({ fault: 'receipt', status: defaultStatus })
    await assert.rejects(invoke(h, method), /injected receipt failure/)
    assert.equal(h.calls.includes('commit'), false)
    assert.deepEqual(h.calls.slice(-2), ['rollback', 'release'])
    assert.deepEqual(h.committed, [])
  })
}

test('按商品扫码拒绝无效现场库位编号，不能静默改成无库位', async () => {
  for (const scannedLocationId of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const h = harness()
    await assert.rejects(invoke(h, 'saveItemContainerScans', {
      scans: [{ barcode: 'TX-I', countedQty: 2, scannedLocationId }],
    }), { statusCode: 400, code: 'STOCKCHECK_LOCATION_INVALID' })
    assert.deepEqual(h.calls.slice(-2), ['rollback', 'release'])
    assert.deepEqual(h.committed, [])
  }
})

for (const method of scanMethods) {
  const action = method === 'saveLocationContainerScans' ? 'stockcheck.loc-scan.5' : 'stockcheck.scan.5'
  test(method + ' 旧版确认字段也不能超量写入原条码，应引导登记盘盈建标', async () => {
    for (const scan of [{}, { confirmOverCount: true }]) {
      const h = harness()
      await assert.rejects(invoke(h, method, {
        scans: [{ barcode: 'TX-I', countedQty: 2.01, ...scan }],
      }), { statusCode: 409, code: 'SCAN_OVER_COUNT', message: /登记盘盈建标/ })
      assert.deepEqual(h.calls.slice(-2), ['rollback', 'release'])
      assert.deepEqual(h.committed, [])
    }
  })

  test(method + ' 在回放前校验作业仓，原回执不重验正文与版本', async () => {
    const h = harness({ replay: true, status: 3 })
    assert.deepEqual(await invoke(h, method, { scans: [{ barcode: 'BAD', countedQty: -1 }], expectedFormalVersion: null }), h.receipt)
    for (const [pdaWarehouseId, code] of [[null, 'PDA_WAREHOUSE_REQUIRED'], [99, 'PDA_WAREHOUSE_MISMATCH']]) {
      const denied = harness({ replay: true })
      await assert.rejects(invoke(denied, method, { pdaWarehouseId }), { code })
      assert.equal(denied.queries.some(q => q.sql.includes('operation_requests')), false)
      assert.deepEqual(denied.calls.slice(-2), ['rollback', 'release'])
    }
  })

  test(method + ' 单头、回执、明细、容器与正式行按顺序加锁，成功回执绑定原盘点单', async () => {
    const h = harness()
    const result = await invoke(h, method)
    const locks = h.queries.filter(q => /FOR (?:UPDATE|SHARE)|INSERT INTO operation_requests/.test(q.sql))
    const expected = [
      /FROM inventory_checks\b.*FOR UPDATE/, /INSERT INTO operation_requests/,
      ...(method === 'saveLocationContainerScans' ? [/FROM warehouse_locations\b.*FOR SHARE/] : []),
      /FROM inventory_check_items\b.*FOR UPDATE/, /FROM inventory_containers\b.*FOR SHARE/s,
      /FROM product_items\b.*FOR SHARE/,
      ...(method === 'saveLocationContainerScans' ? [/FROM inventory_containers\b.*locked_by_task_id IS NOT NULL.*FOR SHARE/s] : []),
      /FROM inventory_check_item_containers\b.*FOR UPDATE/s,
      /FROM inventory_containers\b.*ORDER BY product_id, id FOR SHARE/s,
    ]
    assert.equal(locks.length, expected.length)
    expected.forEach((pattern, i) => assert.match(locks[i].sql, pattern))
    assert.deepEqual(locks[1].params, ['same-key', action, operator.userId, 0])
    const success = h.queries.find(q => q.sql.startsWith('UPDATE operation_requests'))
    assert.equal(success.params[0], 1)
    assert.deepEqual(JSON.parse(success.params[1]), result)
    assert.deepEqual(success.params.slice(3), ['stockcheck', 5, 17])
    assert.deepEqual(h.calls.slice(-3), ['complete', 'commit', 'release'])
  })

  test(method + ' 拒绝缺失或过期版本，仅保存本单本人的失败回执', async () => {
    for (const [expectedFormalVersion, code] of [[null, 'FORMAL_VERSION_REQUIRED'], ['   ', 'FORMAL_VERSION_REQUIRED'], ['stale', 'FORMAL_SCANS_CHANGED']]) {
      const h = harness()
      await assert.rejects(invoke(h, method, { expectedFormalVersion }), { statusCode: 409, code })
      assert.equal(h.calls[h.calls.indexOf('receipt') + 1], 'SAVEPOINT before_scan')
      assert.deepEqual(h.calls.slice(-4), ['ROLLBACK TO SAVEPOINT before_scan', 'fail', 'commit', 'release'])
      assert.equal(h.queries.some(q => /^(?:INSERT INTO|DELETE FROM|UPDATE) inventory_/i.test(q.sql.trim())), false)
      assert.equal(h.committed.length, 1)
      const failed = h.queries.find(q => q.sql === h.committed[0])
      assert.match(failed.sql, /UPDATE operation_requests/)
      assert.equal(failed.params[0], 2)
      assert.deepEqual(failed.params.slice(2), ['same-key', action, operator.userId, 1])
    }
  })

  test(method + ' 没有请求键或失败回执写入失败时整笔回滚', async () => {
    const noKey = harness()
    await assert.rejects(invoke(noKey, method, { requestKey: null, expectedFormalVersion: 'stale' }), { code: 'FORMAL_SCANS_CHANGED' })
    assert.equal(noKey.queries.some(q => /SAVEPOINT|operation_requests/.test(q.sql)), false)
    assert.deepEqual(noKey.calls.slice(-2), ['rollback', 'release'])
    const fault = harness({ fault: 'receipt' })
    await assert.rejects(invoke(fault, method, { expectedFormalVersion: 'stale' }), /injected receipt failure/)
    assert.deepEqual(fault.calls.slice(-4), ['ROLLBACK TO SAVEPOINT before_scan', 'fail', 'rollback', 'release'])
    assert.deepEqual(fault.committed, [])
  })
}

test('库位重算一次更新受影响明细，保留盘盈、小数差异与空扫零盘', async () => {
  const h = harness()
  const result = await invoke(h, 'saveLocationContainerScans')
  assert.deepEqual([result.savedCount, result.affectedItems], [1, 2])
  const updates = h.queries.filter(q => /^\s*UPDATE inventory_check_items\b/.test(q.sql))
  assert.equal(updates.length, 1)
  const [{ sql, params }] = updates
  assert.match(sql, /JOIN JSON_TABLE\(\?,/)
  assert.match(sql, /WHERE \w+\.check_id = \?/)
  assert.equal(params[1], 5)
  const totals = JSON.parse(params[0])
  for (const { evidence } of totals) {
    assert.match(evidence.digest, /^[a-f0-9]{64}$/)
    assert.deepEqual(evidence.locations, [6])
  }
  assert.deepEqual(totals.map(({ itemId, actualQty, diffQty }) => ({ itemId, actualQty, diffQty })), [
    { itemId: 8, actualQty: 2.1, diffQty: 0.1 },
    { itemId: 11, actualQty: 0, diffQty: -2.25 },
  ])
  const expected = h.queries.find(q => q.sql.includes('SELECT DISTINCT product_id FROM inventory_containers'))
  assert.match(expected.sql, /locked_by_task_id IS NULL/)
  assert.deepEqual(expected.params, [3, 6])
})

test('无预期、历史或实扫箱时跳过批量 SQL，批量更新失败时回滚已保存的箱行', async () => {
  const empty = harness({ empty: true })
  const result = await invoke(empty, 'saveLocationContainerScans', { scans: [] })
  assert.deepEqual([result.savedCount, result.affectedItems], [0, 0])
  assert.equal(empty.queries.some(q => /GROUP BY check_item_id|UPDATE inventory_check_items|INSERT INTO inventory_check_item_containers/.test(q.sql)), false)
  const h = harness({ fault: 'batch' })
  await assert.rejects(invoke(h, 'saveLocationContainerScans'), /injected batch failure/)
  assert.equal(h.calls.some(c => c.includes('INSERT INTO inventory_check_item_containers')), true)
  assert.deepEqual(h.calls.slice(-2), ['rollback', 'release'])
  assert.deepEqual(h.committed, [])
})

test('散件盒盘点缺少实盘数量时后端显式拒绝（LOOSE_BOX_COUNT_REQUIRED）', async () => {
  const h = harness()
  await assert.rejects(
    invoke(h, 'saveItemContainerScans', { scans: [{ barcode: 'TX-I' }] }),
    e => e instanceof AppError && e.statusCode === 400 && e.code === 'LOOSE_BOX_COUNT_REQUIRED',
  )
  assert.equal(h.calls.includes('commit'), false)
  assert.deepEqual(h.calls.slice(-2), ['rollback', 'release'])
})

test('PDA 刷新账面必须核对作业仓、请求键与正式版本，不能清掉其他设备的盘点结果', async () => {
  for (const [opts, code] of [
    [{ pdaWarehouseId: null }, 'PDA_DEVICE_WAREHOUSE_REQUIRED'],
    [{ pdaWarehouseId: 4 }, 'PDA_WAREHOUSE_MISMATCH'],
    [{ requestKey: null }, 'REQUEST_KEY_INVALID'],
    [{ expectedFormalVersion: null }, 'FORMAL_VERSION_REQUIRED'],
    [{ expectedFormalVersion: 'older' }, 'FORMAL_SCANS_CHANGED'],
  ]) {
    const h = harness()
    await assert.rejects(invoke(h, 'refreshItem', opts), { code })
    assert.deepEqual(h.committed, [])
    assert.equal(h.queries.some(q => /DELETE FROM inventory_check_item_containers/.test(q.sql)), false)
    assert.equal(h.active(), false)
  }
  const stale = harness()
  stale.item.actual_qty = 0
  await assert.rejects(invoke(stale, 'refreshItem'), { code: 'FORMAL_SCANS_CHANGED' })
  assert.deepEqual(stale.committed, [])
})

test('重盘回执同事务写入，重试前重新校验仓库和明细', async () => {
  const h = harness()
  await invoke(h, 'refreshItem')
  assert.ok(h.calls.includes('complete'))
  assert.ok(h.queries.some(q => q.sql.startsWith('INSERT INTO operation_requests') && q.params.includes('stockcheck.refresh.5')))
  const failed = harness({ fault: 'receipt' })
  await assert.rejects(invoke(failed, 'refreshItem'), /injected receipt failure/)
  assert.deepEqual(failed.committed, [])
  const original = harness({ replay: true })
  Object.assign(original.receipt, { checkId: 5, previousVersion: 'empty' })
  assert.deepEqual(await invoke(original, 'refreshItem'), original.receipt)
  assert.deepEqual(original.committed, [])
  const denied = harness({ replay: true })
  await assert.rejects(invoke(denied, 'refreshItem', { pdaWarehouseId: 4 }), { code: 'PDA_WAREHOUSE_MISMATCH' })
  assert.equal(denied.calls.includes('receipt'), false)
  const wrong = harness({ replay: true })
  Object.assign(wrong.receipt, { checkId: 5, itemId: 66, previousVersion: 'empty' })
  await assert.rejects(invoke(wrong, 'refreshItem'), { code: 'REQUEST_KEY_CONFLICT' })
})

test('scan SQL failure ends the transaction and leaves no staged changes', async () => {
  const h = harness({ fault: 'query' })
  await assert.rejects(invoke(h, 'saveItemContainerScans'), /injected query failure/)
  assert.deepEqual(h.calls.slice(-2), ['rollback', 'release'])
  assert.deepEqual(h.committed, [])
})

test('invalid count and empty create are rolled back without changing facts', async () => {
  const h = harness({ status: 5 })
  h.item.actual_qty = -1
  await assert.rejects(invoke(h, 'submit'), e => e.statusCode === 400 && e.message.includes('实盘数量'))
  assert.deepEqual(h.calls.slice(-2), ['rollback', 'release'])
  assert.deepEqual(h.committed, [])
  const empty = harness({ empty: true })
  await assert.rejects(invoke(empty, 'create'), /无需创建盘点单/)
  assert.deepEqual(empty.calls.slice(-2), ['rollback', 'release'])
  assert.deepEqual(empty.committed, [])
})

test('删除两种扫码的回放回滚，真实服务均因连接仍处于事务中而失败', async () => {
  const source = scanSource()
  const mutant = source.replace(/if \(requestState\.replay\) \{\s*await conn\.rollback\(\)\s*return requestState\.responseData\s*\}/g, 'if (requestState.replay) return requestState.responseData')
  assert.notEqual(mutant, source, 'mutation must remove a real replay cleanup')
  for (const method of scanMethods) {
    const h = harness({ replay: true, scanMutation: mutant })
    await assert.rejects(invoke(h, method), /connection returned with an active transaction/)
  }
})

test('盘点列表与详情中途读失败都回滚同一只读事务，不返回半份数据', async () => {
  for (const method of ['findAll', 'findById']) {
    const events = []
    let count = 0
    const { api } = offline(scanReadPool(async sql => {
      assert.deepEqual(events, scanSnapshot)
      assert.match(sql, /^\s*SELECT\b/i)
      assert.doesNotMatch(sql, /FOR (UPDATE|SHARE)/i)
      if (++count === 1) return [[{ id: 5, warehouse_id: 3 }]]
      throw new Error('盘点后续读取失败')
    }, events))
    await assert.rejects(method === 'findAll' ? api.findAll({ scopeWarehouseIds: [3] }) : api.findById(5, [3]), /盘点后续读取失败/)
    assert.equal(count, 2)
    assert.deepEqual(events, [...scanSnapshot, 'rollback', 'release'])
  }
})

test('多箱流水按百分之一单位衔接，先核期末再按每批最多 500 条写入', async () => {
  const { load } = offline({})
  const { MOVE_TYPE, writeStockMovementLogs } = load(local.resolve('../../engine/inventoryEngine'))
  const calls = []
  const conn = { async query(sql, params) {
    assert.match(sql, /INSERT INTO inventory_logs/)
    calls.push({ sql, params })
    return [{ affectedRows: params[0].length }]
  } }
  const head = { productId: 7, warehouseId: 3, moveType: 3, refType: 'stockcheck', refId: 55, refNo: 'SC55',
    sourceType: 3, sourceRefId: 55, operatorId: 4, operatorName: '合成', beforeQty: 0.3, afterQty: 0.3 }
  const changes = [
    { containerId: 41, type: 2, quantity: 0.1 }, { containerId: 42, type: 2, quantity: 0.2 },
    { containerId: 43, type: 1, quantity: 0.3 },
  ]
  const receipt = { ...head, moveType: MOVE_TYPE.RECEIPT_VOID, refType: 'inbound_task', afterQty: 0 }
  const reverse = [{ containerId: 99, type: 3, quantity: 0.3 }]
  for (const invalid of [{ ...receipt, refType: 'stockcheck' }, { ...receipt, moveType: 3 }]) {
    await assert.rejects(writeStockMovementLogs(conn, invalid, reverse), { code: 'INVENTORY_MOVEMENT_MISMATCH' })
  }
  await assert.rejects(writeStockMovementLogs(conn, receipt, [{ ...reverse[0], type: 2 }]),
    { code: 'INVENTORY_MOVEMENT_MISMATCH' })
  assert.equal(calls.length, 0)
  await writeStockMovementLogs(conn, receipt, reverse)
  assert.deepEqual(Array.from(calls[0].params[0], row => [row[1], row[12], row[6], row[5], row[7]]),
    [[3, 99, 0.3, 0.3, 0]])
  calls.length = 0
  await writeStockMovementLogs(conn, head, [])
  for (const invalid of [
    changes.slice(0, 1), [{ type: 1, quantity: 0 }], [{ type: 2, quantity: -1 }], [{ type: 3, quantity: 1 }],
    [{ type: 2, quantity: 1 }, { type: 1, quantity: 1 }],
    [{ type: 2, quantity: 0.001 }, { type: 1, quantity: 0.001 }],
  ]) await assert.rejects(writeStockMovementLogs(conn, head, invalid))
  const boxes = Array.from({ length: 1001 }, (_, i) => ({ type: 2, quantity: 0.01, containerId: i + 1 }))
  await assert.rejects(writeStockMovementLogs(conn, { ...head, beforeQty: 10.01, afterQty: 0.01 }, boxes),
    { code: 'INVENTORY_MOVEMENT_MISMATCH' })
  await assert.rejects(writeStockMovementLogs({ query: async () => [{ affectedRows: 2 }] }, head, changes),
    { code: 'INVENTORY_MOVEMENT_MISMATCH' })
  await assert.rejects(writeStockMovementLogs(conn, { ...head, afterQty: 0.2 }, []),
    { code: 'INVENTORY_MOVEMENT_MISMATCH' })
  assert.equal(calls.length, 0)
  await writeStockMovementLogs(conn, head, changes)
  assert.equal(calls.length, 1)
  assert.match(calls[0].sql, /VALUES \?/)
  assert.deepEqual(Array.from(calls[0].params[0], row => [row[1], row[12], row[6], row[5], row[7]]),
    [[2, 41, 0.3, 0.1, 0.2], [2, 42, 0.2, 0.2, 0], [1, 43, 0, 0.3, 0.3]])
  calls.length = 0
  await writeStockMovementLogs(conn, { ...head, beforeQty: 10.01, afterQty: 0 }, boxes)
  assert.deepEqual(calls.map(c => c.params[0].length), [500, 500, 1])
  const rows = calls.flatMap(c => c.params[0])
  assert.deepEqual(rows.map(row => row[12]), boxes.map(b => b.containerId))
  assert.equal(rows[0][6], 10.01)
  for (let i = 1; i < rows.length; i++) assert.equal(rows[i][6], rows[i - 1][7])
  assert.equal(rows.at(-1)[7], 0)
  assert.ok(rows.every(row => row.length === 18 && row[2] === 7 && row[3] === 3 && row[10] === 55 && row[16] === 4))
})

test('送审只借一次连接，在状态更新后、提交前组装回传明细，失败整体回滚', async () => {
  for (const fail of [true, false]) {
    const events = []
    const head = { id:5, warehouse_id:3, check_no:'SC-APPROVE', status:1 }
    const conn = {
      async beginTransaction() { events.push('begin') },
      async commit() { events.push('commit') },
      async rollback() { events.push('rollback') },
      release() { events.push('release') },
      async query(sql, params) {
        assert.deepEqual(params, sql.includes('WHERE ici.check_id = ? AND s.location_mismatch = 1') ? [3,3,5] : [5])
        if (sql.includes('FROM inventory_checks')) {
          events.push('head')
          return [[head]]
        }
        if (sql.includes('FROM inventory_check_items ici')) {
          events.push('detail')
          if (fail) throw new Error('read approval detail')
          return [[{id:8, product_id:7, book_qty:1, actual_qty:1, diff_qty:0, scanned_container_count:1}]]
        }
        if (sql.includes('FROM inventory_check_item_containers s')) {
          events.push('mismatches')
          return [[]]
        }
        throw new Error('unexpected query: '+sql)
      },
    }
    const { api } = offline({ getConnection: async () => {
      assert.deepEqual(events, [], '送审不得在提交后再取第二个连接')
      events.push('acquire')
      return conn
    } }, {
      '../../utils/statusTransition': {
        lockStatusRow: async c => { assert.equal(c, conn); events.push('lock'); return head },
        compareAndSetStatus: async (c, spec) => {
          assert.equal(c, conn)
          assert.equal(spec.toStatus, 4)
          head.status = 4
          events.push('update')
        },
      },
      './stockcheck.scope': {
        verifyCount: async c => { assert.equal(c, conn); events.push('count') },
        locationScope: () => [],
      },
    })
    const sent = api.requestApproval(5, operator, [3], 3)
    if (fail) await assert.rejects(sent, /read approval detail/)
    else {
      const response = await sent
      assert.equal(response.status, 4)
      assert.equal(response.items[0].actualQty, 1)
    }
    assert.deepEqual(events, ['acquire','begin','lock','count','update','head','detail',
      ...(fail ? ['rollback'] : ['mismatches','commit']), 'release'])
  }
})
