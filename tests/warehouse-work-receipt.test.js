'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const work = require('../backend/src/modules/warehouse-tasks/warehouse-work-receipt')
const shortage = require('../backend/src/modules/warehouse-tasks/warehouse-shortage-receipt')
const transfer = require('../backend/src/modules/transfer/transfer.work-receipt')
const scans = require('../backend/src/modules/warehouse-tasks/warehouse-scan-intent')
const { splitIntent } = require('../backend/src/modules/inventory/inventory.loose-intent')

test('旧拆分初打失败且专属记录缺失时，不把标签选项误判为关闭', async () => {
  const data = {
    sourceContainerId: 41, sourceBarcode: 'B41', productId: 33, warehouseId: 2,
    newContainerId: 48, newBarcode: 'B48', printJobId: null, printJobIds: [], noPrinterCount: 1, renderFailedCount: 0,
    pendingConfirmContainers: [{ containerId: 48, barcode: 'B48', qty: 2, containerKind: 'plastic_box', isRemainder: false }],
  }
  const created = {
    id: 48, barcode: 'B48', parent_id: 41, product_id: 33, source_type: 'container_split',
    source_ref_type: 'container_split', source_ref_id: 41, remark: '自 B41 拆分',
  }
  const run = async (printLabel, rows, jobs, copy = data) => {
    const intent = splitIntent({ source: { barcode: 'B41', remaining_qty: 0, container_type: 2 }, qty: 2, printLabel })
    const conn = { async query(sql, params) {
      assert.match(sql, /FOR SHARE NOWAIT$/)
      if (sql.includes('FROM inventory_containers')) {
        assert.deepEqual(params, [[48]])
        if (rows === 'busy') throw Object.assign(new Error('busy'), { code: 'ER_LOCK_NOWAIT' })
        return [rows]
      }
      assert.match(sql, /FROM print_jobs.*job_unique_key=.*request_purpose='initial'/)
      assert.deepEqual(params, ['split_cnt_48', 48, 'B48', 2])
      return [jobs]
    } }
    return intent.matchesLegacy(conn, { responseData: copy })
  }
  for (const flag of [true, false]) {
    assert.equal(await run(flag, [created], []), false)
    assert.equal(await run(flag, [created], [{ id: 3 }]), flag)
    assert.equal(await run(flag, [created], [], { ...data, noPrinterCount: 0 }), !flag)
  }
  for (const change of [{ parent_id: 2 }, { barcode: 'B99' }, { source_ref_id: 42 }, { product_id: 4 }, { remark: '手写' }]) {
    assert.equal(await run(true, [{ ...created, ...change }], [{ id: 3 }]), false)
  }
  await assert.rejects(run(true, 'busy'), { statusCode: 409, code: 'REQUEST_IN_PROGRESS' })
})

test('散件拆分只比较首笔实际产生的盒、余量箱和标签，后续余额不参与重试', () => {
  const make = (opts, type = 1, remaining = 8) => splitIntent({
    source: { container_type: type, remaining_qty: remaining, barcode: 'I41' },
    qty: 3, printLabel: false, ...opts,
  })
  const receipt = { sourceBarcode: 'I41', remainderContainerId: 46 }
  const first = make({}).body
  assert.deepEqual(first, make({}, 1, 0).replayBody(receipt))
  assert.notDeepEqual(first, make({ printLabel: true }, 1, 0).replayBody(receipt))
  assert.notDeepEqual(first, make({ remark: '自 I41 拆分' }, 1, 0).replayBody(receipt))
  assert.deepEqual(make({}, 1, 3).body, make({ remark: '自 I41 拆分' }, 1, 0).replayBody({ sourceBarcode: 'I41' }))
  const dest = { targetContainerId: 81 }
  assert.deepEqual(make(dest).body, make({ ...dest, printLabel: true, remark: '自 I41 拆分余量' }).replayBody(receipt))
  assert.notDeepEqual(make(dest).body, make({ ...dest, remark: ' ' }).replayBody(receipt))
  assert.deepEqual(make(dest, 2).body, make({ ...dest, printLabel: true, remark: ' ' }, 2, 0).replayBody({ sourceBarcode: 'B41' }))
})

test('合箱显式位置按来源集合核对，默认位置保留首箱，隐含备注按实际顺序生成', () => {
  const { mergeCasesIntent } = require('../backend/src/modules/inventory/inventory.case-intent')
  const locked = [41, 42, 43].map(id => ({ id, barcode: 'I' + id }))
  const make = (ids, locationId, remark) => mergeCasesIntent(ids, locked, locationId, remark).body
  const original = [42, 41, 43], other = [41, 42, 43]
  assert.deepEqual(make(original, 5, '相同'), make(other, 5, '相同'))
  assert.notDeepEqual(make(original, 5), make(other, 5))
  assert.deepEqual(make(original, 5), make(other, 5, '由 I42、I41、I43 合并'))
  assert.notDeepEqual(make(original, 5, '相同'), make(original, 6, '相同'))
  assert.notDeepEqual(make(original, null, '相同'), make(other, null, '相同'))
  assert.deepEqual(make(original, null, '相同'), make([42, 43, 41], null, '相同'))
})

