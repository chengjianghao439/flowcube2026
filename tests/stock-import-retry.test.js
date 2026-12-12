'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')

const importDir = path.resolve(__dirname, '../backend/src/modules/import')
const options = { fileBuffer: Buffer.from('fixture stock A and B'), originalName: 'opening.csv', operator: { userId: 11 }, scopeWarehouseIds: [1], requestKey: 'fixture-key' }
const batchRows = [['code', 'warehouse', 'qty'], ['A', 1, 10], ['B', 1, 7]]

function fixture({ inputRows = batchRows, failSecondConnection = true, rejectFirstStage = false, initialA = 0 } = {}) {
  const stock = new Map([['A', initialA], ['B', 0]])
  const products = new Map([['A', 11], ['B', 12]])
  const runs = new Map(), rows = new Map(), staged = [], targets = new Map()
  let batches = 0, failNext = false, stageAttempts = 0, initBatch = null
  const batchKey = (userId, requestKey) => JSON.stringify([userId, requestKey])
  const rowKey = (batchId, index) => JSON.stringify([batchId, index])
  async function query(sql, values = []) {
    const normalized = sql.replace(/\s+/g, ' ').trim()
    if (normalized.startsWith('INSERT INTO inventory_import_batches')) return [{ insertId: ++batches }]
    if (normalized.startsWith('SELECT batch_id')) return [runs.has(batchKey(...values)) ? [runs.get(batchKey(...values))] : []]
    if (normalized.startsWith('INSERT INTO inventory_stock_import_runs')) {
      const [userId, requestKey, batchId, hash, warehouses, rowTotal] = values
      runs.set(batchKey(userId, requestKey), { batch_id: batchId, body_sha256: hash, warehouse_ids: JSON.parse(warehouses), total_rows: rowTotal })
      return [{ affectedRows: 1 }]
    }
    if (normalized.startsWith('SELECT row_index, applied')) return [[...rows.values()].filter(r => r.batch_id === values[0])]
    if (normalized.startsWith('SELECT id, code, name, unit FROM product_items')) {
      const code = values[0]
      return [products.has(code) ? [{ id: products.get(code), code, name: code, unit: '件' }] : []]
    }
    if (normalized.startsWith('SET TRANSACTION ISOLATION LEVEL')) return [[]]
    if (normalized.startsWith('SELECT 1 FROM inventory_stock_import_rows')) {
      const [batchId, productId, warehouseId, index] = values
      return [[...rows.values()].filter(row => row.batch_id === batchId && row.productId === productId && row.warehouseId === warehouseId && row.row_index > index && row.applied)]
    }
    if (normalized.startsWith('SELECT id, name FROM inventory_warehouses')) return [[{ id: 1, name: '测试仓' }]]
    if (normalized.startsWith('SELECT id, mode, status FROM stock_init_batches')) {
      assert.equal(values[0], 'INIT-1-1')
      assert.match(normalized, /FOR UPDATE$/)
      return [initBatch ? [initBatch] : []]
    }
    if (normalized.startsWith('INSERT INTO stock_init_batches')) {
      assert.equal(values[0], 'INIT-1-1')
      assert.equal(values[1], 1)
      this.batch = { id: 42, mode: values[3], status: 1 }
      return [{ insertId: this.batch.id }]
    }
    if (normalized.startsWith('INSERT INTO stock_init_items')) {
      if (++stageAttempts === 1 && rejectFirstStage) throw Error('first stage transient failure')
      const [batchId, rowIndex, productId, code, , , bookQty, targetQty] = values
      assert.equal(batchId, (this.batch || initBatch).id)
      assert.equal(productId, products.get(code))
      this.item = { rowIndex, code, bookQty, targetQty }
      return [{ affectedRows: 1 }]
    }
    if (normalized.startsWith('SELECT applied FROM inventory_stock_import_rows')) {
      const row = rows.get(rowKey(...values))
      return [row ? [row] : []]
    }
    if (normalized.startsWith('INSERT INTO inventory_stock_import_rows')) {
      const [batchId, index, message] = values
      const key = rowKey(batchId, index)
      if (message?.length > 500) throw Error('fixture error summary exceeds VARCHAR capacity')
      if (!rows.has(key)) rows.set(key, { batch_id: batchId, row_index: index, applied: 0, error_message: message || null })
      else if (message && !rows.get(key).applied) rows.get(key).error_message = message
      return [{ affectedRows: 1 }]
    }
    if (normalized.startsWith('UPDATE inventory_stock_import_rows')) {
      const [batchId, index] = values.length === 2 ? values : values.slice(2)
      const row = rows.get(rowKey(batchId, index))
      if (values.length === 4) [row.productId, row.warehouseId] = values
      row.applied = 1
      row.error_message = null
      return [{ affectedRows: 1 }]
    }
    if (normalized.startsWith('UPDATE inventory_import_batches')) return [{ affectedRows: 1 }]
    assert.fail(normalized)
  }
  const pool = {
    query,
    async getConnection() {
      if (failNext) { failNext = false; throw Error('fixture second row connection unavailable') }
      return {
        query,
        async beginTransaction() {},
        async rollback() {},
        async commit() {
          if (this.batch) initBatch = this.batch
          if (!this.item) return
          staged.push(this.item)
          targets.set(this.item.code, this.item.targetQty)
          if (failSecondConnection && staged.length === 1) failNext = true
        },
        release() {},
      }
    },
  }
  const mocks = {
    'node:crypto': crypto,
    '../../config/db': { pool },
    '../../utils/AppError': AppError,
    './importBudget': { parseBudgetedRows: async () => inputRows },
    '../../utils/qtyPrecision': { assertQtyPrecision: async () => {} },
    '../../utils/unitConversion': require('../backend/src/utils/unitConversion'),
    '../../engine/containerEngine': {
      async getStockProjection(_connection, { productId, warehouseId, lock }) {
        assert.equal(warehouseId, 1)
        assert.equal(lock, false)
        const [code] = Array.from(products).find(([, id]) => id === productId)
        return { quantity: stock.get(code) }
      },
    },
  }

  function load(name) {
    const file = path.join(importDir, name)
    const module = { exports: {} }
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
      module, Buffer, require: id => {
        if (id === './stockImportBatches' || id === './import.stock-init') return load(id.slice(2) + '.js')
        return mocks[id] ?? {}
      },
    }, { filename: file })
    return module.exports
  }
  return { service: load('import.service.js'), stock, staged, targets, batches: () => batches, setBatchStatus(status) { initBatch.status = status } }
}

