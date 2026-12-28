'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const unitConversion = require('../backend/src/utils/unitConversion')
const qtyPrecision = require('../backend/src/utils/qtyPrecision')
const { planPickSuggestions } = require('../backend/src/modules/warehouse-tasks/pick-suggestions')
const {
  PICK_STRATEGY,
  peekRequiresDimensionLock,
  resolvePickStrategy,
} = require('../backend/src/modules/warehouse-tasks/strategies/pick-strategies')

const ROOT = path.resolve(__dirname, '..')

function loadContainerEngine() {
  const filename = path.join(ROOT, 'backend/src/engine/containerEngine.js')
  const src = fs.readFileSync(filename, 'utf8')
  const mod = { exports: {} }
  const mocks = {
    '../utils/AppError': AppError,
    '../utils/qtyPrecision': qtyPrecision,
    '../utils/unitConversion': unitConversion,
    '../utils/logger': { warn: () => {}, info: () => {}, error: () => {} },
    '../utils/expectedStock': { getExpectedForPair: async () => 0, lockExpectedPurchaseOrders: async () => [] },
    '../utils/codeGenerator': {
      generateContainerCode: async (_conn, prefix = 'I') => `${prefix}202612089999`,
      generateContainerCodes: async (_conn, prefix = 'I', count = 1) =>
        Array.from({ length: count }, (_, i) => `${prefix}2026120800${i + 1}`),
    },
    './inventoryEngine': { MOVE_TYPE: { CONTAINER_SPLIT: 11 } },
  }
  vm.runInNewContext(
    src,
    {
      module: mod,
      exports: mod.exports,
      require: (id) => {
        if (!Object.hasOwn(mocks, id)) throw new Error(`Unstubbed require: ${id}`)
        return mocks[id]
      },
      console, Date, Math, Number, String, Boolean, Array, Object, Set, Map, Error, Promise,
    },
    { filename },
  )
  return mod.exports
}

function buildSplitCasesMockConn(sourceRow) {
  const calls = []
  let activeTotal = Number(sourceRow.remaining_qty)
  let nextInsertId = 8001
  const createdByCode = new Map()
  return {
    calls,
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      calls.push({ sql: normalized, params: Array.from(params) })
      if (normalized.includes('FROM product_items') && normalized.includes('allow_decimal_qty')) {
        return [[{ id: sourceRow.product_id, name: '螺栓', allow_decimal_qty: 0 }]]
      }
      if (normalized.startsWith('INSERT INTO inventory_stock')) return [{ affectedRows: 1 }]
      if (normalized.includes('FROM inventory_stock') && normalized.includes('FOR UPDATE')) {
        return [[{ product_id: sourceRow.product_id, warehouse_id: sourceRow.warehouse_id, quantity: activeTotal }]]
      }
      if (normalized.includes('FROM inventory_containers WHERE id = ? AND deleted_at IS NULL FOR UPDATE')) {
        return [[{ ...sourceRow }]]
      }
      if (normalized.includes('SELECT product_id, warehouse_id FROM inventory_containers WHERE id = ?')) {
        return [[{ product_id: sourceRow.product_id, warehouse_id: sourceRow.warehouse_id }]]
      }
      if (normalized.startsWith('UPDATE inventory_containers SET remaining_qty = 0, status = ? WHERE id = ?')) {
        sourceRow.remaining_qty = 0
        sourceRow.status = Number(params[0])
        return [{ affectedRows: 1 }]
      }
      if (normalized.startsWith('UPDATE inventory_containers SET remaining_qty = ?, status = ? WHERE id = ?')) {
        sourceRow.remaining_qty = Number(params[0])
        sourceRow.status = Number(params[1])
        return [{ affectedRows: 1 }]
      }
      if (normalized.startsWith('INSERT INTO inventory_containers')) {
        const rows = params[0]
        for (const r of rows) {
          createdByCode.set(String(r[0]), { id: nextInsertId++, barcode: String(r[0]), containerType: r[1], qty: r[6], status: r[8] })
        }
        return [{ affectedRows: rows.length }]
      }
      if (normalized.includes('SELECT id, barcode FROM inventory_containers WHERE barcode IN')) {
        const codes = params[0]
        return [codes.map(code => ({ id: createdByCode.get(String(code)).id, barcode: code }))]
      }
      if (normalized.startsWith('UPDATE inventory_containers SET parent_id = ? WHERE id IN')) {
        return [{ affectedRows: params[1].length }]
      }
      if (normalized.includes('SUM(remaining_qty)') && normalized.includes('FROM inventory_containers')) {
        return [[{ total: activeTotal, total_qty: activeTotal }]]
      }
      if (normalized.startsWith('UPDATE inventory_stock') && normalized.includes('quantity')) {
        return [{ affectedRows: 1 }]
      }
      if (normalized.startsWith('INSERT INTO inventory_logs')) {
        return [{ affectedRows: params[0].length }]
      }
      throw new Error(`Unexpected SQL: ${normalized}`)
    },
  }
}