test('同一两位数量的计算噪声不改变原意图，真实超精度不得冒用原键', () => {
  for (const make of [
    qty => scans.receiveIntent(3, [{ qty }]),
    qty => scans.pickIntent({ productId: 3, qty }, 1),
    qty => scans.addItemIntent({ productCode: 'SKU', qty }),
    qty => scans.removeItemIntent({ itemId: 6, qty }),
  ]) {
    assert.deepEqual(make(0.1 + 0.2).body, make(0.3).body)
    assert.notDeepEqual(make(0.301).body, make(0.3).body)
    assert.notDeepEqual(make(0.0001).body, make(0).body)
  }
})

test('原商品分箱须与旧回执顺序、商品和容器逐一对应，不能根据总量推断', async () => {
  const intent = scans.receiveIntent(5, [{ qty: 3 }, { qty: 4 }])
  const boxes = [{ containerId: 11, containerCode: 'A', qty: 3 }, { containerId: 12, containerCode: 'B', qty: 4 }]
  const check = (containers, rows) => intent.matchesLegacy({ async query(sql, params) {
    assert.match(sql, /inbound_task_id=\? AND product_id=\?/)
    assert.deepEqual(params, [[11, 12], 41, 5])
    return [rows]
  } }, { responseData: { containers }, resource_id: 41 })
  const rows = [{ id: 12, barcode: 'B' }, { id: 11, barcode: 'A' }]
  assert.equal(await check(boxes, rows), true)
  assert.equal(await check(boxes, rows.slice(1)), false)
  assert.equal(await check([...boxes].reverse(), rows), false)
  assert.equal(await check([boxes[0], { ...boxes[1], containerId: 11 }], rows), false)
})

test('上架旧事件不唯一、缺字段、库位或偏离信息不同均不能证明原动作', async () => {
  const body = { containerId: 2, locationId: 3, deviatedFromSuggestion: true, suggestedLocationCode: 'A1' }
  const intent = scans.putawayIntent(body)
  const row = { resource_id: 4, user_id: 5, responseData: { barcode: 'AA', locationCode: 'B1' } }
  const event = { ...row.responseData, ...body }
  const run = (...events) => intent.matchesLegacy({ async query(sql, params) {
    assert.match(sql, /putaway_recorded/)
    assert.deepEqual(params, [4, 5, 'AA'])
    return [events.map(payload_json => ({ payload_json }))]
  } }, row)
  assert.equal(await run(event), true)
  assert.equal(await run(JSON.stringify(event)), true)
  for (const input of [[], [event, event], [null], ['{'], [{ ...event, locationId: 4 }], [{ ...event, suggestedLocationCode: 'C' }]]) {
    assert.equal(await run(...input), false)
  }
})

test('旧取货标签回执须同时核来源盒与新标签，归还改量或缺扫码行不能重放', async () => {
  const body = { itemId: 6, containerId: 8, barcode: 'B1', productId: 3, qty: 2, scanMode: '散件' }
  const picked = { source_container_id: 8, source_barcode: 'B1', container_id: 9, barcode: 'P1', qty: 2 }
  const row = { resource_id: 41, user_id: 7, responseData: { id: 12, picked } }
  const scan = { container_id: 9, source_container_id: 8, barcode: 'P1', qty: '2.00', scan_mode: '散件', location_code: null }
  const run = (changes, value = scan) => scans.pickIntent({ ...body, ...changes }, 1).matchesLegacy({ async query(sql, params) {
    assert.match(sql, /NOT EXISTS[\s\S]+sale_order_adjustment_container_returns/)
    assert.deepEqual(params, [12, 41, 7, 1, 6, 3])
    return [[value]]
  } }, row)
  assert.equal(await run({}), true)
  assert.equal(await run({ barcode: 'P1' }), false)
  assert.equal(await run({ containerId: 9 }), false)
  assert.equal(await run({ qty: 1 }, { ...scan, qty: 1 }), false)
  assert.equal(await run({}, null), false)
})

test('装箱只核本次增加量，移出后的剩余量不能证明原移出量', () => {
  const row = { responseData: { productCode: 'A', addedQty: 2, qty: 5 } }
  const check = fields => scans.addItemIntent(fields).matchesLegacy(null, row)
  assert.equal(check({ productCode: 'A', qty: 2 }), true)
  assert.equal(check({ productCode: 'A', qty: 5 }), false)
  assert.equal(check({ labelBarcode: 'A', qty: 2 }), false)
  assert.notDeepEqual(scans.removeItemIntent({ itemId: 1 }).body, scans.removeItemIntent({ itemId: 1, qty: 5 }).body)
})

