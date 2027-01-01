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

function fixture({ inputRows = batchRows, failSecondConnection = true, rejectFirstStage = false, initialA = 0, available = () => true } = {}) {
  const warehouseReads = []
  const stock = new Map([['A', initialA], ['B', 0]])
  const products = new Map([['A', 11], ['B', 12], ['0001', 13], ['1', 14], ['false', 15], ['0', 16]])
  const runs = new Map(), rows = new Map(), staged = [], targets = new Map()
  let batches = 0, failNext = false, stageAttempts = 0, initBatch = null, interruptClaim = false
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
    if (normalized.startsWith('UPDATE inventory_stock_import_runs')) {
      const [total, batchId] = values
      const run = [...runs.values()].find(r => r.batch_id === batchId)
      run.total_rows = total
      return [{ affectedRows: 1 }]
    }
    if (normalized.startsWith('UPDATE inventory_stock_import_rows SET error_message=NULL')) {
      const [batchId, indices] = values
      for (const index of indices) {
        const row = rows.get(rowKey(batchId, index))
        if (row && !row.applied) row.error_message = null
      }
      return [{ affectedRows: 1 }]
    }
    if (normalized.startsWith('SELECT row_index, applied')) return [[...rows.values()].filter(r => r.batch_id === values[0])]
    if (normalized.startsWith('SELECT id, code, name, unit FROM product_items')) {
      const code = values[0]
      return [products.has(code) ? [{ id: products.get(code), code, name: code, unit: '件' }] : []]
    }
    if (normalized.startsWith('SET TRANSACTION ISOLATION LEVEL')) return [[]]
    if (normalized.startsWith('SELECT 1 FROM inventory_stock_import_rows')) {
      const [batchId, productId, warehouseId, index, split, extra] = values
      return [[...rows.values()].filter(row =>
        row.batch_id === batchId && row.productId === productId && row.warehouseId === warehouseId &&
        ((row.row_index >= index && row.row_index < split) || row.row_index >= extra) && row.applied)]
    }
    if (normalized.startsWith('SELECT id, name FROM inventory_warehouses')) {
      warehouseReads.push(normalized)
      assert.equal(values[0], 1)
      return [available() ? [{ id: 1, name: '测试仓' }] : []]
    }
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
      if (interruptClaim) { interruptClaim = false; failNext = true }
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
    '../../utils/readSnapshot': require('../backend/src/utils/readSnapshot'),
    './stock-init-versions': require('../backend/src/modules/import/stock-init-versions'),
    './stock-init-evidence': require('../backend/src/modules/import/stock-init-evidence'),
    './importBudget': { parseBudgetedRows: async () => inputRows },
    '../../utils/qtyPrecision': { assertQtyPrecision: async () => {} },
    '../../utils/unitConversion': require('../backend/src/utils/unitConversion'),
    '../../engine/containerEngine': {
      CONTAINER_STATUS: { ACTIVE: 1 },
      async getStockProjection(_connection, { productId, warehouseId, lock }) {
        assert.equal(warehouseId, 1)
        assert.equal(lock, false)
        const [code] = Array.from(products).find(([, id]) => id === productId)
        return { quantity: stock.get(code) }
      },
    },
  }

  function load(name, overrides = {}) {
    const file = path.join(importDir, name)
    const module = { exports: {} }
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
      module, Buffer, require: id => {
        if (id === './stockImportBatches' || id === './import.stock-init') return load(id.slice(2) + '.js')
        return overrides[id] ?? mocks[id] ?? {}
      },
    }, { filename: file })
    return module.exports
  }
  return {
    service: load('import.service.js'), stock, staged, targets, batches: () => batches, warehouseReads,
    setRunScope(value) { Array.from(runs.values())[0].warehouse_ids = value },
    interruptAfterClaim() { interruptClaim = true },
    setBatchStatus(status) { initBatch.status = status },
    loadInit: overrides => load('import.stock-init.js', overrides),
  }
}

test('续传逐行锁读未删除且启用的仓库，已成功行和同键回放无需重新校验', async () => {
  let active = true
  const { service, warehouseReads, staged } = fixture({ available: () => active })
  await assert.rejects(service.importStock(options), /second row connection unavailable/)
  active = false
  const { data } = await service.importStock(options)
  assert.equal(data.success, 1)
  assert.match(data.errors[0], /第3行.*仓库 1 不存在或已停用/)
  assert.deepEqual(staged.map(row => row.code), ['A'])
  active = true
  assert.equal((await service.importStock(options)).data.success, 2)
  active = false
  assert.equal((await service.importStock(options)).data.success, 2)
  assert.deepEqual(staged.map(row => row.code), ['A', 'B'])
  assert.equal(warehouseReads.length, 3)
  for (const sql of warehouseReads) assert.match(sql, /WHERE id=\? AND deleted_at IS NULL AND is_active=1 FOR SHARE$/)
})