test('整箱优先凑整 + 零头配塑料盒：120 = 1×大包(100) + 塑料盒(30 取 20)', () => {
  const containers = [
    { containerId: 1, barcode: 'I000001', containerType: 1, remainingQty: 100, locationCode: 'A01-01-01', lockedByTaskId: null },
    { containerId: 2, barcode: 'I000002', containerType: 1, remainingQty: 100, locationCode: 'A01-01-02', lockedByTaskId: null },
    { containerId: 3, barcode: 'B000001', containerType: 2, remainingQty: 30,  locationCode: 'Z01-01-01', lockedByTaskId: null },
  ]
  const res = planPickSuggestions({ containers, remaining: 120, taskId: 10 })
  assert.equal(res.pickPlanSummary.unmatchedQty, 0)
  assert.equal(res.pickPlanSummary.oversizedCaseCount, 0)

  const recommended = res.suggestions.filter(s => s.recommended)
  assert.equal(recommended.length, 2)
  assert.deepEqual(recommended.map(s => [s.barcode, s.containerKind, s.suggestedPickQty]), [
    ['I000001', 'inventory', 100],
    ['B000001', 'plastic_box', 20],
  ])
  // 备选同规格大包排在推荐组合后面
  assert.equal(res.suggestions[2].barcode, 'I000002')
  assert.equal(res.suggestions[2].recommended, false)
})

test('按库位汇总塑料盒数量与整件规格（例如 2 个 20 盒标签聚合为 2箱×20）', () => {
  const containers = [
    { containerId: 1, barcode: 'I000001', containerType: 1, remainingQty: 20, locationCode: 'A01-01', lockedByTaskId: null },
    { containerId: 2, barcode: 'I000002', containerType: 1, remainingQty: 20, locationCode: 'A01-01', lockedByTaskId: null },
    { containerId: 3, barcode: 'I000003', containerType: 1, remainingQty: 10, locationCode: 'A01-01', lockedByTaskId: null },
    { containerId: 4, barcode: 'B000001', containerType: 2, remainingQty: 12, locationCode: 'A01-01', lockedByTaskId: null },
    { containerId: 5, barcode: 'I000005', containerType: 1, remainingQty: 50, locationCode: 'B02-01', lockedByTaskId: null },
  ]
  const res = planPickSuggestions({ containers, remaining: 40, taskId: 10 })
  assert.equal(res.locationSummaries.length, 2)
  assert.deepEqual(res.locationSummaries[0], {
    locationCode: 'A01-01',
    recommended: true,
    plasticBoxCount: 1,
    plasticBoxQty: 12,
    wholeCaseCount: 3,
    wholeCaseQty: 50,
    wholeCaseGroups: [
      { qtyPerCase: 20, caseCount: 2, fitForPick: true },
      { qtyPerCase: 10, caseCount: 1, fitForPick: true },
    ],
  })
  assert.deepEqual(res.locationSummaries[1], {
    locationCode: 'B02-01',
    recommended: false,
    plasticBoxCount: 0,
    plasticBoxQty: 0,
    wholeCaseCount: 1,
    wholeCaseQty: 50,
    wholeCaseGroups: [
      { qtyPerCase: 50, caseCount: 1, fitForPick: false },
    ],
  })
})