// 资源编号 41，原作业仓 2。扫描记录、包裹和报缺记录的编号都可以和任务不同。
const actions = [
  [work, 'stock_init.verify', 'stock_init_item', 'stock_init_items', { itemId: 41, batchId: 12 }],
  [work, 'stock_init.complete', 'stock_init_batch', 'stock_init_batches', { id: 41 }],
  [work, 'inbound.receive', 'inbound_task', 'inbound_tasks', { containerId: 18, warehouseId: 2 }],
  [work, 'inbound.putaway', 'inbound_task', 'inbound_tasks', { locationCode: 'A1' }],
  ...['receive', 'check', 'putaway'].map(name => [work, 'return.' + name, 'return_task', 'return_tasks', { taskId: 41 }]),
  ...['pick', 'check', 'cancel-return', 'cancel-return-box'].map(name =>
    [work, 'scan-log.' + name, 'warehouse_task', 'warehouse_tasks', { id: 91 }]),
  ...['check-done', 'pack-done', 'ready-to-ship', 'ship', 'assignSortingBin'].map(name =>
    [work, 'warehouse.' + name, 'warehouse_task', 'warehouse_tasks', { taskId: 41 }]),
  [work, 'warehouse.sort', 'warehouse_task', 'warehouse_tasks', { allSorted: false }],
  [work, 'warehouse.autoAssignSortingBins', 'warehouse', 'inventory_warehouses', { assignedCount: 0 }],
  [work, 'stock_outbound.create', 'stock_outbound_order', 'stock_outbound_orders', { id: 41, warehouseId: 2 }, true],
  [work, 'stock_outbound.execute', 'stock_outbound_order', 'stock_outbound_orders', { id: 41 }],
  [shortage, 'warehouse.shortage-report', 'warehouse_task', 'warehouse_tasks', { id: 91, taskId: 41, warehouseId: 2 }],
  [shortage, 'warehouse.shortage-dismiss', 'warehouse_task_shortage', 'warehouse_task_shortages', { id: 41, taskId: 91, warehouseId: 2 }],
  [shortage, 'shortage.to-stockcheck-draft', 'stockcheck', 'inventory_checks', { stockcheckId: 41, warehouseId: 2 }, true],
  ...['scanOut', 'scanIn', 'discrepancy.report', 'discrepancy.execute'].map(name =>
    [transfer, 'transfer.' + name, 'transfer_order', 'transfer_orders', { transferId: 41 }]),
]
const fingerprint = '3421cdef3421cdef'
const domains = [work, shortage, transfer]
const denied = { statusCode: 403, code: 'WAREHOUSE_SCOPE_DENIED' }
const wrongDevice = { statusCode: 403, code: 'PDA_WAREHOUSE_MISMATCH' }
const inconsistent = { statusCode: 409 }
const noRead = { async query() { assert.fail('不应查询原业务资源') } }

for (const [guard, action, resourceType, table, data, create] of actions) {
  const warehouseId = resourceType === 'warehouse' ? 41 : 2
  const full = action + '.' + (create ? fingerprint : '41')
  const success = { status: 'success', resourceType, resourceId: 41, data }
  const row = guard === transfer
    ? action === 'transfer.scanOut' ? { from_warehouse_id: 2, to_warehouse_id: 3 } : { from_warehouse_id: 3, to_warehouse_id: 2 }
    : { warehouse_id: warehouseId, task_id: 91, batch_id: 12, shortage_warehouse_id: 2 }
  const context = { requestedAction: action.split('.')[0], matchedAction: full, isPda: true, pdaWarehouseId: warehouseId }
  const query = (result = row) => ({
    count: 0,
    async query(sql, params) {
      this.count++
      assert.match(sql, /^SELECT\s/i)
      assert.doesNotMatch(sql, /\b(FOR UPDATE|FOR SHARE|LOCK|UPDATE|DELETE|INSERT)\b/i)
      assert.match(sql, new RegExp('FROM ' + table + '\\b'))
      assert.match(sql, /\bWHERE (?:\w+\.)?id\s*=\s*\?/)
      if (table !== 'warehouse_task_shortages') assert.match(sql, /deleted_at IS NULL/)
      if (resourceType === 'stock_init_item') assert.match(sql, /JOIN stock_init_batches\b.*batch_id/s)
      if (action === 'warehouse.shortage-report' && params.length === 2) {
        assert.match(sql, /JOIN warehouse_task_shortages\b.*task_id/s)
        assert.deepEqual(params, [41, 91])
      } else {
        assert.deepEqual(params, [41])
      }
      return [result ? [result] : []]
    },
  })

  test(action + ' 只接受原作业仓，固定旧动作与宽查询均按实际命中资源复查', async () => {
    for (const matchedAction of [full, action, ...(create ? [] : [action + ':41'])]) {
      assert.deepEqual(domains.filter(d => d.isWorkAction(matchedAction)), [guard])
      const ctx = { ...context, matchedAction }
      const db = query()
      await guard.assertWorkReceipt(db, success, [warehouseId], ctx)
      assert.equal(db.count, 1)
      await assert.rejects(guard.assertWorkReceipt(query(), success, [3], ctx), denied)
      await assert.rejects(guard.assertWorkReceipt(query(), success, null, { ...ctx, pdaWarehouseId: 3 }), wrongDevice)
    }
    // 非 PDA 可按本人当前账号范围核对。无额外数据的旧成功回执也必须核资源。
    const legacy = { ...success, data: null }
    const old = { matchedAction: action, requestedAction: full }
    await guard.assertWorkReceipt(query(), legacy, [warehouseId], old)
    await assert.rejects(guard.assertWorkReceipt(query(), legacy, [], old), denied)
    await assert.rejects(guard.assertWorkReceipt(query(), success, null, { ...context, pdaWarehouseId: null }), wrongDevice)
  })

  test(action + ' 拒绝错资源、错动作尾号、错仓快照或失去关联的结果', async () => {
    for (const bad of [{ resourceType: 'other' }, { resourceId: null }, { resourceId: Number.MAX_SAFE_INTEGER + 1 }]) {
      await assert.rejects(guard.assertWorkReceipt(noRead, { ...success, ...bad }, null, context), inconsistent)
    }
    if (!create) {
      await assert.rejects(guard.assertWorkReceipt(noRead, success, null, { matchedAction: action + '.42' }), inconsistent)
      await assert.rejects(guard.assertWorkReceipt(noRead, success, null, { matchedAction: action, requestedAction: action + ':42' }), inconsistent)
    }
    await assert.rejects(guard.assertWorkReceipt(query(null), success, null, context), inconsistent)
    await assert.rejects(guard.assertWorkReceipt(query({}), success, null, context), inconsistent)
    await assert.rejects(guard.assertWorkReceipt(query(), { ...success, data: { ...data, warehouseId: 3 } }, null, context), inconsistent)
    for (const field of ['taskId', 'itemId', 'batchId', 'stockcheckId', 'transferId', 'id']) {
      if (data[field] == null || (field === 'id' && resourceType === 'warehouse_task')) continue
      const bad = { ...success, data: { ...data, [field]: 42 } }
      await assert.rejects(guard.assertWorkReceipt(query(), bad, null, context), inconsistent)
    }
    if (action === 'warehouse.shortage-report') {
      await assert.rejects(guard.assertWorkReceipt(query({ ...row, shortage_warehouse_id: 3 }), success, null, context), inconsistent)
    }
  })
}