const context = { requestKey: 'init-test', scopeWarehouseIds: [8], pdaWarehouseId: 8 }
const operator = options.operator
const warehouseScope = require('../backend/src/utils/warehouseScope')

function initFixture(status, { deleted = true, replay = false, round = 0 } = {}) {
  const events = []
  const receipt = { batchId: 21, applied: true }
  const batch = { id: 21, warehouse_id: 8, status, approval_round: round }
  const items = [{ id: 12, batch_id: 21, product_id: 11, status: 2, verified_qty: 0, zero_confirmed: 1, verified_snapshot_json: '[]' }]
  const { initReviewVersions } = require('../backend/src/modules/import/stock-init-versions')
  const review = { ...context, expectedReviewVersion: initReviewVersions([batch], items, []).get(21) }
  const conn = {
    beginTransaction: async () => events.push('begin'),
    commit: async () => events.push('commit'),
    rollback: async () => events.push('rollback'),
    release: () => events.push('release'),
    async query(sql, params) {
      if (sql.includes('FROM inventory_warehouses')) {
        assert.match(sql, /WHERE id=\? AND deleted_at IS NULL$/)
        assert.equal(params[0], 8)
        events.push('warehouse')
        return [deleted ? [] : [{ id: 8, is_active: 0 }]]
      }
      if (sql.includes('SELECT s.*, i.product_id FROM stock_init_scans')) {
        assert.match(sql, /i.id=s.item_id AND i.batch_id=s.batch_id/)
        assert.match(sql, /WHERE s.batch_id=\? AND s.entry_type='new_container'/)
        assert.deepEqual([...params], [21])
        return [[]]
      }
      if (sql.startsWith('SELECT * FROM stock_init_items') || sql.startsWith('SELECT * FROM stock_init_scans')) {
        assert.match(sql, /WHERE batch_id = \? ORDER BY id ASC FOR UPDATE$/)
        assert.deepEqual([...params], [21])
        return sql.includes('stock_init_items') ? [items] : [[]]
      }
      if (!deleted && /FROM (stock_init_scans|inventory_containers)/.test(sql)) return [[]]
      assert.fail(sql)
    },
  }
  const init = fixture().loadInit({
    '../../config/db': { pool: { getConnection: async () => conn } },
    '../../engine/containerEngine': { CONTAINER_STATUS: { ACTIVE: 1 } },
    '../../utils/warehouseScope': warehouseScope,
    '../../utils/statusTransition': {
      async lockStatusRow(c, { table, id }) {
        assert.equal(c, conn)
        assert.equal(table, 'stock_init_batches')
        assert.equal(id, 21)
        events.push('lock')
        return batch
      },
      async compareAndSetStatus(c, { toStatus }) {
        assert.equal(c, conn)
        events.push('status-' + toStatus)
      },
    },
    '../../utils/operationRequest': {
      async beginResourceOperationRequest(c) {
        assert.equal(c, conn)
        events.push('receipt')
        return { replay, responseData: receipt }
      },
    },
  })
  return { init, events, receipt, review }
}

const verify = (s, ctx = context) => s.verifyInitItem(21, 12, {}, operator, ctx)
const complete = (s, ctx = context) => s.completeInitBatch(21, operator, ctx)

test('核实与落账不能绕过稳定请求键，超过存储上限在查回执前拒绝', async () => {
  for (const attempt of [verify, complete]) {
    for (const requestKey of [null, '', '  ', 12, 'x'.repeat(129)]) {
      const { init, events } = initFixture(2, { deleted: false })
      await assert.rejects(attempt(init, { ...context, requestKey }), e => e.statusCode === 400
        && e.code === (typeof requestKey === 'string' && requestKey.trim() ? 'REQUEST_KEY_INVALID' : 'REQUEST_KEY_REQUIRED'))
      assert.deepEqual(events, attempt === complete ? [] : ['begin', 'lock', 'rollback', 'release'])
    }
    const { init, events, receipt } = initFixture(3, { replay: true })
    assert.equal(await attempt(init, { ...context, requestKey: 'v'.repeat(128) }), receipt)
    assert.deepEqual(events, ['begin', 'lock', 'receipt', 'commit', 'release'])
  }
  await assert.rejects(verify(initFixture(2).init, { ...context, pdaWarehouseId: 9, requestKey: null }), e => e.code === 'PDA_WAREHOUSE_MISMATCH')
})