test('存在刚好可整箱拿走的小箱时，优先整箱凑整清掉小箱，再配塑料盒', () => {
  const containers = [
    { containerId: 1, barcode: 'I000001', containerType: 1, remainingQty: 100, locationCode: 'A01-01', lockedByTaskId: null },
    { containerId: 2, barcode: 'I000002', containerType: 1, remainingQty: 20,  locationCode: 'A01-02', lockedByTaskId: null },
    { containerId: 3, barcode: 'B000001', containerType: 2, remainingQty: 30,  locationCode: 'A01-03', lockedByTaskId: null },
  ]
  const res = planPickSuggestions({ containers, remaining: 120, taskId: 10 })
  assert.equal(res.pickPlanSummary.unmatchedQty, 0)
  const recommended = res.suggestions.filter(s => s.recommended)
  assert.deepEqual(recommended.map(s => [s.barcode, s.suggestedPickQty]), [
    ['I000001', 100],
    ['I000002', 20],
  ])
})

test('剩余待拣 20 时，彻底剔除 100 的超大整箱，只推荐塑料盒(30 取 20)', () => {
  const containers = [
    { containerId: 1, barcode: 'I000001', containerType: 1, remainingQty: 100, locationCode: 'A01-01', lockedByTaskId: null },
    { containerId: 2, barcode: 'I000002', containerType: 1, remainingQty: 100, locationCode: 'A01-02', lockedByTaskId: null },
    { containerId: 3, barcode: 'B000001', containerType: 2, remainingQty: 30,  locationCode: 'Z09-01', lockedByTaskId: null },
  ]
  const res = planPickSuggestions({ containers, remaining: 20, taskId: 10 })
  assert.deepEqual(res.suggestions.map(s => [s.barcode, s.recommended, s.suggestedPickQty]), [
    ['B000001', true, 20],
  ])
  assert.equal(res.pickPlanSummary.unmatchedQty, 0)
  assert.equal(res.pickPlanSummary.oversizedCaseCount, 2)
  assert.equal(res.pickPlanSummary.minOversizedCaseQty, 100)
})

test('库内只有大箱、无小箱也无塑料盒时，不推荐不可扫大箱并给出待拆箱缺口摘要', () => {
  const containers = [
    { containerId: 1, barcode: 'I000001', containerType: 1, remainingQty: 100, locationCode: 'A01-01', lockedByTaskId: null },
    { containerId: 2, barcode: 'I000002', containerType: 1, remainingQty: 50,  locationCode: 'A01-02', lockedByTaskId: null },
  ]
  const res = planPickSuggestions({ containers, remaining: 20, taskId: 10 })
  assert.equal(res.suggestions.length, 0)
  assert.deepEqual(res.pickPlanSummary, {
    unmatchedQty: 20,
    oversizedCaseCount: 2,
    minOversizedCaseQty: 50,
  })
})

test('彻底禁止大箱散拣：销售出库与采购退货均禁止普通大箱部分拣货，仅允许整箱拿走或塑料盒拆零', () => {
  for (const taskType of ['sale_out', 'purchase_return']) {
    const taskRow = { task_type: taskType }
    const partial = resolvePickStrategy({
      taskRow,
      containerRow: { container_type: 1, remaining_qty: 100 },
      qty: 20,
    })
    assert.equal(partial.kind, PICK_STRATEGY.FORBID_WHOLE_CASE_PARTIAL)
    assert.equal(partial.isForbidden, true)

    const whole = resolvePickStrategy({
      taskRow,
      containerRow: { container_type: 1, remaining_qty: 100 },
      qty: 100,
    })
    assert.equal(whole.kind, PICK_STRATEGY.LOCK_WHOLE_CONTAINER)

    const box = resolvePickStrategy({
      taskRow,
      containerRow: { container_type: 2, remaining_qty: 30 },
      qty: 20,
    })
    assert.equal(box.kind, PICK_STRATEGY.EXTRACT_PLASTIC_BOX)
    assert.equal(peekRequiresDimensionLock({ taskRow, peekRow: { container_type: 2 } }), true)
  }
})