test('报缺数量拒绝仅按本人原任务、当前仓和原设备查回，历史无据不得确认', async () => {
  const action = 'warehouse.shortage-report.41'
  const context = {
    requestedAction: action, matchedAction: action, requestedKey: 'original', requestedUserId: 7,
    isPda: true, pdaWarehouseId: 2,
  }
  const fingerprint = 'a12b34c56d78e90f'
  const proof = { resource_type: 'warehouse_task', resource_id: 41, request_fingerprint: fingerprint }
  const check = async (row, override = {}, scope = [2]) => {
    const receipt = { status: 'failed', data: null, message: '异常数量超过未拣余量' }
    const db = { async query(sql, args) {
      if (sql.includes('FROM warehouse_tasks')) {
        assert.match(sql, /deleted_at IS NULL/)
        assert.deepEqual(args, [41])
        return [[{ warehouse_id: 2 }]]
      }
      assert.match(sql, /FROM operation_requests/)
      assert.match(sql, /status\s*=\s*2/)
      assert.deepEqual(args, ['original', action, 7])
      return [row ? [row] : []]
    } }
    await shortage.assertWorkReceipt(db, receipt, scope, { ...context, ...override })
    return receipt
  }
  assert.deepEqual(await check(proof), {
    status: 'failed', data: null, message: '异常数量超过未拣余量',
    resourceType: 'warehouse_task', resourceId: 41, shortageFailureFingerprint: fingerprint,
  })
  assert.deepEqual(await check(proof, { requestedAction: 'warehouse.shortage-report' }), await check(proof))
  await assert.rejects(check(proof, {}, [3]), denied)
  await assert.rejects(check(proof, { pdaWarehouseId: 3 }), { code: 'PDA_WAREHOUSE_MISMATCH' })
  await assert.rejects(check(proof, { requestedAction: 'warehouse.shortage-report.42' }), inconsistent)
  for (const invalid of [null, { ...proof, resource_type: 'stockcheck' }, { ...proof, resource_id: 42 },
    { ...proof, request_fingerprint: 'incomplete' }]) {
    await assert.rejects(check(invalid), inconsistent)
  }
  const legacy = await check({ resource_type: null, resource_id: null, request_fingerprint: null })
  assert.deepEqual(legacy, { status: 'failed', data: null, message: '异常数量超过未拣余量' })
  await assert.rejects(shortage.assertWorkReceipt(noRead, { status: 'failed', data: { taskId: 41 } }, [2], context), inconsistent)
})

test('不接管其它业务与无成功结果的查回请求', async () => {
  for (const guard of domains) {
    for (const matchedAction of ['transfer.create', 'warehouse.adjustment-return.41', 'inbound.closeReceiving.41', 'return.sale.create', 'stockcheck.scan.41', 'warehouse']) {
      assert.equal(guard.isWorkAction(matchedAction), false)
      await guard.assertWorkReceipt(noRead, { status: 'success' }, [], { matchedAction })
    }
    const matchedAction = actions.find(([owner]) => owner === guard)[1]
    for (const status of ['not_found', 'failed', 'pending']) {
      await guard.assertWorkReceipt(noRead, { status }, [], { matchedAction })
      await assert.rejects(guard.assertWorkReceipt(noRead, { status, data: { qty: 1 } }, [], { matchedAction }), inconsistent)
    }
  }
})

test('十六位纯数字指纹属于创建动作，旧键仍可确认，显式错单不能当兼容请求返回', async () => {
  const receipt = { status: 'success', resourceType: 'stock_outbound_order', resourceId: 41, data: { id: 41 } }
  const db = { async query() { return [[{ warehouse_id: 2 }]] } }
  const action = 'stock_outbound.create.1234567890123045'
  await work.assertWorkReceipt(db, receipt, [2], { matchedAction: action, requestedAction: action })
  await work.assertWorkReceipt(db, receipt, [2], { matchedAction: 'stock_outbound.create', requestedAction: action })
  await assert.rejects(work.assertWorkReceipt(noRead, receipt, [2], {
    matchedAction: action, requestedAction: 'stock_outbound.create.42',
  }), inconsistent)
  await assert.rejects(work.assertWorkReceipt(noRead, receipt, [2], {
    matchedAction: 'stock_outbound.create.41',
  }), inconsistent)
})