for (const [action, status, attempt, nextStatus] of [
  ['PDA 核实', 1, verify],
  ['PDA 复扫', 2, s => s.confirmInitScanBarcode(21, 14, { barcode: 'BOX' }, context)],
  ['PDA 送审', 2, (s, opts = context) => s.requestInitBatchApproval(21, operator, opts), 5],
  ['ERP 通过', 5, (s, opts = context) => s.approveInitBatch(21, operator, opts), 6],
  ['ERP 驳回', 5, (s, opts = context) => s.rejectInitBatch(21, { reason: '重核' }, operator, opts), 2],
  ['ERP 撤回', 6, (s, opts = context) => s.revokeInitBatchApproval(21, {}, operator, opts), 2],
  ['PDA 落账', 6, complete],
]) {
  test('已删仓期初批次禁止新操作并回滚 · ' + action, async () => {
    const { init, events } = initFixture(status)
    await assert.rejects(attempt(init), e => e.statusCode === 409 && e.code === 'STOCK_INIT_WAREHOUSE_DELETED')
    const keyed = attempt === verify || attempt === complete
    assert.deepEqual(events, ['begin', 'lock', ...(keyed ? ['receipt'] : []), 'warehouse', 'rollback', 'release'])
    if (nextStatus) {
      const inactive = initFixture(status, { deleted: false })
      assert.equal((await attempt(inactive.init, inactive.review)).status, nextStatus)
      assert.deepEqual(inactive.events, ['begin', 'lock', 'warehouse', 'status-' + nextStatus, 'commit', 'release'])
    }
  })
}

test('存量批次的停用仓仍可核实，已删仓保留旧核实与落账回执，并可取消未完成批次', async () => {
  const inactive = initFixture(2, { deleted: false })
  await assert.rejects(verify(inactive.init), e => e.code === 'FORMAL_VERSION_REQUIRED')
  assert.deepEqual(inactive.events, ['begin', 'lock', 'receipt', 'warehouse', 'rollback', 'release'])
  for (const attempt of [verify, complete]) {
    const { init, events, receipt } = initFixture(3, { replay: true })
    assert.equal(await attempt(init), receipt)
    assert.deepEqual(events, ['begin', 'lock', 'receipt', 'commit', 'release'])
  }
  const done = initFixture(3)
  await assert.rejects(complete(done.init), e => e.code === 'STOCK_INIT_APPROVAL_REQUIRED')
  assert.deepEqual(done.events, ['begin', 'lock', 'receipt', 'rollback', 'release'])
  for (const status of [1, 2, 5, 6]) {
    const { init, events, review } = initFixture(status)
    await init.cancelInitBatch(21, [8], review)
    assert.deepEqual(events, ['begin', 'lock', 'status-4', 'commit', 'release'])
  }
})

test('已删仓仍须先验仓域和 PDA 绑定，不可查回异仓回执或取消异仓批次', async () => {
  const { init, events } = initFixture(2, { replay: true })
  await assert.rejects(verify(init, { ...context, pdaWarehouseId: 9 }), e => e.code === 'PDA_WAREHOUSE_MISMATCH')
  await assert.rejects(init.cancelInitBatch(21, [9]), e => e.code === 'WAREHOUSE_SCOPE_DENIED')
  const denied = ['begin', 'lock', 'rollback', 'release']
  assert.deepEqual(events, [...denied, ...denied])
})

