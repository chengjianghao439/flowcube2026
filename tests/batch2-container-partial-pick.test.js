'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const unitConversion = require('../backend/src/utils/unitConversion')

const ROOT = path.resolve(__dirname, '..')

function loadContainerEngine({ allowDecimal = true } = {}) {
  const sandbox = {
    module: { exports: {} },
    exports: {},
    console,
    Date,
    Number,
    String,
    Array,
    Map,
    Set,
    Math,
    JSON,
    Object,
    Promise,
    Error,
    require(name) {
      if (name === '../utils/AppError') return AppError
      if (name === '../utils/unitConversion') return unitConversion
      if (name === '../utils/qtyPrecision') {
        return {
          assertQtyPrecision: async (_conn, rows) => {
            for (const r of rows) {
              if (!allowDecimal && !Number.isInteger(Number(r.qty))) {
                throw new AppError('必须为整数', 400, 'QTY_INTEGER_REQUIRED')
              }
            }
          },
          assertQtyScale: () => {},
        }
      }
      if (name === '../utils/codeGenerator') {
        return {
          generateDailyCode: async (_conn, prefix) => `${prefix}202612070001`,
          generateContainerCode: async (_conn, prefix) => `${prefix}202612070001`,
          generateCode: async (_conn, prefix) => `${prefix}202612070001`,
        }
      }
      if (name === '../utils/backendTime') {
        return { beijingTodayYmd: () => '2026-12-07' }
      }
      if (name === './inventoryEngine') {
        return { MOVE_TYPE: { CONTAINER_SPLIT: 'CONTAINER_SPLIT' } }
      }
      return {}
    },
  }
  sandbox.exports = sandbox.module.exports
  const src = fs.readFileSync(path.join(ROOT, 'backend/src/engine/containerEngine.js'), 'utf8')
  vm.runInNewContext(src, sandbox)
  return sandbox.module.exports
}

function makeMockConn(sourceRow, { stockAfter = 100 } = {}) {
  const calls = []
  let nextInsertId = 500
  const conn = {
    calls,
    async query(sql, params = []) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params })
      if (sql.includes('INSERT IGNORE INTO inventory_stock')) return [{ affectedRows: 1 }]
      if (sql.includes('FROM inventory_stock') && sql.includes('FOR UPDATE')) return [[{ id: 1, quantity: stockAfter }]]
      if (sql.includes('FROM inventory_containers') && sql.includes('FOR UPDATE')) {
        return [sourceRow ? [{ ...sourceRow }] : []]
      }
      if (sql.includes('INSERT INTO inventory_containers')) {
        nextInsertId += 1
        return [{ insertId: nextInsertId }]
      }
      if (sql.includes('SUM(remaining_qty)')) return [[{ total: stockAfter }]]
      if (sql.includes('UPDATE inventory_stock SET quantity')) return [{ affectedRows: 1 }]
      if (sql.includes('UPDATE inventory_containers')) return [{ affectedRows: 1 }]
      if (sql.includes('INSERT INTO inventory_logs')) return [{ insertId: 900 }]
      return [[]]
    },
  }
  return conn
}

test('普通大箱散拣（container_type=1 且 qty < remaining_qty）：即时扣原箱且不锁原箱，拆出锁定给本任务的新 I 码并守恒总库存', async () => {
  const engine = loadContainerEngine()
  const conn = makeMockConn({
    id: 101,
    barcode: 'I-BIG-100',
    container_type: 1,
    remaining_qty: 100,
    status: 1,
    unit: '个',
    is_mixed_batch: 0,
    batch_no: 'B2026',
    mfg_date: '2026-01-01',
    exp_date: '2027-01-01',
    product_id: 10,
    warehouse_id: 2,
    locked_by_task_id: null,
  }, { stockAfter: 100 })

  const res = await engine.extractContainerToTask(conn, {
    taskId: 88,
    sourceContainerId: 101,
    productId: 10,
    warehouseId: 2,
    qty: 3,
    allowedContainerTypes: [1],
    sourceRefType: 'container_partial_pick',
    operatorId: 7,
    operatorName: '拣货员',
  })

  assert.equal(res.sourceId, 101)
  assert.equal(res.sourceBarcode, 'I-BIG-100')
  assert.equal(res.sourceRemainingAfter, 97)
  assert.equal(res.sourceRefType, 'container_partial_pick')
  assert.equal(res.containerId, 501)
  assert.match(res.barcode, /^I/)

  // 锁序：维度锁（inventory_stock FOR UPDATE）先于容器锁（inventory_containers FOR UPDATE）
  const dimIdx = conn.calls.findIndex((c) => c.sql.includes('FROM inventory_stock') && c.sql.includes('FOR UPDATE'))
  const containerIdx = conn.calls.findIndex((c) => c.sql.includes('FROM inventory_containers') && c.sql.includes('FOR UPDATE'))
  assert.ok(dimIdx >= 0 && containerIdx > dimIdx, '必须先取库存维度锁再锁来源容器')

  // 原大箱扣减为 97、保持 ACTIVE(1)，且从未对原大箱设置 locked_by_task_id
  const updateSrc = conn.calls.find((c) => c.sql.startsWith('UPDATE inventory_containers SET remaining_qty = ?, status = ? WHERE id = ?'))
  assert.deepEqual(Array.from(updateSrc.params), [97, 1, 101])
  const lockNew = conn.calls.find((c) => c.sql.startsWith('UPDATE inventory_containers SET locked_by_task_id = ?'))
  assert.deepEqual(Array.from(lockNew.params), [88, 501], '只能锁定拆出的新取货码，不得锁定原大箱')

  // 刷新了库存缓存并写了双边拆分日志
  assert.ok(conn.calls.some((c) => c.sql.includes('SUM(remaining_qty)')))
  assert.ok(conn.calls.some((c) => c.sql.includes('inventory_stock') && c.sql.includes('quantity')))
  assert.equal(conn.calls.filter((c) => c.sql.includes('INSERT INTO inventory_logs')).length, 2)
})