test('设备仓非法值不视为 ERP，宽前缀只采用实际命中的动作', async () => {
  const receipt = { status: 'success', resourceType: 'warehouse_task', resourceId: 41 }
  const db = { async query() { return [[{ warehouse_id: 1 }]] } }
  for (const pdaWarehouseId of [true, [1], '1.0', 0]) {
    await assert.rejects(work.assertWorkReceipt(db, receipt, null, {
      requestedAction: 'warehouse', matchedAction: 'warehouse.ship.41', pdaWarehouseId,
    }), wrongDevice)
  }
})

// 同键写重试走真实业务函数的重放分支。操作请求已由本人提交，库中的箱子和仓库随后可能变化。
const { readFileSync } = require('node:fs')
const { runInNewContext } = require('node:vm')
const { createRequire } = require('node:module')
const { assertInScope } = require('../backend/src/utils/warehouseScope')
const AppError = require('../backend/src/utils/AppError')
const moveData = { warehouseId: 2, locationId: 41, movedCount: 1, containers: [{ containerId: 47, barcode: 'I47' }] }
const caseData = {
  'inventory.container.split-cases': {
    sourceContainerId: 41, sourceBarcode: 'I41', warehouseId: 2, productId: 33,
    created: [{ containerId: 47, barcode: 'I47', qty: 1.25 }, { containerId: 48, barcode: 'I48', qty: 2, isRemainder: true }],
  },
  'inventory.container.merge-cases': {
    newContainerId: 47, newBarcode: 'I47', totalQty: 3.25, warehouseId: 2, productId: 33,
    sources: [{ containerId: 48, barcode: 'I48', qty: 2 }, { containerId: 41, barcode: 'I41', qty: 1.25 }],
  },
}
const logRows = (merge, warehouse_id = 2) => (merge
  ? [[48, 2], [41, 1.25], [47, 3.25]]
  : [[41, 1.25], [47, 1.25], [41, 2], [48, 2]])
  .map(([container_id, quantity]) => ({ container_id, quantity, warehouse_id, product_id: 33, barcode: 'I' + container_id }))

function replayFunction(action, warehouseId, data) {
  const move = action === 'inventory.batch-move'
  const merge = action.endsWith('merge-cases')
  const name = move ? 'assignContainersLocationBatch' : merge ? 'mergeContainersToCasesOp' : 'splitContainerToCasesOp'
  const filename = require.resolve('../backend/src/modules/inventory/inventory.' + (move ? 'service' : 'split'))
  const source = readFileSync(filename, 'utf8')
  const body = source.slice(source.indexOf('async function ' + name + '(')).split('\n}')[0] + '\n}'
  const conn = {
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async query(sql, params) {
      assert.match(sql, /^SELECT /)
      if (sql.includes('FROM inventory_logs')) {
        assert.match(sql, /FORCE INDEX \(idx_inv_logs_container\)/)
        assert.match(sql, /FOR SHARE$/)
        assert.doesNotMatch(sql, /JOIN inventory_containers/)
        return [logRows(merge)]
      }
      if (sql.includes('FROM operation_requests')) return [[{
        id: 13, action: action + '.41', status: 1, resource_id: 41, resource_type: move ? 'location' : 'inventory_container',
        response_json: JSON.stringify(data),
      }]]
      assert.match(sql, /FROM inventory_containers/)
      const ids = Array.isArray(params[0]) ? params[0] : [params[0]]
      return [ids.map(id => ({ id, warehouse_id: warehouseId, product_id: 33, barcode: 'I' + id }))]
    },
  }
  const fn = runInNewContext('(' + body + ')', {
    ...require('../backend/src/modules/inventory/inventory.case-intent'),
    require: createRequire(filename), AppError, assertInScope, pool: { async getConnection() { return conn } },
    lockStockDimension: async () => {}, requireSplitDeviceWarehouse() {}, expandSplitCaseQtys: opts => opts.items,
    async beginResourceOperationRequest(_conn, input) {
      assert.equal(input.action, action)
      assert.equal(input.resourceId, 41)
      return { replay: true, responseData: data, action: action + '.41', id: 13, userId: 10 }
    },
  }, { filename })
  return (scope, device, inputs = {}) => {
    const opts = { requestKey: 'example', userId: 10, pdaWarehouseId: device, isPda: true, scopeWarehouseIds: scope, ...inputs }
    if (move) return fn(inputs.ids || [47], 41, opts)
    if (merge) return fn({ sourceContainerIds: [48, 41], ...opts }, scope)
    return fn(41, { items: [1.25], ...opts }, scope)
  }
}

for (const [action, data] of Object.entries({ 'inventory.batch-move': moveData, ...caseData })) {
  test(action + ' 同键重试仍需原仓账号和作业设备，换仓后不得只核新箱仓', async () => {
    const same = replayFunction(action, 2, data)
    assert.deepEqual(await same([2], 2), data)
    await assert.rejects(same([1], 2), { statusCode: 403 })
    const moved = replayFunction(action, 1, data)
    await assert.rejects(moved([1], 1), denied)
    await assert.rejects(moved([1, 2], 1), wrongDevice)
  })
}