test('ERP 与 PDA 期初清单和授权详情批量识别已删仓，停用仓与历史仓名保留', async () => {
  const reads = []
  const tx = []
  const rows = [8, 9, 10, 9].map((id, i) => ({
    id: i + 1, status: 2, warehouse_id: id, warehouse_name: '旧仓' + id, existing_warehouse_id: id === 9 ? null : id,
  }))
  const pool = {
    async getConnection() {
      tx.push('connect')
      return {
        async query(sql, ...params) {
          if (sql.startsWith('SET TRANSACTION') || sql.startsWith('START TRANSACTION')) {
            tx.push(sql)
            return [{}]
          }
          return pool.query(sql, ...params)
        },
        async commit() { tx.push('commit') },
        async rollback() { tx.push('rollback') },
        release() { tx.push('release') },
      }
    },
    async query(sql, params) {
      if (sql.includes('FROM stock_init_batches')) {
        assert.match(sql, /LEFT JOIN inventory_warehouses w ON w\.id = b\.warehouse_id AND w\.deleted_at IS NULL/)
        assert.match(sql, /w\.id AS existing_warehouse_id/)
        assert.doesNotMatch(sql, /w\.is_active/)
        assert.match(sql, /b\.deleted_at IS NULL/)
        if (sql.includes('WHERE b.id = ?')) {
          assert.deepEqual(Array.from(params), [2])
          return [[rows[1]]]
        }
        assert.match(sql, /AND b\.warehouse_id IN \(\?\)/)
        assert.deepEqual(params[0], [8, 9, 10])
        return [rows]
      }
      if (sql.includes('FROM stock_init_items')) {
        assert.match(sql, /i\.batch_id IN \(\?\)/)
        const authorized = rows.filter(b => params[0].includes(b.id))
        reads.push([...new Set(authorized.map(b => b.warehouse_id))])
        return [[]]
      }
      if (sql.includes('FROM stock_init_scans')) return [[]]
      assert.fail(sql)
    },
  }
  const init = fixture().loadInit({ '../../config/db': { pool }, '../../utils/warehouseScope': warehouseScope })
  for (const list of [init.listPendingInitBatches, init.listErpInitBatches]) {
    assert.equal((await list([])).length, 0)
    const batches = await list([8, 9, 10])
    assert.deepEqual(Array.from(batches, r => r.warehouseDeleted), [false, true, false, true])
  }
  const detail = await init.getInitBatchById(2, [9])
  assert.equal(detail.warehouseDeleted, true)
  assert.equal(detail.warehouseName, '旧仓9')
  await assert.rejects(init.getInitBatchById(2, [8]), e => e.code === 'WAREHOUSE_SCOPE_DENIED')
  assert.deepEqual(reads, [[8, 9, 10], [8, 9, 10], [9]])
  const start = ['connect', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY']
  const success = [...start, 'commit', 'release']
  assert.deepEqual(tx, [...success, ...success, ...success, ...start, 'rollback', 'release'])
})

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

test('期初导入逐行报告缺编码和真实行号，空行不占进度，原键重试不重写成功行', async () => {
  const inputRows = [batchRows[0], batchRows[1], , ['', 1, 2], ['NOT-FOUND', 1, 3], ['  ', ' ', ' '], batchRows[2]]
  const { service, staged } = fixture({ inputRows, failSecondConnection: false })
  const first = (await service.importStock(options)).data
  const retry = (await service.importStock(options)).data
  const progress = await service.getStockImportStatus(options)
  for (const result of [first, retry, progress]) {
    assert.equal(result.batchId, first.batchId)
    assert.equal(result.totalRows, 4)
    assert.equal(result.success, 2)
    assert.equal(result.errors.length, 2)
    assert.match(result.errors[0], /^第4行：.*商品编码/)
    assert.match(result.errors[1], /^第5行：.*不存在/)
  }
  assert.deepEqual(staged.map(x => x.code), ['A', 'B'])
})

test('期初导入缺商品编码的行单独提示，空表和全缺编码都不生成批次', async () => {
  for (const [content, reason] of [[['', 1, 9], /第3行.*商品编码/], [[' ', '', ' '], /文件无数据行/]]) {
    const { service, batches } = fixture({ inputRows: [batchRows[0], , content] })
    await assert.rejects(service.importStock(options), reason)
    assert.equal(batches(), 0)
  }
})

test('旧版已跳过无编码行，续传仍复用原批次和成功行，未处理行继续暂存', async () => {
  // 模拟旧解析器的投影。两次上传使用同一份文件字节和同一个请求键。
  const inputRows = batchRows.slice()
  const { service, staged, batches, interruptAfterClaim } = fixture({ inputRows })
  await assert.rejects(service.importStock(options), /second row connection unavailable/)
  inputRows.splice(1, 0, ['', 1, 4])
  // 补报首行后若再次断连，查询仍应知道有一行未处理。
  interruptAfterClaim()
  await assert.rejects(service.importStock(options), /second row connection unavailable/)
  const pending = await service.getStockImportStatus(options)
  assert.equal(pending.totalRows, 3)
  assert.equal(pending.success, 1)
  assert.equal(pending.errors.length, 1)
  const replay = (await service.importStock(options)).data
  assert.equal(batches(), 1)
  assert.equal(replay.success, 2)
  assert.equal(replay.totalRows, 3)
  assert.match(replay.errors[0], /^第2行：.*商品编码/)
  assert.deepEqual(staged.map(x => [x.rowIndex, x.code]), [[0, 'A'], [1, 'B']])
  assert.equal((await service.getStockImportStatus(options)).totalRows, 3)
  await assert.rejects(service.importStock({ ...options, fileBuffer: Buffer.from('different') }), { code: 'STOCK_IMPORT_CONTENT_CHANGED' })
})

test('期初 CSV 同时出现 0001 与 1 分别暂存，空白数量不能作为零库存暂存', async () => {
  const { parseBudgetedRows } = require('../backend/src/modules/import/importBudget')
  const fileBuffer = Buffer.from('商品,仓库,数量\n0001,1,7\nB,1,"  "\n1,1,0\n')
  const inputRows = await parseBudgetedRows(fileBuffer, { entity: 'stock', preserveRowNumbers: true })
  const { service, staged } = fixture({ inputRows, failSecondConnection: false })
  const { data } = await service.importStock({ ...options, fileBuffer })
  assert.equal(data.totalRows, 3)
  assert.equal(data.success, 2)
  assert.equal(data.errors.length, 1)
  assert.match(data.errors[0], /^第3行/)
  assert.deepEqual(staged.map(x => [x.code, x.targetQty]), [['0001', 7], ['1', 0]])
})

test('旧空白行的失败摘要不再计入续传进度，行数不变时也要校准', async () => {
  // 初始投影以旧版会报数据不完整的行模拟旧失败记录。
  const inputRows = [batchRows[0], [' ', '1', ''], batchRows[1]]
  const { service, staged } = fixture({ inputRows, failSecondConnection: false })
  const prior = (await service.importStock(options)).data
  assert.match(prior.errors[0], /^第2行/)
  inputRows[1] = [' ', '', '']
  inputRows.push(['', 1, 3])
  const resumed = (await service.importStock(options)).data
  for (const result of [resumed, await service.getStockImportStatus(options)]) {
    assert.equal(result.totalRows, 2)
    assert.equal(result.success, 1)
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0], /^第4行/)
  }
  assert.equal(staged.length, 1)
})