test('一大箱拆成多个中/小箱（I → 多 I，不依赖散件盒）：原旧码立刻失效、余量生成新码且全部新码待扫码确认', async () => {
  const engine = loadContainerEngine()

  // 100 拆成 4 个 25 的中箱，原大箱清空失效，4 个新码均为 PENDING_PUTAWAY(4)
  const bigCase = {
    id: 501, barcode: 'I000501', container_type: 1, initial_qty: 100, remaining_qty: 100,
    status: 1, unit: '个', product_id: 10, warehouse_id: 2, location_id: 88, locked_by_task_id: null,
  }
  const conn = buildSplitCasesMockConn(bigCase)
  const res = await engine.splitContainerToCases(conn, {
    containerId: 501,
    qtys: [25, 25, 25, 25],
    operatorId: 1,
    operatorName: '仓管',
  })
  assert.equal(res.sourceRemainingAfter, 0)
  assert.equal(bigCase.status, 2)
  assert.equal(res.created.length, 4)
  assert.deepEqual(res.created.map(c => c.qty), [25, 25, 25, 25])
  assert.ok(res.created.every(c => /^I/.test(c.barcode)))

  // 部分拆箱（100 拆 2×30，余 40）：原旧码 I000502 立刻 EMPTY 失效，余量 40 自动生成全新 I 码
  const partialCase = {
    id: 502, barcode: 'I000502', container_type: 1, initial_qty: 100, remaining_qty: 100,
    status: 1, unit: '个', product_id: 10, warehouse_id: 2, location_id: 88, locked_by_task_id: null,
  }
  const partialRes = await engine.splitContainerToCases(buildSplitCasesMockConn(partialCase), {
    containerId: 502,
    qtys: [30, 30],
    operatorId: 1,
    operatorName: '仓管',
  })
  assert.equal(partialCase.remaining_qty, 0)
  assert.equal(partialCase.status, 2)
  assert.equal(partialRes.sourceRemainingAfter, 0)
  assert.equal(partialRes.remainderQty, 40)
  assert.equal(partialRes.created.length, 3)
  assert.deepEqual(
    JSON.parse(JSON.stringify(partialRes.created.map(c => [c.qty, Boolean(c.isRemainder)]))),
    [
      [30, false],
      [30, false],
      [40, true],
    ],
  )
  assert.equal(partialRes.remainderContainer?.qty, 40)

  // 旧条码无识别判定：清空/作废的非散件盒均为无识别，空的可复用散件盒 B 仍可识别
  assert.equal(engine.isInvalidatedOldContainer({ barcode: 'I000502', container_type: 1, status: 2 }), true)
  assert.equal(engine.isInvalidatedOldContainer({ barcode: 'I000502', container_type: 1, status: 3 }), true)
  assert.equal(engine.isInvalidatedOldContainer({ barcode: 'B000001', container_type: 2, status: 3 }), true)
  assert.equal(engine.isInvalidatedOldContainer({ barcode: 'B000001', container_type: 2, status: 2 }), false)
  assert.equal(engine.isInvalidatedOldContainer({ barcode: 'I000503', container_type: 1, status: 4 }), false)

  // 单箱全量原样拆（100 → 1×100）被拒绝
  const noopCase = { ...bigCase, remaining_qty: 100, status: 1 }
  await assert.rejects(
    engine.splitContainerToCases(buildSplitCasesMockConn(noopCase), { containerId: 501, qtys: [100] }),
    (e) => e.statusCode === 400 && e.message.includes('至少 2 箱'),
  )

  // 散件盒不可走拆成小箱接口（应走盒还原整件）
  const plasticBox = { ...bigCase, barcode: 'B000501', container_type: 2, remaining_qty: 30, status: 1 }
  await assert.rejects(
    engine.splitContainerToCases(buildSplitCasesMockConn(plasticBox), { containerId: 501, qtys: [10, 20] }),
    (e) => e.statusCode === 400 && e.message.includes('普通整件库存条码'),
  )
})