test('同位置换箱、合箱替换一个来源或拆箱数量不符均不能误认旧结果', async () => {
  const move = replayFunction('inventory.batch-move', 2, moveData)
  assert.deepEqual(await move([2], 2, { productId: 33 }), moveData)
  await assert.rejects(move([2], 2, { productId: 34 }), { statusCode: 409, code: 'REQUEST_BODY_CONFLICT' })
  await assert.rejects(move([1], 2, { productId: 34 }), { statusCode: 403 })
  await assert.rejects(replayFunction('inventory.batch-move', 2, moveData)([2], 2, { ids: [49] }), inconsistent)
  const merge = 'inventory.container.merge-cases'
  await assert.rejects(replayFunction(merge, 2, caseData[merge])([2], 2, { sourceContainerIds: [49, 41] }), inconsistent)
  const split = 'inventory.container.split-cases'
  await assert.rejects(replayFunction(split, 2, caseData[split])([2], 2, { items: [2] }), inconsistent)
  const retry = replayFunction(split, 2, caseData[split])
  assert.deepEqual(await retry([2], 2, { items: [1.25 + Number.EPSILON] }), caseData[split])
  await assert.rejects(retry([2], 2, { items: [1.251] }), { code: 'QTY_DECIMALS_EXCEEDED' })
})

test('批量移库回执按作业时的仓和库位，后续改名或移箱不改变历史结果', async () => {
  const cases = require('../backend/src/modules/inventory/inventory.case-receipt')
  const data = { status: 'success', resourceType: 'location', resourceId: 41, data: moveData }
  const context = { matchedAction: 'inventory.batch-move.41', requestedAction: 'inventory', pdaWarehouseId: 2 }
  await cases.assertWorkReceipt(noRead, data, [2], context)
  await assert.rejects(cases.assertWorkReceipt(noRead, data, [1], context), denied)
  await assert.rejects(cases.assertWorkReceipt(noRead, data, null, { ...context, pdaWarehouseId: 1 }), wrongDevice)
  for (const change of [{ locationId: 42 }, { warehouseId: null }, { movedCount: 2 }]) {
    await assert.rejects(cases.assertWorkReceipt(noRead, { ...data, data: { ...moveData, ...change } }, null, context), inconsistent)
  }
})

for (const [action, data] of Object.entries(caseData)) {
  test(action + ' 按原容器流水和仓查回，合箱按最小编号识别请求，按首个原箱核流水', async () => {
    const cases = require('../backend/src/modules/inventory/inventory.case-receipt')
    const receipt = { status: 'success', resourceType: 'inventory_container', resourceId: 41, data }
    const merge = action.endsWith('merge-cases')
    const rows = logRows(merge)
    const db = records => ({ async query(sql, params) {
      assert.match(sql, /FROM inventory_logs/)
      assert.match(sql, /container_id IN \(\?\)/)
      assert.doesNotMatch(sql, /FOR SHARE|FOR UPDATE/)
      assert.equal(params[0], merge ? 'container_merge' : 'container_split')
      assert.equal(params[1], merge ? 48 : 41)
      return [records]
    } })
    for (const matchedAction of [action, action + '.41']) {
      assert.equal(cases.isWorkAction(matchedAction), true)
      const ctx = { matchedAction, requestedAction: 'inventory.container', pdaWarehouseId: 2 }
      await cases.assertWorkReceipt(db(rows), receipt, [2], ctx)
      await assert.rejects(cases.assertWorkReceipt(noRead, receipt, [], ctx), denied)
      await assert.rejects(cases.assertWorkReceipt(noRead, receipt, null, { ...ctx, pdaWarehouseId: 3 }), wrongDevice)
      await assert.rejects(cases.assertWorkReceipt(noRead, { ...receipt, resourceId: 42 }, null, ctx), inconsistent)
      for (const records of [rows.slice(1), logRows(merge, 1), rows.map(r => ({ ...r, quantity: 3 })), rows.map(r => ({ ...r, barcode: 'wrong' }))]) {
        await assert.rejects(cases.assertWorkReceipt(db(records), receipt, null, ctx), inconsistent)
      }
    }
  })
}

const printSamples = [
  ['area.create.2', 'warehouse_areas', { id: 41, warehouseId: 2, name: 'A' }],
  ['area.edit.41', 'warehouse_areas', { id: 41, warehouseId: 2, name: 'A' }],
  ['printer.bind.2', 'printers', { id: 41, code: 'P-41' }],
  ['printer.bind.41', 'printers', { id: 41, code: 'P-41' }],
  ['printer.uses.41', 'printers', { id: 41, warning: null }],
]
for (const [action, table, result] of printSamples) {
  test(action + ' 查回配置按原库区或打印机仓核对，创建时动作编号可以是仓号', async () => {
    const config = require('../backend/src/modules/printer-bindings/config-receipt')
    const ctx = { requestedAction: action.split('.')[0], matchedAction: action }
    assert.equal(config.isWorkAction(action), true)
    const db = { async query(sql, params) {
      assert.match(sql, new RegExp('FROM ' + table + '\\b'))
      assert.doesNotMatch(sql, /FOR SHARE|FOR UPDATE/)
      assert.deepEqual(params, [41])
      return [[{ warehouse_id: 2, code: 'P-41' }]]
    } }
    const receipt = { status: 'success', resourceType: null, resourceId: 41, data: { result, warehouseId: 2, fingerprint: 'a'.repeat(64) } }
    await config.assertWorkReceipt(db, receipt, [2], ctx)
    await assert.rejects(config.assertWorkReceipt(db, receipt, [1], ctx), denied)
    await assert.rejects(config.assertWorkReceipt(db, receipt, null, { ...ctx, pdaWarehouseId: 1 }), wrongDevice)
    await assert.rejects(config.assertWorkReceipt(db, receipt, null, { matchedAction: action.replace(/\.\d+$/, '.42') }), inconsistent)
    await assert.rejects(config.assertWorkReceipt(noRead, { ...receipt, resourceId: 42 }, null, ctx), inconsistent)
    await assert.rejects(config.assertWorkReceipt({ async query() { return [[]] } }, receipt, null, ctx), inconsistent)
  })
}