test('CSV 键顺序与文件顺序不同时，同商品同仓以较晚成功行的目标为准', async () => {
  const { parseBudgetedRows } = require('../backend/src/modules/import/importBudget')
  for (const pair of [['false', 'false '], ['false ', 'false']]) {
    const fileBuffer = Buffer.from('商品,仓库,数量\n' + pair[0] + ',1,5\n' + pair[1] + ',1,6\n')
    const inputRows = await parseBudgetedRows(fileBuffer, { entity: 'stock', preserveRowNumbers: true })
    for (const rejectFirstStage of [false, true]) {
      const { service, targets, staged } = fixture({ inputRows, failSecondConnection: false, rejectFirstStage })
      const first = (await service.importStock({ ...options, fileBuffer })).data
      assert.equal(first.success, rejectFirstStage ? 1 : 2)
      assert.equal(targets.get('false'), 6)
      assert.equal((await service.importStock({ ...options, fileBuffer })).data.success, 2)
      assert.equal(targets.get('false'), 6)
      assert.equal(staged.length, rejectFirstStage ? 1 : 2)
    }
  }
})

test('数值编码 0 和文本编码 0 一致，空编码仍不能暂存', async () => {
  const inputRows = [batchRows[0], ['0', 1, 1], [0, 1, 7], ['', 1, 8]]
  const { service, targets } = fixture({ inputRows, failSecondConnection: false })
  const { data } = await service.importStock(options)
  assert.equal(data.totalRows, 3)
  assert.equal(data.success, 2)
  assert.equal(targets.get('0'), 7)
  assert.equal(data.errors.length, 1)
  assert.match(data.errors[0], /^第4行.*商品编码/)
})

test('期初按箱核对核实量，允许导入目标差异、显式零实盘、原箱实扫为零和两位小数', () => {
  const { checkInitEvidence } = require('../backend/src/modules/import/stock-init-evidence')
  const snapshot = [{ containerId: 41, barcode: 'A', remainingQty: 12.2 }, { containerId: 42, barcode: 'B', remainingQty: 1 }]
  const row = { id: 7, product_id: 1, target_qty: 17, verified_qty: '0.30', zero_confirmed: 0, verified_snapshot_json: JSON.stringify(snapshot) }
  const counted = { entry_type: 'existing', item_id: 7, container_id: 41, barcode: 'A', qty: 0.1 }
  const lost = { entry_type: 'missing', item_id: 7, container_id: 42, barcode: 'B', qty: 0, missing_reason: '清点后未找到' }
  const created = { entry_type: 'new_container', item_id: 7, container_id: 43, barcode: 'C', qty: 0.2, label_confirmed_at: '2026-01-01' }
  const valid = [counted, lost, created]
  const check = (scans, changes) => checkInitEvidence([{ ...row, ...changes }], scans)
  assert.deepEqual(check(valid).get(7).snapshot, snapshot)
  check([{ ...counted, qty: 0 }, lost], { verified_qty: 0 })
  check([{ ...lost, barcode: 'A', container_id: 41 }, lost], { verified_qty: 0, zero_confirmed: 1 })
  check([], { verified_qty: 0, zero_confirmed: 1, verified_snapshot_json: [] })
  for (const [label, scans, changes] of [
    ['多一分', valid, { verified_qty: 0.31 }],
    ['零实盘标记异常', valid, { zero_confirmed: 2 }],
    ['依据箱号错误', valid, { verified_snapshot_json: [{ ...snapshot[0], containerId: [41] }, snapshot[1]] }],
    ['原依据数量错误', valid, { verified_snapshot_json: [{ ...snapshot[0], remainingQty: '0x2' }, snapshot[1]] }],
    ['一箱两次', [...valid, lost]],
    ['既缺又扫', [...valid, { ...lost, entry_type: 'existing' }]],
    ['新标冒用原箱', [counted, lost, { ...created, container_id: 41 }]],
    ['孤立明细', [...valid, { ...lost, item_id: 8, container_id: 44 }]],
    ['缺失无原因', [counted, { ...lost, missing_reason: '  ' }, created]],
    ['缺失带数量', [counted, { ...lost, qty: 1 }, created]],
    ['原箱错码', [{ ...counted, barcode: 'B' }, lost, created]],
    ['多出一种扫描', [...valid, { ...lost, container_id: 44, entry_type: 'other' }]],
    ['零实盘仍有新箱', valid, { zero_confirmed: 1 }],
    ['零实盘无记录也无确认', [], { verified_qty: 0, verified_snapshot_json: [] }],
    ['新箱数量为零', [counted, lost, { ...created, qty: 0 }], { verified_qty: 0.1 }],
    ['正负抵销', [{ ...counted, qty: -0.2 }, lost, { ...created, qty: 0.5 }]],
    ['原依据重复', valid, { verified_snapshot_json: [...snapshot, snapshot[0]] }],
    ['原依据异常数量', valid, { verified_snapshot_json: [{ ...snapshot[0], remainingQty: 'NaN' }, snapshot[1]] }],
    ['原依据多位小数', valid, { verified_snapshot_json: [{ ...snapshot[0], remainingQty: '1.001' }, snapshot[1]] }],
  ]) assert.throws(() => check(scans, changes), { statusCode: 409, code: 'STOCK_INIT_EVIDENCE_MISMATCH' }, label)
  assert.throws(() => check([counted, created]), { code: 'STOCK_INIT_UNSCANNED_BOXES_REMAINING' })
  assert.throws(() => check(valid, { verified_snapshot_json: null }), { code: 'STOCK_INIT_REVERIFY_REQUIRED' })
  assert.throws(() => check([counted, lost, { ...created, label_confirmed_at: null }]), { code: 'STOCK_INIT_LABELS_UNCONFIRMED' })
})