function buildMergeCasesMockConn(sourceRows) {
  const byId = new Map(sourceRows.map(r => [r.id, r]))
  let nextInsertId = 9001
  let totalActive = sourceRows.reduce((s, r) => s + Number(r.remaining_qty), 0)
  return {
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.includes('FROM product_items') && normalized.includes('allow_decimal_qty')) {
        return [[{ id: sourceRows[0].product_id, name: '螺栓', allow_decimal_qty: 0 }]]
      }
      if (normalized.startsWith('INSERT INTO inventory_stock')) return [{ affectedRows: 1 }]
      if (normalized.includes('FROM inventory_stock') && normalized.includes('FOR UPDATE')) {
        return [[{ product_id: sourceRows[0].product_id, warehouse_id: sourceRows[0].warehouse_id, quantity: totalActive }]]
      }
      if (normalized.includes('SELECT id, product_id, warehouse_id FROM inventory_containers WHERE id IN')) {
        return [params[0].map(id => byId.get(id)).filter(Boolean).map(r => ({ id: r.id, product_id: r.product_id, warehouse_id: r.warehouse_id }))]
      }
      if (normalized.includes('FROM inventory_containers WHERE id IN (?) AND deleted_at IS NULL ORDER BY id ASC FOR UPDATE')) {
        return [params[0].map(id => byId.get(id)).filter(Boolean).sort((a, b) => a.id - b.id).map(r => ({ ...r }))]
      }
      if (normalized.startsWith('UPDATE inventory_containers SET remaining_qty = 0, status = ? WHERE id IN')) {
        for (const id of params[1]) {
          const r = byId.get(id)
          if (r) { r.remaining_qty = 0; r.status = Number(params[0]) }
        }
        return [{ affectedRows: params[1].length }]
      }
      if (normalized.startsWith('INSERT INTO inventory_containers')) {
        return [{ insertId: nextInsertId++ }]
      }
      if (normalized.startsWith('UPDATE inventory_containers SET parent_id = ? WHERE id = ?')) {
        return [{ affectedRows: 1 }]
      }
      if (normalized.includes('SUM(remaining_qty)') && normalized.includes('FROM inventory_containers')) {
        return [[{ total: totalActive }]]
      }
      if (normalized.startsWith('UPDATE inventory_stock SET quantity')) return [{ affectedRows: 1 }]
      if (normalized.startsWith('INSERT INTO inventory_logs')) return [{ affectedRows: params[0].length }]
      throw new Error(`Unexpected SQL in merge mock: ${normalized}`)
    },
  }
}

test('多箱合并整件（多 I → 1 I，不依赖散件盒）：合并后原箱清空、新整件继承首箱库位且拦截异常输入', async () => {
  const engine = loadContainerEngine()
  const c1 = { id: 601, barcode: 'I000601', container_type: 1, initial_qty: 20, remaining_qty: 12, status: 1, unit: '盒', product_id: 10, warehouse_id: 2, location_id: 88, locked_by_task_id: null }
  const c2 = { id: 602, barcode: 'I000602', container_type: 1, initial_qty: 20, remaining_qty: 8, status: 1, unit: '盒', product_id: 10, warehouse_id: 2, location_id: 99, locked_by_task_id: null }
  const res = await engine.mergeContainersToCase(buildMergeCasesMockConn([c1, c2]), {
    sourceContainerIds: [601, 602],
    operatorId: 1,
    operatorName: '仓管',
  })
  assert.equal(res.totalQty, 20)
  assert.equal(res.locationId, 88)
  assert.match(res.newBarcode, /^I/)
  assert.equal(c1.status, 2)
  assert.equal(c1.remaining_qty, 0)
  assert.equal(c2.status, 2)
  assert.equal(c2.remaining_qty, 0)

  // 不同商品拦截
  const otherProd = { ...c2, id: 603, product_id: 99, remaining_qty: 8, status: 1 }
  await assert.rejects(
    engine.mergeContainersToCase(buildMergeCasesMockConn([{ ...c1, remaining_qty: 12, status: 1 }, otherProd]), { sourceContainerIds: [601, 603] }),
    (e) => e.statusCode === 400 && e.message.includes('同一商品'),
  )

  // 散件盒拦截
  const looseBox = { ...c2, id: 604, barcode: 'B000604', container_type: 2, remaining_qty: 8, status: 1 }
  await assert.rejects(
    engine.mergeContainersToCase(buildMergeCasesMockConn([{ ...c1, remaining_qty: 12, status: 1 }, looseBox]), { sourceContainerIds: [601, 604] }),
    (e) => e.statusCode === 400 && e.message.includes('普通整件库存条码'),
  )
})