test('原始打印回执只允许原任务、原请求人、同一请求与当前授权仓，保留全局打印任务规则', async () => {
  const raw = require('../backend/src/modules/print-jobs/print-jobs.raw-receipt')
  const ctx = { requestedAction: 'print', matchedAction: 'print.raw.create', requestedUserId: 19, requestedKey: 'raw:' + 'a'.repeat(64) }
  const payloadHash = 'b'.repeat(64)
  const jobUniqueKey = 'raw:19:' + 'a'.repeat(64) + ':' + payloadHash
  const data = { jobId: 41, jobUniqueKey, payloadHash }
  const receipt = { status: 'success', resourceType: 'print_job', resourceId: 41, data }
  const db = change => ({ async query(sql, params) {
    assert.match(sql, /FROM print_jobs/)
    assert.doesNotMatch(sql, /FOR SHARE|FOR UPDATE|content|template/i)
    assert.deepEqual(params, [41])
    return [[{ warehouse_id: 2, created_by: 19, job_unique_key: jobUniqueKey, ref_type: null, ref_id: null, ...change }]]
  } })
  assert.equal(raw.isWorkAction(ctx.matchedAction), true)
  assert.equal(raw.isWorkAction('print.barcodeReprint.41'), false)
  await raw.assertWorkReceipt(db(), receipt, [2], ctx)
  await assert.rejects(raw.assertWorkReceipt(db(), receipt, [1], ctx), denied)
  await assert.rejects(raw.assertWorkReceipt(db(), receipt, null, { ...ctx, pdaWarehouseId: 1 }), wrongDevice)
  await raw.assertWorkReceipt(db({ warehouse_id: null }), receipt, null, ctx)
  await assert.rejects(raw.assertWorkReceipt(db({ warehouse_id: null }), receipt, [2], ctx), denied)
  await assert.rejects(raw.assertWorkReceipt(db({ warehouse_id: null }), receipt, null, { ...ctx, pdaWarehouseId: 2 }), denied)
  await assert.rejects(raw.assertWorkReceipt(db({ warehouse_id: null }), receipt, null, { ...ctx, isPda: true }), wrongDevice)
  for (const change of [{ created_by: 18 }, { job_unique_key: 'other' }, { ref_type: 'package' }, { ref_id: 22 }]) {
    await assert.rejects(raw.assertWorkReceipt(db(change), receipt, null, ctx), inconsistent)
  }
  for (const change of [{ requestedUserId: 20 }, { requestedKey: 'raw:' + 'c'.repeat(64) }]) {
    await assert.rejects(raw.assertWorkReceipt(db(), receipt, null, { ...ctx, ...change }), inconsistent)
  }
})

function configState(action, warehouseId = 2, code = 'P-41') {
  const db = { async query(sql) {
    assert.match(sql, /FROM printers/)
    assert.doesNotMatch(sql, /FOR UPDATE|FOR SHARE/)
    return [[{ warehouse_id: warehouseId, code }]]
  } }
  const receipt = {
    status: 'success', resourceType: null, resourceId: 41,
    data: { fingerprint: 'a'.repeat(64), result: { id: 41, warning: 'A', ...(action.includes('bind') ? { code: 'P-41' } : {}) } },
  }
  return { db, receipt, context: { matchedAction: action } }
}

test('打印机换仓后核新旧两仓，旧无仓快照时只给当前可核字段，不可沿用失效编码', async () => {
  const { assertWorkReceipt } = require('../backend/src/modules/printer-bindings/config-receipt')
  for (const name of ['printer.bind.41', 'printer.uses.41']) {
    const unknown = configState(name, 1, 'P-NEW')
    await assertWorkReceipt(unknown.db, unknown.receipt, [1], unknown.context)
    assert.deepEqual(unknown.receipt.data.result, { id: 41 })
    const full = configState(name)
    await assertWorkReceipt(full.db, full.receipt, null, full.context)
    assert.equal(full.receipt.data.result.warning, 'A')
    const current = configState(name)
    current.receipt.data.warehouseId = 2
    await assertWorkReceipt(current.db, current.receipt, [2], current.context)
    assert.equal(current.receipt.data.result.warning, 'A')
    const moved = configState(name, 1)
    moved.receipt.data.warehouseId = 2
    for (const scope of [[1], [2]]) await assert.rejects(assertWorkReceipt(moved.db, moved.receipt, scope, moved.context), denied)
    await assertWorkReceipt(moved.db, moved.receipt, [1, 2], moved.context)
    assert.equal(moved.receipt.data.result.warning, undefined)
  }
  const legacy = configState('printer.bind.2', 1)
  await assert.rejects(assertWorkReceipt(legacy.db, legacy.receipt, [1], legacy.context), denied)
  const unchanged = configState('printer.bind.2')
  await assertWorkReceipt(unchanged.db, unchanged.receipt, [2], unchanged.context)
  assert.equal(unchanged.receipt.data.result.warning, 'A')
  const renamed = configState('printer.bind.41', 2, 'P-NEW')
  renamed.receipt.data.warehouseId = 2
  await assertWorkReceipt(renamed.db, renamed.receipt, [2], renamed.context)
  assert.equal(renamed.receipt.data.result.code, undefined)
})

