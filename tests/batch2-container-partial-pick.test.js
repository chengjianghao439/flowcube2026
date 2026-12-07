'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const AppError = require('../backend/src/utils/AppError')
const unitConversion = require('../backend/src/utils/unitConversion')
const qtyPrecision = require('../backend/src/utils/qtyPrecision')
const {
  PICK_STRATEGY,
  peekRequiresDimensionLock,
  resolvePickStrategy,
  assertWholeCaseNotPartialPick,
} = require('../backend/src/modules/warehouse-tasks/strategies/pick-strategies')

const ROOT = path.resolve(__dirname, '..')

function loadContainerEngine() {
  const filename = path.join(ROOT, 'backend/src/engine/containerEngine.js')
  const src = fs.readFileSync(filename, 'utf8')
  const mod = { exports: {} }
  const fakeInventoryEngine = { MOVE_TYPE: { CONTAINER_SPLIT: 11 } }
  const mocks = {
    '../utils/AppError': AppError,
    '../utils/qtyPrecision': qtyPrecision,
    '../utils/unitConversion': unitConversion,
    '../utils/logger': { warn: () => {}, info: () => {}, error: () => {} },
    '../utils/expectedStock': { getExpectedForPair: async () => 0, lockExpectedPurchaseOrders: async () => [] },
    '../utils/codeGenerator': {
      generateContainerCode: async (_conn, prefix = 'I') => `${prefix}202612079999`,
      generateContainerCodes: async (_conn, prefix = 'I', count = 1) => Array.from({ length: count }, (_, i) => `${prefix}20261207999${i}`),
    },
    './inventoryEngine': fakeInventoryEngine,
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
      console,
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Set,
      Map,
      Error,
      Promise,
    },
    { filename },
  )
  return mod.exports
}

function buildMockConn(sourceRow) {
  const calls = []
  let activeTotal = Number(sourceRow.remaining_qty)
  let nextInsertId = 9001

  return {
    calls,
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      calls.push({ sql: normalized, params: Array.from(params) })

      if (normalized.includes('FROM product_items') && normalized.includes('allow_decimal_qty')) {
        return [[{ id: sourceRow.product_id, name: '热销商品A', allow_decimal_qty: 0 }]]
      }
      if (normalized.startsWith('INSERT INTO inventory_stock')) {
        return [{ affectedRows: 1 }]
      }
      if (normalized.includes('FROM inventory_stock') && normalized.includes('FOR UPDATE')) {
        return [[{ product_id: sourceRow.product_id, warehouse_id: sourceRow.warehouse_id, quantity: activeTotal }]]
      }
      if (normalized.includes('SUM(remaining_qty)') && normalized.includes('FROM inventory_containers')) {
        return [[{ total: activeTotal }]]
      }
      if (normalized.includes('FROM inventory_containers') && normalized.includes('FOR UPDATE')) {
        return [[{ ...sourceRow }]]
      }
      if (normalized.startsWith('INSERT INTO inventory_containers')) {
        const insertId = nextInsertId++
        return [{ insertId, affectedRows: 1 }]
      }
      if (normalized.startsWith('UPDATE inventory_containers SET remaining_qty = ?, status = ? WHERE id = ?')) {
        sourceRow.remaining_qty = Number(params[0])
        sourceRow.status = Number(params[1])
        return [{ affectedRows: 1 }]
      }
      if (normalized.startsWith('UPDATE inventory_containers SET locked_by_task_id = ?, locked_at = NOW() WHERE id = ?')) {
        return [{ affectedRows: 1 }]
      }
      if (normalized.includes('SUM(remaining_qty)') && normalized.includes('FROM inventory_containers')) {
        return [[{ total_qty: activeTotal, total: activeTotal }]]
      }
      if (normalized.startsWith('UPDATE inventory_stock') && normalized.includes('quantity')) {
        return [{ affectedRows: 1 }]
      }
      if (normalized.startsWith('INSERT INTO inventory_logs')) {
        return [{ insertId: 7001, affectedRows: 1 }]
      }
      throw new Error(`Unexpected SQL: ${normalized}`)
    },
  }
}