function loadSkuPickDetail(query) {
  const filename = path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.pick.js')
  const mocks = {
    './warehouse-tasks.sorting-bin': {},
    '../../config/db': { pool: { query } },
    '../../utils/AppError': AppError,
    '../../utils/statusTransition': {},
    '../../constants/warehouseTaskStatus': require('../backend/src/constants/warehouseTaskStatus'),
    './warehouse-task-events.service': {},
    '../../utils/operationRequest': {},
    './warehouse-tasks.helpers': {},
    './warehouse-tasks.query': {},
    './pick-suggestions': { planPickSuggestions },
  }
  const mod = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: mod,
    require(id) {
      if (!Object.hasOwn(mocks, id)) throw new Error('Unexpected import ' + id)
      return mocks[id]
    },
  }, { filename })
  return mod.exports.getMySkuPickDetail
}

async function readSkuPool(rows, boxes, holders, scope) {
  const queries = []
  const detail = loadSkuPickDetail(async (sql, raw) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    const args = JSON.parse(JSON.stringify(raw))
    queries.push({ q, args })
    if (q.includes('FROM warehouse_task_items wti')) {
      assert.match(q, /wt\.status IN \(1,2\) AND wt\.deleted_at IS NULL AND wt\.cancel_requested_at IS NULL AND wt\.adjustment_requested_at IS NULL AND wt\.warehouse_id IN \(\?\)/)
      assert.deepEqual(args, [7, scope])
      return [rows]
    }
    if (q.includes('FROM warehouse_task_items')) {
      assert.match(q, /WHERE task_id IN \(\?\) GROUP BY task_id/)
      return [args[0].map(taskId => ({ taskId, totalRequired: 9, totalPicked: 3 }))]
    }
    const [productIds, w] = args
    assert.deepEqual(productIds, [7])
    assert.ok(scope.includes(w))
    assert.match(q, /c\.warehouse_id = \?/)
    assert.match(q, /c\.status = 1 AND c\.deleted_at IS NULL/)
    assert.match(q, /c\.remaining_qty > 0/)
    if (q.includes('LEFT JOIN warehouse_locations')) {
      assert.match(q, /ORDER BY loc\.zone ASC, loc\.aisle ASC, loc\.rack ASC, loc\.level ASC, loc\.position ASC, c\.created_at ASC, c\.id ASC/)
      const local = boxes.filter(b => b.w === w)
      if (q.includes('c.locked_by_task_id IN (?)')) {
        const pending = rows.filter(r => r.warehouseId === w && r.taskType === 'sale_return_out' && r.requiredQty > r.pickedQty)
        assert.deepEqual([...args[2]].sort(), [...new Set(pending.map(r => r.taskId))].sort())
        return [local.filter(b => args[2].includes(b.lockedByTaskId))]
      }
      if (q.includes('c.locked_by_task_id IS NULL')) return [local.filter(b => b.lockedByTaskId == null)]
      assert.match(q, /c\.locked_by_task_id = \?/)
      return [local.filter(b => b.lockedByTaskId === args[2])]
    }
    assert.match(q, /JOIN warehouse_tasks wt ON wt\.id = c\.locked_by_task_id/)
    assert.match(q, /wt\.warehouse_id = \?/)
    assert.match(q, /wt\.deleted_at IS NULL AND wt\.status NOT IN \(\?, \?\)/)
    assert.match(q, /GROUP BY c\.product_id, wt\.id, wt\.task_no ORDER BY c\.product_id, wt\.id/)
    assert.equal(args[2], w)
    const exclude = q.includes('c.locked_by_task_id <> ?') ? args[3] : null
    const limit = q.endsWith('LIMIT ?') ? args.at(-1) : Number(q.match(/LIMIT (\d+)$/)[1])
    return [holders.filter(r => r.w === w && r.taskId !== exclude).slice(0, limit)]
  })
  const result = await detail(7, scope)
  return { data: JSON.parse(JSON.stringify(result)), queries }
}