test('配置写入保留原仓，同键重放在作业仓已变或编码已改后不能返回旧提示与旧码', async () => {
  const filename = require.resolve('../backend/src/modules/printer-bindings/config-request')
  const real = createRequire(filename)
  let saved
  const mod = { exports: {} }
  runInNewContext(readFileSync(filename, 'utf8'), { module: mod, require(id) {
    if (id === '../../utils/operationRequest') return {
      stableStringify: JSON.stringify,
      beginOperationRequest: async (_db, { action }) => ({ action, replay: Boolean(saved), responseData: saved?.data }),
      completeOperationRequest: async (_db, _state, value) => { saved = value },
    }
    return real(id)
  } }, { filename })
  const { configIntent } = mod.exports
  const action = 'printer.bind.41'
  const input = { warehouseId: 2 }
  const ctx = { userId: 19, requestKey: 'example', scopeWarehouseIds: [2] }
  const start = await configIntent(noRead, ctx, action, input)
  await start.finish({ id: 41, code: 'P-41', warning: 'A' })
  assert.equal(saved.data.warehouseId, 2)
  await assert.rejects(configIntent(configState(action, 1).db, ctx, action, input), denied)
  const changed = await configIntent(configState(action, 1, 'P-NEW').db, { ...ctx, scopeWarehouseIds: [1, 2] }, action, input)
  assert.deepEqual(changed.replay, { id: 41 })
  delete saved.data.warehouseId
  const old = await configIntent(configState(action).db, ctx, action, input)
  assert.equal(old.replay.warning, 'A')
  await assert.rejects(configIntent(noRead, ctx, action, { warehouseId: 1 }), { code: 'IDEMPOTENCY_CONFLICT' })
})

for (const [base, type, table] of [
  ['stock_init.verify', 'stock_init_item', 'stock_init_items'],
  ['stock_init.complete', 'stock_init_batch', 'stock_init_batches'],
]) {
  test(base + ' 已拒绝也按原单据和当前账号、设备仓核对，不泄露失败内容', async () => {
    const action = base + '.41', fingerprint = 'a12b34c56d78e90f'
    const context = {
      requestedAction: action, matchedAction: action, requestedKey: 'original', requestedUserId: 7,
      isPda: true, pdaWarehouseId: 2,
    }
    const proof = { resource_type: type, resource_id: 41, request_fingerprint: fingerprint }
    const check = async (record, change = {}, scope = [2], resource = { warehouse_id: 2, batch_id: 3 }) => {
      const receipt = { status: 'failed', data: null, message: '未执行' }
      const db = { async query(sql, args) {
        if (sql.includes('FROM ' + table)) {
          assert.match(sql, /deleted_at IS NULL/)
          assert.deepEqual(args, [41])
          return [resource ? [resource] : []]
        }
        assert.match(sql, /FROM operation_requests/)
        assert.match(sql, /status\s*=\s*2/)
        assert.deepEqual(args, ['original', action, 7])
        return [record ? [record] : []]
      } }
      await work.assertWorkReceipt(db, receipt, scope, { ...context, ...change })
      return receipt
    }
    for (const requestedAction of [action, base, 'stock_init']) {
      assert.deepEqual(await check(proof, { requestedAction }), {
        status: 'failed', data: null, message: '未执行',
        resourceType: type, resourceId: 41, stockInitFailureFingerprint: fingerprint,
      })
    }
    await assert.rejects(check(proof, {}, []), denied)
    await assert.rejects(check(proof, { pdaWarehouseId: 3 }), wrongDevice)
    await assert.rejects(check(proof, { requestedAction: base + '.40' }), inconsistent)
    const legacy = { status: 'failed', data: null, message: '未执行' }
    await work.assertWorkReceipt(noRead, legacy, [2], { ...context, matchedAction: base })
    assert.deepEqual(legacy, { status: 'failed', data: null, message: '未执行' })
    for (const matchedAction of [base + '.41.2', base + '.x', base + ':41']) {
      await assert.rejects(check(proof, { matchedAction }), inconsistent)
    }
    await assert.rejects(check(proof, {}, [2], null), inconsistent)
    await assert.rejects(check(null), inconsistent)
    for (const bad of [{ resource_type: 'other' }, { resource_id: 42 }, { request_fingerprint: null }, { request_fingerprint: 'x' }]) {
      await assert.rejects(check({ ...proof, ...bad }), inconsistent)
    }
    await assert.rejects(work.assertWorkReceipt(noRead, { status: 'failed', data: { id: 41 } }, [2], context), inconsistent)
  })
}