test('期初同批多箱一次按本仓和来源锁读，落账排他锁容器、共享锁库位', async () => {
  const { lockInitLabels } = require('../backend/src/modules/import/stock-init-evidence')
  const batch = { id: 18, warehouse_id: 6 }
  const labels = Array.from({ length: 501 }, (_, i) => ({
    product_id: i % 3 + 1, container_id: 1000 + i, qty: '0.29', location_id: 5, location_code: 'L', barcode: 'P' + i,
  }))
  const rows = labels.map(s => ({ ...s, id: s.container_id, initial_qty: 0.29, remaining_qty: '0.29' })).reverse()
  const reads = []
  const db = { async query(sql, values) {
    assert.deepEqual(values, [labels.map(s => s.container_id), 6, 'import', 'stock_init', 18])
    reads.push(sql)
    return [rows]
  } }
  await lockInitLabels(db, batch, [])
  await lockInitLabels(db, batch, labels)
  await lockInitLabels(db, batch, labels, { execute: true })
  assert.equal(reads.length, 2)
  assert.match(reads[0], /FOR SHARE OF c, loc$/)
  assert.match(reads[1], /FOR UPDATE OF c FOR SHARE OF loc$/)
  const fails = { code: 'STOCK_INIT_PENDING_CHANGED' }
  await assert.rejects(lockInitLabels(db, batch, [labels[0], labels[0]]), fails)
  for (const change of [{ product_id: 1000 }, { location_code: 'LX' }, { barcode: 'p500' }, { remaining_qty: 0.3 }]) {
    const bad = [{ ...rows[0], ...change }, ...rows.slice(1)]
    await assert.rejects(lockInitLabels({ query: async () => [bad] }, batch, labels, { execute: true }), fails)
  }
  await assert.rejects(lockInitLabels({ query: async () => [rows.slice(1)] }, batch, labels), fails)
})

test('期初取消和重核换标只分批作废本仓本批待上架原箱，逐批核对影响行数', async () => {
  const { updateInitLabels } = require('../backend/src/modules/import/stock-init-evidence')
  const batch = { id: 55, warehouse_id: 4 }
  const labels = Array.from({ length: 502 }, (_, i) => ({
    product_id: i + 1, container_id: 3000 + i, barcode: 'C' + i, location_id: 3, location_code: 'L', qty: 2,
  }))
  const rows = labels.map(s => ({
    id: s.container_id, ...s, remaining_qty: 2, initial_qty: '2.00',
    location_code: s === labels[0] ? 'L' : null,
  }))
  let incomplete = false
  const writes = []
  const db = { async query(sql, params) {
    if (sql.includes('FROM inventory_containers')) {
      assert.match(sql, /FOR UPDATE OF c FOR SHARE OF loc$/)
      return [rows]
    }
    assert.match(sql, /UPDATE inventory_containers SET status=3/)
    assert.match(sql, /warehouse_id=\? AND status=4 AND deleted_at IS NULL/)
    assert.match(sql, /source_type=\? AND source_ref_type=\? AND source_ref_id=\?/)
    const [ids, wh, source, type, ref] = params
    assert.deepEqual([wh, source, type, ref], [4, 'import', 'stock_init', 55])
    writes.push(ids)
    return [{ affectedRows: incomplete && ids.length === 1 ? 0 : ids.length }]
  } }
  const update = () => updateInitLabels(db, batch, labels.slice(0, 1), labels.slice(1).reverse())
  const voided = await update()
  assert.deepEqual(writes.map(ids => ids.length), [500, 1])
  assert.deepEqual(voided, writes.flat(), '只清理本次实际作废的容器打印任务')
  assert.deepEqual(writes.flat(), labels.slice(1).map(l => l.container_id))
  incomplete = true
  await assert.rejects(update(), { statusCode: 409, code: 'STOCK_INIT_PENDING_CHANGED' })
  const count = writes.length
  await assert.rejects(updateInitLabels(db, batch, labels.slice(0, 2), labels.slice(2)), { code: 'STOCK_INIT_PENDING_CHANGED' })
  assert.equal(writes.length, count, '库位已失效时不能选择继续使用该标签')
})