test('同一仓库同 SKU 的待拣、已齐、无推荐查询次数不随 1/10/100 个任务增长', async () => {
  for (const n of [1, 10, 100]) {
    const rows = Array.from({ length: n }, (_, i) => ({
      taskId: i + 1, itemId: i + 1, productId: 7, warehouseId: 1, status: 2, requiredQty: 3, pickedQty: 0,
    }))
    const box = { containerId: 7, productId: 7, remainingQty: 3, containerType: 1, w: 1, lockedByTaskId: null }
    const free = await readSkuPool(rows, [box], [], [1])
    assert.equal(free.queries.length, 3)
    assert.equal(free.data.lines.length, n)
    assert.ok(free.data.lines.every(l => l.suggestions[0].containerId === 7 && l.taskTotalRequired === 9 && l.taskTotalPicked === 3))
    const holders = [1, 2, 3, 4, 5].map(taskId => ({ productId: 7, taskId, taskNo: 'T' + taskId, w: 1, containerCount: 2, quantity: 3.5 }))
    const blocked = await readSkuPool(rows, [], holders, [1])
    assert.equal(blocked.queries.length, 4)
    for (const line of blocked.data.lines) {
      assert.deepEqual(line.blockedByTasks.map(r => r.taskId), holders.map(r => r.taskId).filter(id => id !== line.taskId).slice(0, 3))
      assert.ok(line.blockedByTasks.every(r => r.containerCount === 2 && r.quantity === 3.5))
    }
    const done = await readSkuPool(rows.map(r => ({ ...r, pickedQty: 3 })), [box], [], [1])
    assert.equal(done.queries.length, 2)
    assert.ok(done.data.lines.every(l => !l.remaining && !l.suggestions.length && !l.blockedByTasks.length))
  }
})

test('同 SKU 按仓保留普通箱、返出预锁箱和库位顺序，已齐返出不取箱', async () => {
  const rows = [1, 2, 3, 4, 5, 6].map(taskId => ({
    taskId, itemId: taskId, productId: 7, warehouseId: taskId === 4 ? 2 : 1, status: 2,
    taskType: [2, 3, 5, 6].includes(taskId) ? 'sale_return_out' : 'sale_out',
    requiredQty: 3, pickedQty: taskId === 6 ? 3 : 0,
  }))
  const boxes = [[1, null, 10, 'A'], [1, 1, 11, 'A'], [1, 2, 12, 'A'], [1, 2, 13, 'B'],
    [1, 3, 14, 'A'], [2, null, 20, 'C'], [1, 6, 30, 'D'], [1, 99, 31, 'E']]
    .map(([w, lockedByTaskId, containerId, locationCode]) => ({
      w, lockedByTaskId, containerId, locationCode, productId: 7, remainingQty: 3, containerType: 1,
    }))
  const { data, queries } = await readSkuPool(rows, boxes, [], [1, 2])
  assert.equal(queries.length, 6)
  assert.deepEqual(data.lines.map(l => l.taskId), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(data.lines.map(l => l.suggestions.map(s => s.containerId)), [[10], [12, 13], [14], [20], [], []])
  assert.ok(data.lines[1].suggestions.every(s => s.recommended && !s.locked))
  assert.deepEqual(data.lines[1].locationSummaries.map(s => s.locationCode), ['A', 'B'])
})