test('同一文件同键续传只暂存未完成行，已提交的行不会覆盖期间的正常出库', async () => {
  const { service, stock, staged, targets, batches } = fixture({ initialA: 10 })
  await assert.rejects(service.importStock(options), /second row connection unavailable/)
  assert.equal(stock.get('A'), 10)
  assert.equal(stock.get('B'), 0)
  assert.equal(targets.get('A'), 10)
  assert.equal(targets.has('B'), false)
  // 核实前的独立库存变动不允许被 ERP 续传覆盖，首行也不可重取快照。
  stock.set('A', 8)
  const retry = await service.importStock(options)
  assert.equal(retry.data.batchId, 1)
  assert.equal(retry.data.success, 2)
  assert.equal(stock.get('A'), 8)
  assert.equal(stock.get('B'), 0)
  assert.equal(targets.get('B'), 7)
  assert.deepEqual(staged, [
    { rowIndex: 0, code: 'A', bookQty: 10, targetQty: 10 },
    { rowIndex: 1, code: 'B', bookQty: 0, targetQty: 7 },
  ])
  const replay = await service.importStock(options)
  assert.equal(replay.data.success, 2)
  assert.equal(staged.length, 2)
  assert.equal(stock.get('A'), 8)
  assert.equal(batches(), 1)
})

for (const status of [2, 3, 4, 5, 6]) {
  test(`期初批次已离开待核实状态（${status}），续传不能追加明细或将失败行标为成功`, async () => {
    const { service, stock, staged, setBatchStatus } = fixture()
    await assert.rejects(service.importStock(options), /second row connection unavailable/)
    setBatchStatus(status)
    stock.set('A', 8)
    for (let attempt = 0; attempt < 2; attempt++) {
      const { data } = await service.importStock(options)
      assert.equal(data.success, 1)
      assert.equal(data.totalRows, 2)
      assert.equal(data.errors.length, 1)
      assert.match(data.errors[0], /第3行.*仅将失败行另存为新文件/)
      assert.equal(data.pendingInitBatches.length, 0)
      assert.equal(staged.length, 1)
      assert.equal(stock.get('A'), 8)
      assert.equal(stock.get('B'), 0)
    }
  })
}

test('部分成功后可查询进度；同键换文件或权限缩小时拒绝恢复及回放', async () => {
  const { service, stock, staged, targets } = fixture()
  await assert.rejects(service.importStock(options), /second row connection unavailable/)
  const status = await service.getStockImportStatus(options)
  assert.equal(status.success, 1)
  assert.equal(status.totalRows, 2)
  assert.equal(status.batchId, 1)
  await assert.rejects(service.importStock({ ...options, fileBuffer: Buffer.from('other') }), { code: 'STOCK_IMPORT_CONTENT_CHANGED' })
  await assert.rejects(service.getStockImportStatus({ ...options, scopeWarehouseIds: [] }), { code: 'WAREHOUSE_SCOPE_DENIED' })
  await assert.rejects(service.importStock({ ...options, scopeWarehouseIds: [] }), { code: 'WAREHOUSE_SCOPE_DENIED' })
  assert.equal(stock.get('A'), 0)
  assert.equal(stock.get('B'), 0)
  assert.equal(targets.get('A'), 10)
  assert.equal(targets.has('B'), false)
  assert.equal(staged.length, 1)
})


test('补跑较早的同商品同仓行时，保留较晚行已经提交的库存目标', async () => {
  const { service, stock, staged, targets } = fixture({
    inputRows: [batchRows[0], ['A', 1, 10], ['A', 1, 15]],
    failSecondConnection: false,
    rejectFirstStage: true,
  })
  const first = await service.importStock(options)
  assert.equal(first.data.success, 1)
  assert.equal(targets.get('A'), 15)
  assert.equal(stock.get('A'), 0)
  const retry = await service.importStock(options)
  assert.equal(retry.data.success, 2)
  assert.equal(targets.get('A'), 15)
  assert.equal(stock.get('A'), 0)
  assert.equal(staged.length, 1)
})

test('超长编码的可读失败摘要有界，后续合法行仍生成待核明细', async () => {
  const { service, stock, targets } = fixture({
    inputRows: [batchRows[0], ['x'.repeat(1800), 1, 10], batchRows[2]],
    failSecondConnection: false,
  })
  const result = await service.importStock(options)
  assert.equal(result.data.success, 1)
  assert.equal(targets.get('B'), 7)
  assert.equal(stock.get('B'), 0)
  assert.equal(result.data.errors.length, 1)
  assert.match(result.data.errors[0], /第2行/)
  assert(result.data.errors[0].length <= 500)
})