test('期初证据预检区分初次录入、未复扫的新标与不可信快照，正式校验仍拦未确认标签', () => {
  const { inspectInitEvidence, checkInitEvidence } = require('../backend/src/modules/import/stock-init-evidence')
  const empty = { id: 5, status: 1, verified_qty: null, verified_at: null, zero_confirmed: 0, verified_snapshot_json: null }
  assert.deepEqual(inspectInitEvidence(empty, []), { snapshot: [], evidenceInvalid: false })
  const item = { ...empty, status: 2, verified_qty: '1.23', verified_snapshot_json: [] }
  const label = { item_id: 5, entry_type: 'new_container', container_id: 20, barcode: 'I000020', qty: 1.23, label_confirmed_at: null }
  assert.deepEqual(inspectInitEvidence(item, [label]), { snapshot: [], evidenceInvalid: false })
  assert.throws(() => checkInitEvidence([item], [label]), { code: 'STOCK_INIT_LABELS_UNCONFIRMED' })
  for (const broken of ['{', null, 'null', '[null]', '{}', '[{"containerId":false}]']) {
    assert.deepEqual(inspectInitEvidence({ ...item, verified_snapshot_json: broken }, [label]), { snapshot: [], evidenceInvalid: true })
  }
  const single = { containerId: 20, barcode: label.barcode, remainingQty: 2 }
  const original = { ...label, entry_type: 'existing' }
  assert.deepEqual(inspectInitEvidence({ ...item, verified_snapshot_json: [single] }, [original]), {
    snapshot: [single], evidenceInvalid: false,
  })
  for (const bad of [{ ...single, remainingQty: '1.001' }, { ...single, barcode: '旧码' }, { ...single, locationCode: {} }]) {
    const changed = { ...item, verified_snapshot_json: [bad] }
    assert.equal(inspectInitEvidence(changed, [original]).evidenceInvalid, true)
    assert.throws(() => checkInitEvidence([changed], [original]), { code: 'STOCK_INIT_EVIDENCE_MISMATCH' })
  }
})

test('期初展开在库箱只读取在途批次涉及的仓库商品组合，重复维度合并，501 组仍只需一次在库查询', async () => {
  const first = { id: 1, status: 2, warehouse_id: 8, existing_warehouse_id: 8 }
  const second = { id: 2, status: 2, warehouse_id: 9, existing_warehouse_id: 9 }
  const items = Array.from({ length: 501 }, (_, index) => ({
    id: index + 1, batch_id: index < 300 ? 1 : 2, product_id: 1000 + index, status: 1,
  }))
  const calls = []
  const read = async (sql, params) => {
    if (/^(SET TRANSACTION|START TRANSACTION)/.test(sql)) return [{}]
    if (sql.includes('FROM inventory_containers')) {
      assert.match(sql, /SELECT DISTINCT i\.product_id, b\.warehouse_id/)
      assert.match(sql, /b\.id IN \(\?\)/)
      assert.match(sql, /d\.product_id = c\.product_id AND d\.warehouse_id = c\.warehouse_id/)
      assert.ok(params[0].length > 0 && params[0].length <= 500)
      calls.push(JSON.parse(JSON.stringify(params[0])))
      return [items.map(it => ({
        id: it.product_id, product_id: it.product_id, warehouse_id: it.batch_id === 1 ? 8 : 9,
        remaining_qty: 1, barcode: 'T' + it.product_id,
      }))]
    }
    if (sql.includes('FROM stock_init_batches')) return [[first, second]]
    if (sql.includes('FROM stock_init_items')) return [[...items, { ...items[0], id: 502 }]]
    if (sql.includes('FROM stock_init_scans')) return [[]]
    assert.fail(sql)
  }
  const pool = { query: read, getConnection: async () => ({ query: read, async commit() {}, async rollback() {}, release() {} }) }
  const init = fixture().loadInit({ '../../config/db': { pool }, '../../utils/warehouseScope': warehouseScope })
  const result = await init.listPendingInitBatches([8, 9])
  assert.deepEqual(calls, [[1, 2]])
  assert.deepEqual(Array.from(result, batch => Array.from(batch.items, row => [row.productId, batch.warehouseId])), [
    [...items.slice(0, 300).map(it => [it.product_id, 8]), [1000, 8]],
    items.slice(300).map(it => [it.product_id, 9]),
  ])
  assert.equal(result[0].items.length + result[1].items.length, 502)
  assert.equal(result[0].items.at(-1).bookContainers[0].barcode, 'T1000')
  assert.equal(result[1].items.at(-1).bookContainers[0].barcode, 'T1500')
})