test('普通大箱已锁定或整箱全量取货：分别拒绝拆码，保持既有规则边界', async () => {
  const engine = loadContainerEngine()

  const lockedConn = makeMockConn({
    id: 102, barcode: 'I-LOCKED', container_type: 1, remaining_qty: 50, status: 1,
    unit: '个', is_mixed_batch: 0, product_id: 10, warehouse_id: 2, locked_by_task_id: 99,
  })
  await assert.rejects(
    engine.extractContainerToTask(lockedConn, {
      taskId: 88, sourceContainerId: 102, productId: 10, warehouseId: 2, qty: 3,
    }),
    (e) => e.statusCode === 409 && e.message.includes('已被任务锁定'),
  )

  const fullConn = makeMockConn({
    id: 103, barcode: 'I-FULL', container_type: 1, remaining_qty: 10, status: 1,
    unit: '个', is_mixed_batch: 0, product_id: 10, warehouse_id: 2, locked_by_task_id: null,
  })
  await assert.rejects(
    engine.extractContainerToTask(fullConn, {
      taskId: 88, sourceContainerId: 103, productId: 10, warehouseId: 2, qty: 10,
    }),
    (e) => e.statusCode === 400 && e.code === 'WHOLE_CONTAINER_EXTRACT_NOT_NEEDED',
  )
})

test('塑料盒取货包装函数（extractFromPlasticBoxToTask）支持整盒取空转 EMPTY 且保持 plastic_box_pick 来源', async () => {
  const engine = loadContainerEngine()
  const conn = makeMockConn({
    id: 201, barcode: 'B00001', container_type: 2, remaining_qty: 5, status: 1,
    unit: '个', is_mixed_batch: 1, batch_no: 'OLD', exp_date: '2027-01-01',
    product_id: 10, warehouse_id: 2, locked_by_task_id: null,
  }, { stockAfter: 5 })

  const res = await engine.extractFromPlasticBoxToTask(conn, {
    taskId: 77, boxContainerId: 201, productId: 10, warehouseId: 2, qty: 5,
  })
  assert.equal(res.boxRemainingAfter, 0)
  assert.equal(res.sourceRefType, 'plastic_box_pick')
  assert.equal(res.mixedBatch, true)
  const updateBox = conn.calls.find((c) => c.sql.startsWith('UPDATE inventory_containers SET remaining_qty = ?, status = ? WHERE id = ?'))
  assert.deepEqual(Array.from(updateBox.params), [0, 2, 201])
})

test('契约守卫：扫码拣货与取货标签补打同时覆盖 plastic_box_pick 和 container_partial_pick', () => {
  const scanSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/scan-logs/scan-logs.service.js'), 'utf8')
  const pickStrategySrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/strategies/pick-strategies.js'), 'utf8')
  assert.ok(scanSrc.includes('extractContainerToTask('), 'scan-logs.service.js 应调用泛化取货函数 extractContainerToTask')
  assert.ok(scanSrc.includes('resolvePickStrategy('), 'scan-logs.service.js 应委托 resolvePickStrategy 决策拣货模式')
  assert.ok(pickStrategySrc.includes('container_partial_pick'), 'pick-strategies.js 应为普通大箱散拣写入 container_partial_pick')
  assert.ok(scanSrc.includes('CONTAINER_EXTRACT_LOCK_RETRY'), '锁后发现余量变化且未持维度锁时必须 409 重试，严禁逆序加锁')

  const labelVarsSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/print-jobs/labelVariables.js'), 'utf8')
  assert.ok(labelVarsSrc.includes("'container_partial_pick'"), 'labelVariables.js 取货标签变量读取须同时覆盖 container_partial_pick')

  const labelCmdSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/print-jobs/print-jobs.label-command.js'), 'utf8')
  assert.ok(labelCmdSrc.includes("'container_partial_pick'"), 'print-jobs.label-command.js 补打分流须同时覆盖 container_partial_pick')
})