test('仓库规则：普通大箱严禁直接散拣，必须拦截并引导先拆箱或补入塑料盒', () => {
  const saleTask = { task_type: 'sale_out' }
  const wholeCase = { id: 101, barcode: 'I202612070001', container_type: 1, remaining_qty: 100 }

  // 散拣（qty < remaining_qty）：严禁直接扫普通大箱
  const partial = resolvePickStrategy({ taskRow: saleTask, containerRow: wholeCase, qty: 2 })
  assert.equal(partial.kind, PICK_STRATEGY.FORBID_WHOLE_CASE_PARTIAL)
  assert.equal(partial.isForbidden, true)
  assert.equal(partial.isExtract, false)
  assert.throws(
    () => assertWholeCaseNotPartialPick(wholeCase, 2),
    (e) => e.statusCode === 400
      && e.code === 'WHOLE_CASE_PARTIAL_PICK_FORBIDDEN'
      && e.message.includes('普通大箱不可直接散拣')
      && e.message.includes('塑料盒'),
  )

  // 整箱拿走（qty === remaining_qty）：正常走整箱锁定
  const full = resolvePickStrategy({ taskRow: saleTask, containerRow: wholeCase, qty: 100 })
  assert.equal(full.kind, PICK_STRATEGY.LOCK_WHOLE_CONTAINER)
  assert.equal(full.isForbidden, false)

  // 普通大箱不再触发拆零维度锁预取；仅塑料盒与返货出库需要
  assert.equal(peekRequiresDimensionLock({ taskRow: saleTask, peekRow: { container_type: 1 } }), false)
  assert.equal(peekRequiresDimensionLock({ taskRow: saleTask, peekRow: { container_type: 2 } }), true)
})

test('塑料盒（container_type=2）照常支持即时扣盒拆出取货码且拒绝普通大箱混入', async () => {
  const engine = loadContainerEngine()

  // 普通大箱试图调用塑料盒拆取函数必须被拒绝
  const wholeCaseConn = buildMockConn({
    id: 101, barcode: 'I001', container_type: 1, remaining_qty: 100,
    status: 1, unit: '个', is_mixed_batch: 0, batch_no: 'B1', mfg_date: null, exp_date: null,
    product_id: 10, warehouse_id: 2, locked_by_task_id: null,
  })
  await assert.rejects(
    engine.extractFromPlasticBoxToTask(wholeCaseConn, {
      taskId: 77, boxContainerId: 101, productId: 10, warehouseId: 2, qty: 2,
    }),
    (e) => e.statusCode === 404 && e.message.includes('塑料盒不存在'),
  )

  // 塑料盒部分/全量取货照常可用，且保持塑料盒不锁定、总库存守恒
  const boxRow = {
    id: 201, barcode: 'B202612070001', container_type: 2, remaining_qty: 5,
    status: 1, unit: '个', is_mixed_batch: 1, batch_no: null, mfg_date: null, exp_date: null,
    product_id: 10, warehouse_id: 2, locked_by_task_id: null,
  }
  const conn = buildMockConn(boxRow)
  const res = await engine.extractFromPlasticBoxToTask(conn, {
    taskId: 77, boxContainerId: 201, productId: 10, warehouseId: 2, qty: 5,
  })
  assert.equal(res.boxRemainingAfter, 0)
  assert.equal(res.mixedBatch, true)
  const updateBox = conn.calls.find((c) => c.sql.startsWith('UPDATE inventory_containers SET remaining_qty = ?, status = ? WHERE id = ?'))
  assert.deepEqual(Array.from(updateBox.params), [0, 2, 201])
})

test('契约守卫：严禁普通大箱直接散拣，仅塑料盒走拆零取货与取货标签补打', () => {
  const scanSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/scan-logs/scan-logs.service.js'), 'utf8')
  const pickStrategySrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/strategies/pick-strategies.js'), 'utf8')
  assert.ok(scanSrc.includes('extractFromPlasticBoxToTask('), 'scan-logs.service.js 应仅对塑料盒调用 extractFromPlasticBoxToTask')
  assert.ok(scanSrc.includes('FORBID_WHOLE_CASE_PARTIAL'), 'scan-logs.service.js 必须拦下普通大箱直接散拣')
  assert.ok(pickStrategySrc.includes('WHOLE_CASE_PARTIAL_PICK_FORBIDDEN'), 'pick-strategies.js 必须显式抛出 WHOLE_CASE_PARTIAL_PICK_FORBIDDEN')

  const labelVarsSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/print-jobs/labelVariables.js'), 'utf8')
  assert.ok(labelVarsSrc.includes("d.source_ref_type = 'plastic_box_pick'"), 'labelVariables.js 取货标签来源应严格为 plastic_box_pick')

  const labelCmdSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/print-jobs/print-jobs.label-command.js'), 'utf8')
  assert.ok(labelCmdSrc.includes("=== 'plastic_box_pick'"), 'print-jobs.label-command.js 补打分流应严格识别 plastic_box_pick')
})