test('损坏的原导入范围拒绝进度与重放，无法用不限仓账号将空值当全部仓库', async () => {
  const f = fixture({ failSecondConnection: false })
  await f.service.importStock(options)
  const admin = { ...options, scopeWarehouseIds: null }
  for (const invalid of ['{', 'null', '{}', 'true', [null], [0], ['1'], [[1]], [1,1], [1.5], [Number.MAX_SAFE_INTEGER + 1]]) {
    f.setRunScope(invalid)
    await assert.rejects(f.service.getStockImportStatus(admin), { code: 'STOCK_IMPORT_SCOPE_INVALID' })
    await assert.rejects(f.service.importStock(admin), { code: 'STOCK_IMPORT_SCOPE_INVALID' })
  }
  f.setRunScope('[1]')
  assert.equal((await f.service.getStockImportStatus(admin)).success, 2)
  assert.equal((await f.service.importStock(options)).data.success, 2)
  assert.equal(f.batches(), 1)
  assert.equal(f.staged.length, 2)
})

test('直接查询期初批次只接受已定义的数值状态，错误不能查成全部未完结', async () => {
  const init = fixture().loadInit({ '../../utils/warehouseScope': warehouseScope })
  for (const status of [0, 7, 1.2, NaN, Infinity, true, {}, [1], '1', '']) {
    await assert.rejects(init.listErpInitBatches([1], { status }), { code: 'INVALID_FILTER', statusCode: 400 })
  }
})

test('期初送审轮次耗尽或记录异常时保留原状态', async () => {
  for (const round of [4294967295, -1, null, 1.5]) {
    const { init, events } = initFixture(2, { deleted: false, round })
    await assert.rejects(init.requestInitBatchApproval(21, operator, context), { code: 'STOCK_INIT_ROUND_INVALID' })
    assert.deepEqual(events, ['begin', 'lock', 'warehouse', 'rollback', 'release'])
  }
})

test('期初原键拒绝仅在身份清楚、原批次匹配且保存点回滚成功时成立', async () => {
  const { beginInitRejection, rollbackInitWork } = require('../backend/src/modules/import/stock-init-rejection')
  const state = { id: 1, userId: 7, action: 'stock_init.verify.12', enabled: true, replay: false }
  const events = []
  const conn = {
    rollback: async () => events.push('rollback'),
    commit: async () => events.push('commit'),
    async query(sql, args) {
      if (sql === 'SAVEPOINT before_init_work') return events.push('save')
      if (sql === 'ROLLBACK TO SAVEPOINT before_init_work') return events.push('restore')
      if (sql.startsWith('SELECT id FROM stock_init_items')) {
        assert.match(sql, /batch_id=\? AND id=\? FOR SHARE$/)
        assert.deepEqual(args, [21, 12])
        events.push('check')
        return [this.hasItem ? [{ id: 12 }] : []]
      }
      assert.match(sql, /UPDATE operation_requests SET status=2/)
      assert.match(sql, /id=\? AND user_id=\? AND action=\? AND status=0 AND request_fingerprint IS NOT NULL/)
      assert.deepEqual(args.slice(1), ['stock_init_item', 12, 1, 7, state.action])
      assert.doesNotMatch(args[0], /示例箱/)
      events.push('update')
      return [{ affectedRows: this.rows }]
    },
  }
  for (const invalid of [{ enabled: false }, { replay: true }, { userId: null }, { id: null }, { action: 'stock_init.complete.12' }]) {
    await assert.rejects(beginInitRejection(conn, 1, { ...state, ...invalid }, 21, 12), { statusCode: 500 })
  }
  await assert.rejects(beginInitRejection(conn, 2, state, 21, 12), { code: 'STOCK_INIT_RECEIPT_VERSION' })
  assert.equal(await beginInitRejection(conn, undefined, state, 21, 12), null)
  assert.deepEqual(events, [])
  const guard = await beginInitRejection(conn, 1, state, 21, 12)
  assert.deepEqual(events.splice(0), ['save'])
  for (const problem of [new AppError('未授权', 403), new AppError('服务故障', 500), new Error('connection lost'), { statusCode: 400 }]) {
    await rollbackInitWork(conn, guard, problem)
    assert.deepEqual(events.splice(0), ['rollback'])
  }
  const conflict = new AppError('示例箱状态变化', 409)
  await rollbackInitWork(conn, guard, conflict)
  assert.deepEqual(events.splice(0), ['restore', 'check', 'rollback'])
  conn.hasItem = true
  for (const affected of [0, 2]) {
    conn.rows = affected
    await assert.rejects(rollbackInitWork(conn, guard, conflict), { statusCode: 500 })
    assert.deepEqual(events.splice(0), ['restore', 'check', 'update', 'rollback'])
  }
  conn.rows = 1
  await rollbackInitWork(conn, guard, conflict)
  assert.deepEqual(events.splice(0), ['restore', 'check', 'update', 'commit'])
  const loss = new Error('savepoint unavailable')
  await assert.rejects(rollbackInitWork({ ...conn, query: async () => { throw loss } }, guard, conflict), loss)
  assert.deepEqual(events.splice(0), ['rollback'])
})
