/** F01–F05: actual MySQL 8 services; rollback fixtures, exact-ID cleanup for two-connection tests. */
const assert = require('node:assert/strict')
const { decodeLabelZpl } = require('./helpers/decodeLabelZpl')
const { configureTestEnvironment } = require('./helpers/testEnvironment')
configureTestEnvironment()
const path = require('node:path')
const root = path.resolve(__dirname, '..', 'backend', 'src')
const mysql = require('../backend/node_modules/mysql2/promise')

async function main() {
  const databaseOptions = {
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    timezone: '+08:00', charset: 'utf8mb4',
  }
  const conn = await mysql.createConnection(databaseOptions)
  const [[server]] = await conn.query('SELECT VERSION() AS version, DATABASE() AS databaseName')
  assert.equal(server.databaseName, process.env.DB_NAME)
  console.log(`Testing ${server.databaseName}, MySQL ${server.version}`)
  assert.match(server.version, /^8\./)
  await conn.query("SET time_zone = '+08:00'")
  await conn.query('SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci')
  // Keep actual business queries and savepoint rollbacks inside the outer fixture transaction.
  const { createAuditInventoryTransaction } = require('./helpers/auditInventoryTransaction')
  const { serviceConn, beginFixture } = createAuditInventoryTransaction(conn)
  let serviceOverride = null
  require.cache[require.resolve(path.join(root, 'config/db'))] = {
    exports: { pool: { query: (...args) => conn.query(...args), getConnection: async () => serviceOverride || serviceConn } },
  }
  const ce = require('../backend/src/engine/containerEngine')
  const re = require('../backend/src/engine/reservationEngine')
  const ie = require('../backend/src/engine/inventoryEngine')
  const expected = require('../backend/src/utils/expectedStock')
  const rt = require('../backend/src/modules/return-tasks/return-tasks.service')
  const purchase = require('../backend/src/modules/purchase/purchase.service')
  const inbound = require('../backend/src/modules/inbound-tasks/inbound-tasks.putaway')
  const receipt = require('../backend/src/modules/inbound-tasks/inbound-tasks.void')
  let wh
  const operator = { userId: 2, realName: '库存回归' }
  let seq = 0
  const prefix = 'FIX' + Date.now().toString(36)
  const unique = kind => prefix + kind + (++seq)
  const insert = async (sql, params) => Number((await conn.query(sql, params))[0].insertId)
  async function fixture() {
    wh = await insert("INSERT INTO inventory_warehouses (code,name) VALUES (?,'库存回归仓')", [unique('W')])
    const code = unique('P')
    const productId = await insert("INSERT INTO product_items (code,name,unit,sale_price_a,cost_price,allow_decimal_qty) VALUES (?,'库存回归','个',20,10,1)", [code])
    const poId = await insert(`INSERT INTO purchase_orders
      (order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,status,operator_id,operator_name)
      VALUES (?,1,'测试供应商',?,'测试仓库',2,1,'测试')`, [unique('PO'), wh])
    const poiId = await insert(`INSERT INTO purchase_order_items
      (order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount)
      VALUES (?,?,?,'库存回归','个',10,10,100)`, [poId, productId, code])
    async function sale(qty) {
      const saleId = await insert(`INSERT INTO sale_orders
        (order_no,customer_id,customer_name,warehouse_id,warehouse_name,status,operator_id,operator_name)
        VALUES (?,1,'测试客户',?,'测试仓库',2,1,'测试')`, [unique('SO'), wh])
      const itemId = await insert(`INSERT INTO sale_order_items
        (order_id,warehouse_id,warehouse_name,product_id,product_code,product_name,unit,quantity,unit_price,amount)
        VALUES (?,?,'测试仓库',?,?,'库存回归','个',?,20,?)`, [saleId, wh, productId, code, qty, qty * 20])
      return { saleId, itemId }
    }
    const pairs = [{ productId, warehouseId: wh }]
    async function reserve(s, qty, staleItems, transaction = conn) {
      const exp = await expected.getExpectedStock(transaction, pairs)
      return re.reserve(transaction, { productId, warehouseId: wh, qty, refType: 'sale_order', refId: s.saleId,
        refItemId: s.itemId, refNo: '测试销售', includeExpected: true, expectedItems: staleItems || exp.items })
    }
    async function container(qty, status = ce.CONTAINER_STATUS.ACTIVE, options = {}) {
      const created = await ce.createContainer(conn, { productId, warehouseId: wh, initialQty: qty, unit: '个',
        sourceType: ce.SOURCE_TYPE.IMPORT, sourceRefId: poId, sourceRefType: 'audit', barcode: unique('C'),
        containerStatus: status === ce.CONTAINER_STATUS.ACTIVE ? ce.CONTAINER_STATUS.PENDING_PUTAWAY : status, ...options })
      if (status === ce.CONTAINER_STATUS.ACTIVE) await ce.promotePendingContainerToActive(conn, created.containerId, productId, wh)
      return created.containerId
    }
    async function ship(s, containerId, qty) {
      await conn.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [s.saleId, containerId])
      await ie.moveStock(conn, { moveType: ie.MOVE_TYPE.TASK_OUT, productId, warehouseId: wh, qty,
        refType: 'warehouse_task', refId: s.saleId, refNo: '测试出库', reservationRefType: 'sale_order',
        reservationRefId: s.saleId, lockedByTaskId: s.saleId })
    }
    async function bindingQty(s = null) {
      const [[r]] = await conn.query(`SELECT COALESCE(SUM(qty),0) AS qty FROM sale_order_expected_bindings
        WHERE product_id=? AND released_at IS NULL${s ? ' AND sale_order_id=?' : ''}`, s ? [productId, s.saleId] : [productId])
      return Number(r.qty)
    }
    async function stock() { return ce.getStockProjection(conn, { productId, warehouseId: wh, includeExpected: true }) }
    async function receive(qty, packages = [qty], orderedQty = qty) {
      const taskId = await insert(`INSERT INTO inbound_tasks
        (task_no,purchase_order_id,purchase_order_no,warehouse_id,warehouse_name,status,audit_status,submitted_at)
        VALUES (?,?,'测试采购',?,'测试仓库',3,0,NOW())`, [unique('IT'), poId, wh])
      const taskItemId = await insert(`INSERT INTO inbound_task_items
        (task_id,purchase_order_id,purchase_item_id,product_id,product_code,product_name,unit,ordered_qty,received_qty,putaway_qty)
        VALUES (?,?,?,?,?,'库存回归','个',?,?,0)`, [taskId, poId, poiId, productId, code, orderedQty, qty])
      const locationId = await insert("INSERT INTO warehouse_locations (warehouse_id,code,status) VALUES (?,?,1)", [wh, unique('L')])
      const containers = []
      for (const q of packages) containers.push(await container(q, ce.CONTAINER_STATUS.PENDING_PUTAWAY,
        { inboundTaskId: taskId, inboundTaskItemId: taskItemId, sourceType: ce.SOURCE_TYPE.INBOUND_TASK, sourceRefId: taskId }))
      return { taskId, taskItemId, containers, putaway: containerId => inbound.putaway(taskId, { containerId, locationId }, operator) }
    }
    return { code, productId, poId, poiId, sale, reserve, container, ship, bindingQty, stock, receive }
  }
  const tests = []
  const test = (name, run, isolation = 'REPEATABLE READ') => tests.push({ name, run, isolation })
  require('./helpers/stockInitLiveEvidence')(test, { conn, unique, operator, warehouse: () => wh, ce })
  require('./helpers/fifoStockDeduction')(test, { conn, unique, warehouse: () => wh, ce })
  require('./helpers/physicalLossCoverage')(test, { conn, operator, unique, warehouse: () => wh })
  test('盘点逐箱结算跨批原箱及盘盈，整仓只同步一次并保留每箱流水', async f => {
    await require('./helpers/stockcheckBatchPosting').batchPosting({
      conn, serviceConn, productId: f.productId, wh, ref: unique('SC'), operator,
    })
  })
  test('期初逐箱重核分批更新，激活同商品新标后只同步一次库存', async f => {
    await require('./helpers/stockInitBatchPosting').batchPosting({
      conn, serviceConn, productId: f.productId, wh, ref: unique('INIT'), operator,
    })
  })
  test('首次上架仅建立一次库存维度，后续上架先锁已有行，再锁条码、汇总及原行回写', async f => {
    const first = await f.container(7, ce.CONTAINER_STATUS.PENDING_PUTAWAY)
    const second = await f.container(3, ce.CONTAINER_STATUS.PENDING_PUTAWAY)
    const steps = []
    const traced = { query(sql, params) {
      if (/INSERT INTO inventory_stock/i.test(sql)) steps.push('insert')
      if (/SELECT quantity FROM inventory_stock.*FOR UPDATE/i.test(sql)) steps.push('lock')
      if (/FROM inventory_containers WHERE id=\?.*FOR UPDATE/i.test(sql)) steps.push('container')
      if (/SUM\(remaining_qty\)/i.test(sql)) {
        assert.match(sql, /product_id=\? AND warehouse_id=\? AND status=1 AND deleted_at IS NULL\s+FOR UPDATE/i)
        assert.deepEqual(params, [f.productId, wh])
        steps.push('sum')
      }
      if (/^UPDATE inventory_stock SET quantity/i.test(sql)) {
        assert.deepEqual(params.slice(1), [f.productId, wh])
        steps.push('update')
      }
      return conn.query(sql, params)
    } }
    assert.equal(await ce.promotePendingContainerToActive(traced, first, f.productId, wh), 7)
    assert.deepEqual(steps, ['insert', 'lock', 'container', 'sum', 'update'])
    steps.length = 0
    await f.reserve(await f.sale(2), 2)
    assert.equal(await ce.promotePendingContainerToActive(traced, second, f.productId, wh), 10)
    assert.deepEqual(steps, ['lock', 'container', 'sum', 'update'])
    const [[stock]] = await conn.query('SELECT quantity, reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.productId, wh])
    assert.deepEqual([Number(stock.quantity), Number(stock.reserved)], [10, 2])
  })
  test('已锁库存同步不能错用连接或维度，也不能吞掉原行消失，同量重算允许影响零行', async f => {
    // 无前置维度锁的校准入口仍能首次建行。
    assert.equal(await ce.syncStockFromContainers(conn, f.productId, wh), 0)
    let rereads = 0
    const traced = { async query(sql, params) {
      const result = await conn.query(sql, params)
      if (/^UPDATE inventory_stock SET quantity/i.test(sql)) result[0].affectedRows = 0
      if (/SELECT quantity FROM inventory_stock.*FOR UPDATE/i.test(sql)) rereads++
      return result
    } }
    const held = await ce.lockStockDimension(traced, f.productId, wh)
    rereads = 0
    await conn.query('UPDATE inventory_stock SET quantity=39 WHERE product_id=? AND warehouse_id=?', [f.productId, wh])
    assert.equal(await ce.readLockedContainerQuantity(traced, f.productId, wh, held), 0)
    const [[unchanged]] = await conn.query('SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.productId, wh])
    assert.equal(+unchanged.quantity, 39, '锁读容器前量不覆盖原缓存')
    await assert.rejects(ce.readLockedContainerQuantity(traced, f.productId, wh), { code: 'STOCK_DIMENSION_CHANGED' })
    assert.equal(await ce.syncStockFromContainers(traced, f.productId, wh, held), 0)
    assert.equal(rereads, 1)
    rereads = 0
    assert.equal(await ce.syncStockFromContainers(traced, f.productId, wh, held), 0)
    assert.equal(rereads, 1, '同量写回仍以锁读确认')
    for (const args of [[conn, f.productId, wh], [traced, f.productId + 1, wh], [traced, f.productId, wh + 1]]) {
      await assert.rejects(ce.readLockedContainerQuantity(...args, held), { code: 'STOCK_DIMENSION_CHANGED' })
      await assert.rejects(ce.syncStockFromContainers(...args, held), { code: 'STOCK_DIMENSION_CHANGED' })
    }
    await conn.query('DELETE FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.productId, wh])
    await assert.rejects(ce.syncStockFromContainers(traced, f.productId, wh, held), { code: 'STOCK_DIMENSION_CHANGED' })
    const [[missing]] = await conn.query('SELECT COUNT(*) n FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.productId, wh])
    assert.equal(missing.n, 0)
  })
  for (const [passed, rejected] of [[1, 1], [5, 0], [0, 5], [0.1, 0.2]]) {
    test(`F01 部分质检 ${passed}/${rejected} 保留未检量并可继续`, async f => {
      const taskId = await insert(`INSERT INTO return_tasks (task_no,return_type,return_id,return_no,warehouse_id,warehouse_name,status)
        VALUES (?,'sale',0,'测试退货',?,'测试仓库',3)`, [unique('RT'), wh])
      await insert(`INSERT INTO return_task_items (task_id,product_id,product_code,product_name,unit,expected_qty,received_qty)
        VALUES (?,?,?,'库存回归','个',10,10)`, [taskId, f.productId, f.code])
      await f.container(10, ce.CONTAINER_STATUS.PENDING_QA, { sourceRefType: 'sale_return', sourceRefId: taskId })
      await rt.check(conn, taskId, { pdaWarehouseId: wh, productId: f.productId, passedQty: passed, rejectedQty: rejected })
      const [rows] = await conn.query(`SELECT status, SUM(remaining_qty) AS qty FROM inventory_containers
        WHERE source_ref_type='sale_return' AND source_ref_id=? GROUP BY status`, [taskId])
      const qty = new Map(rows.map(r => [Number(r.status), Number(r.qty)]))
      assert.equal(qty.get(5) || 0, Number((10 - passed - rejected).toFixed(4)))
      assert.equal(qty.get(4) || 0, passed)
      assert.equal(qty.get(6) || 0, rejected)
      await rt.check(conn, taskId, { pdaWarehouseId: wh, productId: f.productId, passedQty: Number((10 - passed - rejected).toFixed(4)), confirmDuplicate: true })
      const [[task]] = await conn.query('SELECT status FROM return_tasks WHERE id=?', [taskId])
      assert.equal(Number(task.status), 4)
    })
  }
  async function returnFixture(f) {
    const taskId = await insert(`INSERT INTO return_tasks (task_no,return_type,return_id,return_no,warehouse_id,warehouse_name,status)
      VALUES (?,'sale',0,'测试退货',?,'测试仓库',1)`, [unique('RT'), wh])
    await insert(`INSERT INTO return_task_items (task_id,product_id,product_code,product_name,unit,expected_qty)
      VALUES (?,?,?,'库存回归','个',10)`, [taskId, f.productId, f.code])
    return taskId
  }
  test('退货收货按整批箱数和总量提示重复，不拼接相邻批次或把单箱当成整批', async f => {
    const taskId = await returnFixture(f)
    const receive = (quantities, extra = {}) => rt.receive(conn, taskId, {
      pdaWarehouseId: wh, productId: f.productId, packages: quantities.map(qty => ({ qty })), ...extra,
    })
    const operation = { requestKey: unique('RC'), userId: 1 }
    const first = await receive([0.1, 0.2], operation)
    assert.deepEqual(await receive([0.1, 0.2], operation), first, '同键回放')
    await assert.rejects(receive([0.15, 0.15]), { code: 'DUPLICATE_SCAN_CONFIRM_REQUIRED' })
    assert.equal((await receive([0.3])).receivedQty, 0.3, '同总量、不同箱数')
    assert.equal((await receive([0.2])).receivedQty, 0.2, '上批其中一箱的数量不能当作整批')
    assert.equal((await receive([0.2, 0.3])).receivedQty, 0.5, '两次单箱收货不能拼成一个双箱批次')
    await assert.rejects(receive([0.3]), { code: 'DUPLICATE_SCAN_CONFIRM_REQUIRED' })
    await assert.rejects(receive([0.15, 0.15]), { code: 'DUPLICATE_SCAN_CONFIRM_REQUIRED' })
    await receive([0.3], { confirmDuplicate: true })
    const [[item]] = await conn.query('SELECT received_qty FROM return_task_items WHERE task_id=?', [taskId])
    assert.equal(Number(item.received_qty), 1.6)
    const [[boxes]] = await conn.query("SELECT COUNT(*) n FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=?", [taskId])
    assert.equal(Number(boxes.n), 7)
  })
  test('退货质检同一商品多次提交按每批合格与不合格分布、箱数判断重复', async f => {
    const taskId = await returnFixture(f)
    const item = { pdaWarehouseId: wh, productId: f.productId }
    await rt.receive(conn, taskId, { ...item, qty: 10 })
    const check = (passed, rejectedQty, extra = {}) => rt.check(conn, taskId, {
      ...item, passedPackages: passed.map(qty => ({ qty })), rejectedQty, ...extra,
    })
    await check([1], 1)
    await assert.rejects(check([1], 1), { code: 'DUPLICATE_SCAN_CONFIRM_REQUIRED' })
    await check([2], 0)
    await check([0.5, 0.5], 1)
    await assert.rejects(check([1], 1), { code: 'DUPLICATE_SCAN_CONFIRM_REQUIRED' })
    await assert.rejects(check([0.4, 0.6], 1), { code: 'DUPLICATE_SCAN_CONFIRM_REQUIRED' })
    await check([1], 1, { confirmDuplicate: true })
    const [[result]] = await conn.query('SELECT checked_qty, rejected_qty FROM return_task_items WHERE task_id=?', [taskId])
    assert.deepEqual([Number(result.checked_qty), Number(result.rejected_qty)], [8, 3])
  })
  test('无批次事件的旧收货和旧质检仍防重复，超过 30 秒正常放行', async f => {
    for (const quality of [false, true]) {
      const taskId = await returnFixture(f)
      const item = { pdaWarehouseId: wh, productId: f.productId }
      const source = { sourceRefType: 'sale_return', sourceRefId: taskId }
      await conn.query('UPDATE return_tasks SET status=? WHERE id=?', [quality ? 3 : 2, taskId])
      await conn.query('UPDATE return_task_items SET received_qty=?, checked_qty=? WHERE task_id=?', [quality ? 10 : 2, quality ? 2 : 0, taskId])
      if (quality) await f.container(8, ce.CONTAINER_STATUS.PENDING_QA, source)
      const previous = await f.container(2, quality ? ce.CONTAINER_STATUS.PENDING_PUTAWAY : ce.CONTAINER_STATUS.PENDING_QA, source)
      const submit = qty => quality ? rt.check(conn, taskId, { ...item, passedQty: qty }) : rt.receive(conn, taskId, { ...item, qty })
      await assert.rejects(submit(2), { code: 'DUPLICATE_SCAN_CONFIRM_REQUIRED' })
      await submit(1)
      await assert.rejects(submit(2), { code: 'DUPLICATE_SCAN_CONFIRM_REQUIRED' })
      await conn.query('UPDATE inventory_containers SET created_at=DATE_SUB(NOW(), INTERVAL 31 SECOND) WHERE id=?', [previous])
      await submit(2)
    }
  })
  async function labelPrinter() {
    const code = unique('PR')
    await require('./helpers/printClientIdentity').provisionTestPrintClient(conn, { clientId: code, warehouseId: wh })
    const id = await insert(
      "INSERT INTO printers (code,name,type,status,warehouse_id,client_id) VALUES (?,'测试标签机',1,1,?,?)",
      [code, wh, code],
    )
    await insert("INSERT INTO printer_bindings (printer_id,warehouse_id,print_type,printer_code) VALUES (?,?,'container_label',?)",
      [id, wh, code])
  }
  test('F01 退货收货不提前打标，质检按合格分箱同事务入队ZPL且重放不重复标签', async f => {
    await labelPrinter()
    const taskId = await returnFixture(f)
    const received = await rt.receive(conn, taskId, { pdaWarehouseId: wh, productId: f.productId, qty: 10, userId: 1, requestKey: unique('RECEIVE') })
    assert.equal(received.printJobIds.length, 0)
    assert.equal(received.noPrinterCount, 0)
    const checkArgs = {
      pdaWarehouseId: wh,
      productId: f.productId,
      passedPackages: [{ qty: 3 }, { qty: 2 }],
      rejectedQty: 1,
      userId: 1,
      requestKey: unique('QA'),
    }
    const checked = await rt.check(conn, taskId, checkArgs)
    assert.equal(checked.printJobIds.length, 2)
    assert.deepEqual(checked.containers.filter(c => c.status === 4).map(c => c.qty).sort((a, b) => a - b), [2, 3])
    assert.deepEqual(checked.containers.filter(c => c.status === 6).map(c => c.qty), [1])
    const [jobs] = await conn.query('SELECT content_type,content,ref_code FROM print_jobs WHERE id IN (?)', [checked.printJobIds])
    for (const job of jobs) {
      assert.equal(job.content_type, 'zpl')
      assert.equal(decodeLabelZpl(job.content), job.ref_code)
    }
    assert.deepEqual(await rt.check(conn, taskId, checkArgs), checked)
    const [[count]] = await conn.query('SELECT COUNT(*) AS n FROM print_jobs WHERE warehouse_id=?', [wh])
    assert.equal(Number(count.n), 2)
  })
  for (const version of ['current', 'legacy', 'legacy-with-id']) {
    test(`销退收货、质检和上架原键核对原分箱、拒收和库位（${version}）`, async f => {
      const taskId = await returnFixture(f)
      const access = { pdaWarehouseId: wh, userId: 1 }
      const item = { ...access, productId: f.productId }
      const receive = { ...item, requestKey: unique('RET'), qty: 10 }
      const qa = { ...item, requestKey: unique('QC'), passedPackages: [{ qty: 3 }, { qty: 5 }], rejectedQty: 2 }
      const received = await rt.receive(conn, taskId, receive)
      const checked = await rt.check(conn, taskId, qa)
      const locationId = await insert('INSERT INTO warehouse_locations (warehouse_id,code,status) VALUES (?,?,1)', [wh, unique('L')])
      const put = { ...access, requestKey: unique('PUT'), containerId: checked.containers[0].containerId, locationId,
        deviatedFromSuggestion: true, suggestedLocationCode: 'R-02' }
      const placed = await rt.putaway(conn, taskId, put)
      const keys = [receive.requestKey, qa.requestKey, put.requestKey]
      const [receipts] = await conn.query('SELECT request_fingerprint FROM operation_requests WHERE request_key IN (?)', [keys])
      assert.equal(receipts.length, 3)
      if (version === 'current') {
        assert.ok(receipts.every(r => r.request_fingerprint))
      } else {
        await conn.query('UPDATE operation_requests SET request_fingerprint=NULL WHERE request_key IN (?)', [keys])
        if (version === 'legacy') {
          await conn.query("UPDATE operation_requests SET action=SUBSTRING_INDEX(action, '.', 2) WHERE request_key IN (?)", [keys])
        }
      }
      const conflict = { statusCode: 409, code: 'REQUEST_BODY_CONFLICT' }
      assert.deepEqual(await rt.receive(conn, taskId, { ...receive, qty: null, packages: [{ qty: 10 }] }), received)
      await assert.rejects(rt.receive(conn, taskId, { ...receive, qty: 9 }), conflict)
      await assert.rejects(rt.receive(conn, taskId, { ...receive, productId: f.productId + 1 }), conflict)
      assert.deepEqual(await rt.check(conn, taskId, { ...qa, passedQty: 8, confirmDuplicate: true }), checked)
      for (const change of [{ passedPackages: [...qa.passedPackages].reverse() }, { rejectedQty: 0 },
        { passedQty: 7 }, { passedPackages: [{ qty: 3.001 }, { qty: 5 }] }, { productId: f.productId + 1 }]) {
        await assert.rejects(rt.check(conn, taskId, { ...qa, ...change }), conflict)
      }
      assert.deepEqual(await rt.putaway(conn, taskId, put), placed)
      for (const change of [{ containerId: checked.containers[1].containerId }, { locationId: locationId + 1 },
        { deviatedFromSuggestion: false }, { suggestedLocationCode: 'R-01' }]) {
        await assert.rejects(rt.putaway(conn, taskId, { ...put, ...change }), conflict)
      }
      const [[state]] = await conn.query('SELECT received_qty, checked_qty, rejected_qty, putaway_qty FROM return_task_items WHERE task_id=?', [taskId])
      assert.deepEqual([+state.received_qty, +state.checked_qty, +state.rejected_qty, +state.putaway_qty], [10, 10, 2, 3])
      const [[logs]] = await conn.query("SELECT COUNT(*) n FROM inventory_logs WHERE ref_type='return_task' AND ref_id=?", [taskId])
      assert.equal(Number(logs.n), 1)
    })
  }
  test('F01 暂无打印机仍完成质检，返回未入队数量及合格分箱新条码', async f => {
    await conn.query('UPDATE printers SET status=0')
    const taskId = await returnFixture(f)
    const received = await rt.receive(conn, taskId, { pdaWarehouseId: wh, productId: f.productId, qty: 10 })
    assert.equal(received.noPrinterCount, 0)
    const checked = await rt.check(conn, taskId, { pdaWarehouseId: wh, productId: f.productId, passedPackages: [{ qty: 1 }, { qty: 2 }], rejectedQty: 1 })
    assert.equal(checked.noPrinterCount, 2)
    assert.deepEqual(checked.printJobIds, [])
    assert.equal(checked.containers.filter(c => c.status === 4).length, 2)
    assert.equal(checked.containers.filter(c => c.status === 6).length, 1)
  })
  test('F01 标签入队异常回滚质检及分箱，同键可安全重试', async f => {
    await labelPrinter()
    const taskId = await returnFixture(f)
    await rt.receive(conn, taskId, { pdaWarehouseId: wh, productId: f.productId, qty: 10, userId: 1 })
    await conn.query('SAVEPOINT label_failure')
    const failingConnection = { query: (sql, args) => {
      if (String(sql).includes('INSERT INTO print_jobs')) throw new Error('injected label queue failure')
      return conn.query(sql, args)
    } }
    const args = { pdaWarehouseId: wh, productId: f.productId, passedPackages: [{ qty: 1 }, { qty: 2 }], rejectedQty: 1, userId: 1, requestKey: unique('RETRY') }
    await assert.rejects(rt.check(failingConnection, taskId, args), /injected label queue failure/)
    await conn.query('ROLLBACK TO SAVEPOINT label_failure')
    const [[item]] = await conn.query('SELECT checked_qty FROM return_task_items WHERE task_id=?', [taskId])
    assert.equal(Number(item.checked_qty), 0)
    const [[represented]] = await conn.query("SELECT COUNT(*) n,SUM(remaining_qty) qty FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=?", [taskId])
    assert.equal(Number(represented.n), 1)
    assert.equal(Number(represented.qty), 10)
    assert.equal((await rt.check(conn, taskId, args)).printJobIds.length, 2)
  })
  for (const action of ['lookup', 'putaway']) {
    test(`F11 软删待上架容器不能${action}且无数量副作用`, async f => {
      const taskId = await returnFixture(f)
      await conn.query('UPDATE return_tasks SET status=4 WHERE id=?', [taskId])
      await conn.query('UPDATE return_task_items SET received_qty=10,checked_qty=10 WHERE task_id=?', [taskId])
      const containerId = await f.container(5, ce.CONTAINER_STATUS.PENDING_PUTAWAY,
        { sourceRefType: 'sale_return', sourceRefId: taskId })
      await conn.query('UPDATE inventory_containers SET deleted_at=NOW() WHERE id=?', [containerId])
      const [[container]] = await conn.query('SELECT barcode FROM inventory_containers WHERE id=?', [containerId])
      const locationId = await insert('INSERT INTO warehouse_locations (warehouse_id,code,status) VALUES (?,?,1)', [wh, unique('RL')])
      const access = { pdaWarehouseId: wh, scopeWarehouseIds: [wh] }
      const beforeStock = await f.stock()
      const call = action === 'lookup'
        ? () => rt.findPutawayContainer(taskId, container.barcode, access)
        : () => rt.putaway(conn, taskId, { containerId, locationId, userId: 1, ...access })
      await assert.rejects(call(), error => error.statusCode === 404 && /条码/.test(error.message))
      const [[afterContainer]] = await conn.query('SELECT status,remaining_qty,location_id,deleted_at FROM inventory_containers WHERE id=?', [containerId])
      assert.equal(Number(afterContainer.status), ce.CONTAINER_STATUS.PENDING_PUTAWAY)
      assert.equal(Number(afterContainer.remaining_qty), 5)
      assert.equal(afterContainer.location_id, null)
      assert(afterContainer.deleted_at)
      const [[item]] = await conn.query('SELECT checked_qty,putaway_qty FROM return_task_items WHERE task_id=?', [taskId])
      assert.equal(Number(item.checked_qty), 10)
      assert.equal(Number(item.putaway_qty), 0)
      const [[task]] = await conn.query('SELECT status FROM return_tasks WHERE id=?', [taskId])
      assert.equal(Number(task.status), 4)
      assert.deepEqual(await f.stock(), beforeStock)
    })
  }
  test('F02 部分上架5后采购总供应仍为10，拒绝15预占', async f => {
    const arrival = await f.receive(10, [5, 5])
    await arrival.putaway(arrival.containers[0])
    assert.deepEqual(await f.stock(), { quantity: 5, reserved: 0, expected: 5, available: 10 })
    await assert.rejects(f.reserve(await f.sale(15), 15), /库存不足/)
  })
  test('F03 出库保留其它销售预计预占并与明细一致', async f => {
    const containerId = await f.container(5)
    const a = await f.sale(5), b = await f.sale(5)
    await f.reserve(a, 5)
    await f.reserve(b, 5)
    await f.ship(a, containerId, 5)
    const stock = await f.stock()
    assert.equal(stock.reserved, 5)
    const [[active]] = await conn.query('SELECT SUM(qty) AS qty FROM stock_reservations WHERE product_id=? AND status=1', [f.productId])
    assert.equal(stock.reserved, Number(active.qty))
  })
  const mismatch = error => error.statusCode === 409 && error.code === 'STOCK_RESERVATION_MISMATCH'
  function reserveReturn(f, amount) {
    return re.reserve(conn, { productId: f.productId, warehouseId: wh, qty: amount, refType: 'purchase_return',
      refId: f.poId, refNo: '测试退货', includeExpected: false })
  }
  for (const kind of ['销售占库', '采购退货']) {
    test(kind + '拒绝复用少记的预占缓存并保留现场', async f => {
      await f.container(5)
      await f.reserve(await f.sale(5), 5)
      await conn.query('UPDATE inventory_stock SET reserved=4 WHERE product_id=? AND warehouse_id=?', [f.productId, wh])
      const attempted = kind === '销售占库' ? f.reserve(await f.sale(1), 1) : reserveReturn(f, 1)
      await assert.rejects(attempted, mismatch)
      assert.equal((await f.stock()).reserved, 4)
      const [[row]] = await conn.query('SELECT COUNT(*) n, SUM(qty) q FROM stock_reservations WHERE product_id=? AND status=1', [f.productId])
      assert.deepEqual([Number(row.n), Number(row.q)], [1, 5])
      assert.equal(await f.bindingQty(), 0)
    })
  }
  test('采购退货只能占未被预占的实物，销售已绑定采购不能再占同等现货', async f => {
    await f.reserve(await f.sale(3), 3)
    await f.container(1.01)
    await reserveReturn(f, 1.01)
    await assert.rejects(reserveReturn(f, 0.01), { statusCode: 400, code: 'RESERVATION_STOCK_SHORTAGE' })
    assert.equal((await f.stock()).reserved, 4.01)
    assert.equal(await f.bindingQty(), 3)
  })
  async function additionalSupply(f, count, quantity) {
    const rows = Array.from({ length: count }, () => [f.poId, f.productId, f.code, '库存回归', '个', quantity, 10, quantity * 10])
    const [result] = await conn.query(`INSERT INTO purchase_order_items
      (order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES ?`, [rows])
    return result.insertId
  }
  for (const kind of ['单行超占', '采购主单错配', '采购明细丢失', '来源跨仓']) {
    test('销售预占不能用其他采购行的余量掩盖' + kind, async f => {
      await f.reserve(await f.sale(5), 5)
      await additionalSupply(f, 1, 10)
      if (kind === '单行超占') await conn.query('UPDATE purchase_order_items SET quantity=4 WHERE id=?', [f.poiId])
      if (kind === '采购主单错配') await conn.query('UPDATE sale_order_expected_bindings SET purchase_order_id=? WHERE purchase_item_id=?', [f.poId + 10000, f.poiId])
      if (kind === '采购明细丢失') await conn.query('UPDATE sale_order_expected_bindings SET purchase_item_id=? WHERE purchase_item_id=?', [f.poiId + 10000, f.poiId])
      if (kind === '来源跨仓') await conn.query('UPDATE sale_order_expected_bindings SET warehouse_id=? WHERE purchase_item_id=?', [wh + 10000, f.poiId])
      await assert.rejects(f.reserve(await f.sale(1), 1), mismatch)
      assert.equal((await f.stock()).reserved, 5)
      assert.equal(await f.bindingQty(), 5)
    })
  }
  for (const table of ['inventory_stock', 'stock_reservations', 'sale_order_expected_bindings']) {
    test('预占写入未命中可回滚整笔并重试 ' + table, async f => {
      await f.container(1)
      const sale = await f.sale(2)
      await conn.query('SAVEPOINT reserve_before')
      let hits = 0
      const instrumented = { query(sql, args) {
        if (new RegExp('^(?:INSERT INTO|UPDATE) ' + table + ' ', 'i').test(sql.trim().replace(/\s+/g, ' ')) &&
            (table !== 'inventory_stock' || /reserved\s*=.*\+/.test(sql))) {
          hits++
          return [{ affectedRows: 0 }]
        }
        return conn.query(sql, args)
      } }
      await assert.rejects(f.reserve(sale, 2, null, instrumented), mismatch)
      assert.equal(hits, 1)
      await conn.query('ROLLBACK TO SAVEPOINT reserve_before')
      assert.equal((await f.stock()).reserved, 0)
      assert.equal(await f.bindingQty(), 0)
      await f.reserve(sale, 2)
      assert.equal((await f.stock()).reserved, 2)
      assert.equal(await f.bindingQty(), 1)
    })
  }
  test('销售锁内仅查一次预计供给，502 条绑定分两批精确落账', async f => {
    await additionalSupply(f, 501, 0.01)
    const sale = await f.sale(15.01)
    let writes = 0, supplyReads = 0
    const observed = { query(sql, args) {
      if (/INSERT INTO sale_order_expected_bindings/.test(sql)) writes++
      if (/poi.quantity AS ordered_qty/.test(sql) && /FOR UPDATE/.test(sql)) supplyReads++
      return conn.query(sql, args)
    } }
    await f.reserve(sale, 15.01, null, observed)
    assert.equal((await f.stock()).reserved, 15.01)
    assert.equal(await f.bindingQty(sale), 15.01)
    const [rows] = await conn.query('SELECT purchase_item_id,qty FROM sale_order_expected_bindings WHERE sale_order_id=? ORDER BY id', [sale.saleId])
    assert.equal(rows.length, 502)
    assert.deepEqual([Number(rows[0].purchase_item_id), Number(rows[0].qty)], [f.poiId, 10])
    assert.ok(rows.slice(1).every((r, i) => Number(r.qty) === 0.01 && Number(r.purchase_item_id) > Number(rows[i].purchase_item_id)))
    assert.deepEqual({ writes, supplyReads }, { writes: 2, supplyReads: 1 })
  })
  for (const mode of ['缓存少记', '缓存多记', '在途超出所属预占', '绑定无所属预占', '负数被同单正数抵消']) {
    test('出库在动箱之前拒绝' + mode, async f => {
      const box = await f.container(2)
      await f.container(3)
      const sale = await f.sale(2), other = await f.sale(4), expectedSale = await f.sale(3)
      await f.reserve(sale, 1)
      await f.reserve(other, 4)
      await f.reserve(expectedSale, 3)
      if (mode === '缓存少记' || mode === '缓存多记') {
        if (mode === '缓存多记') await f.container(2)
        await conn.query('UPDATE inventory_stock SET reserved=? WHERE product_id=? AND warehouse_id=?',
          [mode === '缓存少记' ? 7 : 9, f.productId, wh])
      } else if (mode === '在途超出所属预占') {
        await conn.query('UPDATE sale_order_expected_bindings SET qty=4 WHERE sale_order_id=?', [expectedSale.saleId])
      } else if (mode === '绑定无所属预占') {
        const empty = await f.sale(3)
        await conn.query('UPDATE sale_order_expected_bindings SET sale_order_id=?,sale_order_item_id=? WHERE sale_order_id=?',
          [empty.saleId, empty.itemId, expectedSale.saleId])
      } else {
        await conn.query('UPDATE stock_reservations SET qty=5 WHERE ref_id=? AND product_id=?', [other.saleId, f.productId])
        await conn.query(`INSERT INTO stock_reservations(product_id,warehouse_id,qty,ref_type,ref_id,ref_no,status)
          VALUES (?,?,-1,'sale_order',?,'负数预占',1)`, [f.productId, wh, other.saleId])
      }
      await conn.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [sale.saleId, box])
      const snapshot = async () => {
        const rows = []
        for (const table of ['stock_reservations', 'sale_order_expected_bindings', 'inventory_containers', 'inventory_stock', 'inventory_logs']) {
          rows.push((await conn.query('SELECT * FROM ?? WHERE product_id=? AND warehouse_id=? ORDER BY id', [table, f.productId, wh]))[0])
        }
        return rows
      }
      const before = await snapshot()
      const requested = mode === '绑定无所属预占' || mode === '负数被同单正数抵消' ? 1 : 2
      await assert.rejects(f.ship(sale, box, requested), mismatch)
      assert.deepEqual(await snapshot(), before)
      if (mode === '缓存少记' || mode === '缓存多记') {
        assert.equal(await re.syncReservedFromLedger(conn, f.productId, wh), 8)
        if (mode === '缓存少记') {
          await assert.rejects(f.ship(sale, box, 2), e => e.code === 'SALE_OUTBOUND_PHYSICAL_STOCK_INSUFFICIENT')
          await f.container(1)
        }
        await f.ship(sale, box, 2)
        assert.equal((await f.stock()).reserved, 7)
        assert.equal(await f.bindingQty(expectedSale), 3)
      }
    })
  }
  test('出库预占扣减未命中时整笔失败，回滚后原箱可继续履约', async f => {
    const box = await f.container(1.25)
    const sale = await f.sale(1.25)
    await f.reserve(sale, 1.25)
    await conn.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [sale.saleId, box])
    const before = await f.stock()
    const interrupted = { query(sql, args) {
      if (/^UPDATE inventory_stock SET reserved\s*=/i.test(sql.trim())) return [{ affectedRows: 0 }]
      return conn.query(sql, args)
    } }
    await conn.query('SAVEPOINT before_fulfill')
    try {
      await assert.rejects(ie.moveStock(interrupted, { moveType: ie.MOVE_TYPE.TASK_OUT, productId: f.productId,
        warehouseId: wh, qty: 1.25, refType: 'warehouse_task', refId: sale.saleId, refNo: '未命中',
        reservationRefType: 'sale_order', reservationRefId: sale.saleId, lockedByTaskId: sale.saleId }), mismatch)
    } finally { await conn.query('ROLLBACK TO SAVEPOINT before_fulfill') }
    assert.deepEqual(await f.stock(), before)
    await f.ship(sale, box, 1.25)
    const after = await f.stock()
    assert.deepEqual([after.quantity, after.reserved], [0, 0])
  })
  async function shortageFixture(f) {
    const box = await f.container(7.01)
    const lost = await f.container(3.01)
    const own = await f.sale(7.01), other = await f.sale(3.01), expectedSale = await f.sale(2.50)
    await f.reserve(own, 7.01)
    await f.reserve(other, 3.01)
    await f.reserve(expectedSale, 2.50)
    assert.equal(await f.bindingQty(expectedSale), 2.50)
    await conn.query('UPDATE sale_order_items SET reserved_qty=quantity WHERE id IN (?)',
      [[own.itemId, other.itemId, expectedSale.itemId]])
    // 模拟历史短少，预占和缓存仍相互吻合。第三单完全依赖在途，不能计为现货负担。
    await conn.query('UPDATE inventory_containers SET status=? WHERE id=?', [ce.CONTAINER_STATUS.VOID, lost])
    await ce.syncStockFromContainers(conn, f.productId, wh)
    return { box, own, other, expectedSale }
  }
  test('历史短少后本单预占7.01但现货只能取4，另单3.01与在途2.50均受保护', async f => {
    const { box, own, expectedSale } = await shortageFixture(f)
    const state = await f.stock()
    assert.equal(state.quantity, 7.01)
    assert.equal(state.reserved, 12.52)
    await assert.rejects(f.ship(own, box, 7.01), e => e.statusCode === 409 && e.code === 'SALE_OUTBOUND_PHYSICAL_STOCK_INSUFFICIENT')
    assert.deepEqual(await f.stock(), state)
    const [[logs]] = await conn.query('SELECT COUNT(*) n FROM inventory_logs WHERE product_id=? AND ref_type=?', [f.productId, 'warehouse_task'])
    assert.equal(+logs.n, 0)
    const check = qty => ie.assertOutboundPhysicalAvailable(conn, { productId: f.productId, warehouseId: wh, qty,
      reservationRefType: 'sale_order', reservationRefId: own.saleId })
    await assert.rejects(check(4.01), e => e.statusCode === 409)
    assert.equal((await check(4)).physicalAvailable, 4)
    await f.container(3.01)
    await f.ship(own, box, 7.01)
    const after = await f.stock()
    assert.equal(after.quantity, 3.01)
    assert.equal(after.reserved, 5.51)
    assert.equal(await f.bindingQty(expectedSale), 2.50)
  })
  test('履约预计现货与派单同口径，不能把相同的短少加回每张订单', async f => {
    const { own, other, expectedSale } = await shortageFixture(f)
    const { saleDelivery } = require('../backend/src/modules/fulfillment/fulfillment.delivery')
    const inspect = async sale => (await saleDelivery(conn, { id: sale.saleId, warehouse_id: wh, warehouse_name: '测试仓库',
      status: 2 }, { roleId: 1 })).items[0]
    const a = await inspect(own), b = await inspect(other), c = await inspect(expectedSale)
    assert.deepEqual([a.physical, b.physical, c.physical, c.boundQty], [4, 0, 0, 2.50])
    assert.equal(a.physicalAvailable, 0)
    assert.equal(a.stockQty, 7.01)
  })
  test('出库5件只核销本单2件预占，另单10件保持可履约', async f => {
    const containerId = await f.container(15)
    const sale = await f.sale(5), other = await f.sale(10)
    await f.reserve(sale, 2)
    await f.reserve(other, 10)
    await f.ship(sale, containerId, 5)
    const stock = await f.stock()
    assert.equal(stock.quantity, 10)
    assert.equal(stock.reserved, 10)
    const [ledger] = await conn.query(
      'SELECT ref_id, status, qty FROM stock_reservations WHERE product_id=? ORDER BY ref_id', [f.productId])
    assert.deepEqual(ledger.map(r => [Number(r.ref_id), Number(r.status), Number(r.qty)]),
      [[sale.saleId, 2, 2], [other.saleId, 1, 10]])
  })
  for (const qty of [0, -1]) {
    for (const action of ['reserve', 'ship', 'taskDeduct']) {
      test(`${action} 拒绝数量 ${qty}，保留原库存和流水`, async f => {
        const containerId = await f.container(3)
        const sale = await f.sale(3)
        await conn.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [sale.saleId, containerId])
        const call = action === 'reserve' ? f.reserve(sale, qty)
          : action === 'ship' ? f.ship(sale, containerId, qty)
          : ce.deductFromTaskLockedContainers(conn, { productId: f.productId, warehouseId: wh, taskId: sale.saleId, qty })
        await assert.rejects(call, error => error.statusCode === 400)
        const stock = await f.stock()
        assert.equal(stock.quantity, 3)
        assert.equal(stock.reserved, 0)
        const [[logs]] = await conn.query('SELECT COUNT(*) n FROM inventory_logs WHERE product_id=?', [f.productId])
        assert.equal(Number(logs.n), 0)
      })
    }
  }
  test('一箱对应两条取货明细时只扣一次实物，逐行保留各自数量和原价', async f => {
    const sale = await f.sale(0.3), box = await f.container(0.3)
    await conn.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [sale.saleId, box])
    const [[{ barcode }]] = await conn.query('SELECT barcode FROM inventory_containers WHERE id=?', [box])
    const { planTaskDeductions } = require('../backend/src/modules/warehouse-tasks/warehouse-tasks.shipment-picks')
    const [group] = planTaskDeductions([
      { taskItemId:1, productId:f.productId, quantity:0.1, unitPrice:7 },
      { taskItemId:2, productId:f.productId, quantity:0.2, unitPrice:11 },
    ], [
      { cid:box, item_id:1, product_id:f.productId, barcode, qty:'0.10' },
      { cid:box, item_id:2, product_id:f.productId, barcode, qty:'0.20' },
    ])
    const result = await ie.moveStock(conn, { moveType: ie.MOVE_TYPE.TASK_OUT, productId: f.productId, warehouseId: wh,
      qty: group.quantity, pickedContainers: group.pickedContainers, unitPrice: group.unitPrice, lockedByTaskId: sale.saleId,
      refType: 'warehouse_task', refId: sale.saleId, operatorId:2, operatorName:'验收', refNo:'合成同箱' })
    assert.deepEqual(result, { before:0.3, after:0 })
    const [logs] = await conn.query('SELECT container_id,quantity,unit_price,before_qty,after_qty FROM inventory_logs WHERE product_id=? ORDER BY id', [f.productId])
    assert.deepEqual(logs.map(r => [r.container_id,+r.quantity,+r.unit_price,+r.before_qty,+r.after_qty]),
      [[box,0.1,7,0.3,0.2],[box,0.2,11,0.2,0]])
  })
  test('任务批量出库逐箱保留百分位结余，写入跨批次且不动其他任务', async f => {
    const sale = await f.sale(5.01)
    const other = await f.container(0.13)
    await conn.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [sale.saleId + 1, other])
    const boxes = Array.from({ length: 501 }, () => [unique('C'), f.productId, wh, '个', '0.01', '0.01', 1, sale.saleId])
    await conn.query(`INSERT INTO inventory_containers
      (barcode,product_id,warehouse_id,unit,initial_qty,remaining_qty,status,locked_by_task_id) VALUES ?`, [boxes])
    await ce.syncStockFromContainers(conn, f.productId, wh)
    const [ordered] = await conn.query('SELECT id FROM inventory_containers WHERE locked_by_task_id=? AND product_id=? ORDER BY created_at,id',
      [sale.saleId, f.productId])
    const writes = { containers: 0, logs: 0 }, rawBalances = []
    const traced = { query(sql, params) {
      if (/^UPDATE inventory_containers SET remaining_qty/.test(sql.trim())) writes.containers++
      if (/^INSERT INTO inventory_logs/.test(sql.trim())) {
        writes.logs++
        for (const row of Array.isArray(params[0]) ? params[0] : [params]) rawBalances.push([row[6], row[7]])
      }
      return conn.query(sql, params)
    } }
    const result = await ie.moveStock(traced, { moveType: ie.MOVE_TYPE.TASK_OUT, productId: f.productId, warehouseId: wh,
      qty: 5.01, unitPrice: 1.25, lockedByTaskId: sale.saleId, refType: 'warehouse_task', refId: sale.saleId,
      operatorId: 2, operatorName: '验收', refNo: '批量出库', remark: '合成逐箱实扣' })
    const [logs] = await conn.query(`SELECT container_id,quantity,before_qty,after_qty,unit_price,log_source_type,
        log_source_ref_id,ref_id,ref_type,operator_id,remark FROM inventory_logs WHERE product_id=? ORDER BY id`, [f.productId])
    console.log('逐箱出库实测', { ...writes, count: logs.length, first: rawBalances[0], last: rawBalances.at(-1) })
    assert.equal(result.before, 5.14)
    assert.equal(result.after, 0.13)
    assert.equal(logs.length, 501)
    assert.equal(ordered.length, 501)
    for (const [i, row] of logs.entries()) {
      assert.deepEqual([row.container_id, +row.quantity, +row.before_qty, +row.after_qty],
        [ordered[i].id, 0.01, (514 - i) / 100, (513 - i) / 100])
      assert.deepEqual([+row.unit_price,row.log_source_type,+row.log_source_ref_id,+row.ref_id,row.ref_type,+row.operator_id,row.remark],
        [1.25,'sale_task',sale.saleId,sale.saleId,'warehouse_task',2,'合成逐箱实扣'])
    }
    const [left] = await conn.query('SELECT id,remaining_qty FROM inventory_containers WHERE product_id=? AND status=1', [f.productId])
    assert.deepEqual(left.map(r => [r.id, +r.remaining_qty]), [[other, 0.13]])
    assert.deepEqual(writes, { containers: 2, logs: 2 })
    assert.deepEqual(rawBalances, logs.map(r => [+r.before_qty, +r.after_qty]))
  })
  for (const fault of ['container', 'stock', 'log', 'containerBatch', 'logBatch']) {
    test('逐箱出库漏写或结余异常时阻止成功并可回滚，故障位置=' + fault, async f => {
      const late = fault.endsWith('Batch')
      const qty = late ? 5.01 : 0.30
      const sale = await f.sale(qty)
      if (late) {
        const boxes = Array.from({ length: 501 }, () => [unique('C'), f.productId, wh, '个', '0.01', '0.01', 1, sale.saleId])
        await conn.query(`INSERT INTO inventory_containers
          (barcode,product_id,warehouse_id,unit,initial_qty,remaining_qty,status,locked_by_task_id) VALUES ?`, [boxes])
        await ce.syncStockFromContainers(conn, f.productId, wh)
      } else {
        const ids = [await f.container(0.1), await f.container(0.2)]
        await conn.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id IN (?)', [sale.saleId, ids])
      }
      await f.reserve(sale, qty)
      const facts = async () => ({
        containers: (await conn.query('SELECT id,remaining_qty,status FROM inventory_containers WHERE product_id=? ORDER BY id', [f.productId]))[0],
        cache: (await conn.query('SELECT quantity,reserved FROM inventory_stock WHERE product_id=?', [f.productId]))[0],
        reserves: (await conn.query('SELECT qty,status FROM stock_reservations WHERE product_id=? ORDER BY id', [f.productId]))[0],
        logs: (await conn.query('SELECT id FROM inventory_logs WHERE product_id=?', [f.productId]))[0],
      })
      const original = await facts()
      await conn.query('SAVEPOINT partial_task_out')
      let injected = 0, matched = 0
      const traced = { async query(sql, params) {
        const update = /^UPDATE inventory_containers SET remaining_qty/.test(sql.trim())
        const insert = /^INSERT INTO inventory_logs/.test(sql.trim())
        if ((fault.startsWith('container') && update) || (fault.startsWith('log') && insert)) matched++
        if (!injected && matched === (late ? 2 : 1)) {
          injected++
          return [{ affectedRows: 0 }]
        }
        const result = await conn.query(sql, params)
        if (!injected && fault === 'stock' && /SUM\(remaining_qty\).* AS total/i.test(sql)) {
          injected++
          result[0][0].total = '0.01'
        }
        return result
      } }
      try {
        await assert.rejects(ie.moveStock(traced, { moveType: ie.MOVE_TYPE.TASK_OUT, productId: f.productId, warehouseId: wh,
          qty, lockedByTaskId: sale.saleId, refType: 'warehouse_task', refId: sale.saleId,
          reservationRefType: 'sale_order', reservationRefId: sale.saleId }),
        { statusCode: 409, code: 'INVENTORY_MOVEMENT_MISMATCH' })
        assert.equal(injected, 1)
      } finally { await conn.query('ROLLBACK TO SAVEPOINT partial_task_out') }
      assert.deepEqual(await facts(), original)
    })
  }
  for (const locked of [true, false]) {
    test(`出库跳过零余量 ACTIVE 盒且流水指向实扣容器，任务锁定=${locked}`, async f => {
      const sale = await f.sale(1)
      const shell = await ce.createContainer(conn, { productId: f.productId, warehouseId: wh, initialQty: 0,
        sourceType: ce.SOURCE_TYPE.MANUAL, barcode: 'B' + unique('S'), containerType: 2 })
      const full = await f.container(2)
      if (locked) await conn.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id IN (?)', [sale.saleId, [shell.containerId, full]])
      await ie.moveStock(conn, { moveType: ie.MOVE_TYPE.TASK_OUT, productId: f.productId, warehouseId: wh, qty: 1,
        refType: 'warehouse_task', refId: sale.saleId, lockedByTaskId: locked ? sale.saleId : null })
      const [[box]] = await conn.query('SELECT status FROM inventory_containers WHERE id=?', [shell.containerId])
      assert.equal(Number(box.status), ce.CONTAINER_STATUS.ACTIVE)
      const [logs] = await conn.query('SELECT container_id, quantity FROM inventory_logs WHERE product_id=?', [f.productId])
      assert.deepEqual(logs.map(r => [Number(r.container_id), Number(r.quantity)]), [[full, 1]])
    })
  }
  for (const status of [3, 4, 5, 6]) {
    test(`零余量状态 ${status} 的目标盒禁止并货`, async f => {
      const source = await f.container(3)
      const target = await ce.createContainer(conn, { productId: f.productId, warehouseId: wh, initialQty: 0,
        sourceType: ce.SOURCE_TYPE.MANUAL, barcode: 'B' + unique('T'), containerType: 2, containerStatus: status })
      await assert.rejects(ce.splitContainer(conn, { containerId: source, targetContainerId: target.containerId, qty: 1 }),
        error => error.statusCode === 400 && /目标散件盒状态/.test(error.message))
    })
    test(`任务归还拒绝状态 ${status} 的原容器`, async f => {
      const source = await f.container(3)
      await conn.query('UPDATE inventory_containers SET status=?,locked_by_task_id=31 WHERE id=?', [status, source])
      await assert.rejects(ce.splitTaskLockedContainerForReturn(conn, { taskId: 31, containerId: source, qty: 3 }),
        error => error.statusCode === 409)
    })
  }

  async function fragmentedReservation(f) {
    const a = await f.sale(5.05)
    await f.reserve(a, 5.05)
    await conn.query('UPDATE stock_reservations SET qty=0.01 WHERE product_id=?', [f.productId])
    await conn.query('UPDATE sale_order_expected_bindings SET qty=0.01 WHERE product_id=?', [f.productId])
    const parts = Array.from({ length: 501 }, (_, i) => i === 500 ? '0.04' : '0.01')
    await conn.query(`INSERT INTO stock_reservations(product_id,warehouse_id,qty,ref_type,ref_id,ref_no,status) VALUES ?`,
      [parts.map(q => [f.productId, wh, q, 'sale_order', a.saleId, '分批预占', 1])])
    await conn.query(`INSERT INTO sale_order_expected_bindings
      (sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id,product_id,warehouse_id,qty) VALUES ?`,
      [parts.map(q => [a.saleId, a.itemId, f.poId, f.poiId, f.productId, wh, q])])
    return a
  }
  const { syncExpectedBindingsAfterRebuild } = require('../backend/src/modules/sale/sale.adjust-command')
  async function rebuildFixture(f) {
    const sale = await fragmentedReservation(f)
    const other = await f.sale(1)
    await f.reserve(other, 1)
    await conn.query(`INSERT INTO sale_order_expected_bindings
      (sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id,product_id,warehouse_id,qty,released_at)
      VALUES (?,?,?,?,?,?,1,NOW())`, [sale.saleId, sale.itemId, f.poId, f.poiId, f.productId, wh])
    await conn.query('DELETE FROM sale_order_items WHERE id=?', [sale.itemId])
    const id = await insert(`INSERT INTO sale_order_items
      (order_id,warehouse_id,warehouse_name,product_id,product_code,product_name,unit,quantity,unit_price,amount,reserved_qty)
      VALUES (?,?,'测试仓库',?,?,'库存回归','个',5.05,20,101,5.05)`, [sale.saleId, wh, f.productId, f.code])
    const rows = async () => (await conn.query(`SELECT id,sale_order_id,sale_order_item_id,purchase_item_id,qty,released_at
        FROM sale_order_expected_bindings WHERE product_id=? ORDER BY id`, [f.productId]))[0]
    return { sale, id, rows }
  }
  const bindingWrite = sql => /^UPDATE sale_order_expected_bindings\b/i.test(sql.trim())
  test('销售改单重建行只锁一次商品仓，502 条采购绑定分两批，已释放及其他订单不动', async f => {
    const { sale, id, rows } = await rebuildFixture(f)
    const before = await rows()
    const locks = [], writes = []
    const traced = { query(sql, args) {
      if (/^SELECT quantity FROM inventory_stock .*FOR UPDATE/i.test(sql.trim())) locks.push([...args])
      if (bindingWrite(sql)) writes.push(sql)
      return conn.query(sql, args)
    } }
    await syncExpectedBindingsAfterRebuild(traced, sale.saleId)
    const after = await rows()
    assert.equal(after.length, 504)
    assert.deepEqual(after, before.map(row => row.sale_order_id === sale.saleId && !row.released_at
      ? { ...row, sale_order_item_id: id } : row))
    assert.equal(locks.length, 1)
    assert.deepEqual(locks[0], [f.productId, wh])
    assert.equal(writes.length, 2)
    writes.length = 0
    await syncExpectedBindingsAfterRebuild(traced, sale.saleId)
    assert.equal(writes.length, 0, '目标未变化时不重写')
  })
  test('销售改单采购绑定第二批漏写回滚后可整单重试', async f => {
    const { sale, id, rows } = await rebuildFixture(f)
    const before = await rows()
    let writes = 0
    const failing = { query(sql, args) {
      if (bindingWrite(sql) && ++writes === 2) return [{ affectedRows: 0 }]
      return conn.query(sql, args)
    } }
    await conn.query('SAVEPOINT binding_rebuild')
    try { await assert.rejects(syncExpectedBindingsAfterRebuild(failing, sale.saleId), mismatch) }
    finally { await conn.query('ROLLBACK TO SAVEPOINT binding_rebuild') }
    assert.equal(writes, 2)
    assert.deepEqual(await rows(), before)
    await syncExpectedBindingsAfterRebuild(conn, sale.saleId)
    assert.equal((await rows()).filter(row => Number(row.sale_order_item_id) === id).length, 502)
  })
  for (const type of ['绑定多出一分', '目标行不唯一']) {
    test('销售改单绑定不能沿用矛盾来源：' + type, async f => {
      const s = await f.sale(5)
      await f.reserve(s, 5)
      if (type === '绑定多出一分') {
        await conn.query('UPDATE sale_order_expected_bindings SET qty=qty+0.01 WHERE sale_order_id=?', [s.saleId])
      } else {
        await conn.query(`INSERT INTO sale_order_items
          (order_id,warehouse_id,warehouse_name,product_id,product_code,product_name,unit,quantity,unit_price,amount)
          VALUES (?,?,'测试仓库',?,?,'库存回归','个',1,20,20)`, [s.saleId, wh, f.productId, f.code])
      }
      await assert.rejects(syncExpectedBindingsAfterRebuild(conn, s.saleId), mismatch)
    })
  }
  for (const full of [true, false]) {
    const label = full ? '整单释放' : '部分释放'
    const release = (transaction, f, sale, qty) => full
      ? re.releaseByRef(transaction, 'sale_order', sale.saleId)
      : re.partialReleaseByProduct(transaction, { refType: 'sale_order', refId: sale.saleId,
        productId: f.productId, warehouseId: wh, qty })
    for (const drift of [-0.01, 0.01, -4]) {
      test(label + '不挤占他单份额或抹平缓存差额 ' + drift, async f => {
        const first = await f.sale(3), other = await f.sale(2)
        await f.reserve(first, 3)
        await f.reserve(other, 2)
        await conn.query('UPDATE inventory_stock SET reserved=reserved+? WHERE product_id=? AND warehouse_id=?', [drift, f.productId, wh])
        await assert.rejects(release(conn, f, first, 2.25), mismatch)
        assert.equal((await f.stock()).reserved, 5 + drift)
        const [active] = await conn.query('SELECT ref_id,qty FROM stock_reservations WHERE product_id=? AND status=1 ORDER BY id', [f.productId])
        assert.deepEqual(active.map(r => [+r.ref_id, +r.qty]), [[first.saleId, 3], [other.saleId, 2]])
        assert.equal(await f.bindingQty(first), 3)
        assert.equal(await f.bindingQty(other), 2)
      })
    }
    for (const [stage, pattern] of [
      ['预占缓存', /^UPDATE inventory_stock SET reserved\s*=/i],
      ['完整预占', /^UPDATE stock_reservations SET status\s*=\s*3/i],
      ['关闭绑定', /^UPDATE sale_order_expected_bindings SET released_at\s*=/i],
      ...(full ? [] : [['预占余量', /^UPDATE stock_reservations SET qty\s*=/i]]),
    ]) {
      test(label + stage + '漏写时回滚，重试只释放一次', async f => {
        const sale = await f.sale(2), other = await f.sale(1)
        await f.reserve(sale, 1)
        await f.reserve(sale, 1)
        await f.reserve(other, 1)
        await conn.query('SAVEPOINT before_release')
        let count = 0
        const failed = { query(sql, args) {
          if (pattern.test(sql.trim())) { count++; return [{ affectedRows: 0 }] }
          return conn.query(sql, args)
        } }
        await assert.rejects(release(failed, f, sale, 1.25), mismatch)
        assert.equal(count, 1)
        await conn.query('ROLLBACK TO SAVEPOINT before_release')
        assert.equal((await f.stock()).reserved, 3)
        assert.equal(await f.bindingQty(sale), 2)
        await release(conn, f, sale, 1.25)
        if (full) await release(conn, f, sale, 1.25)
        assert.equal((await f.stock()).reserved, full ? 1 : 1.75)
        assert.equal(await f.bindingQty(sale), full ? 0 : 0.75)
        assert.equal(await f.bindingQty(other), 1)
      })
    }
    test(label + '按商品仓扣缓存，跨 500 行按序关闭，保留他单的预占和在途份额', async f => {
      const sale = await fragmentedReservation(f)
      const other = await f.sale(0.20)
      await f.reserve(other, 0.20)
      const count = { cache: 0, ledger: 0, binding: 0, longest: 0 }
      const traced = { query(sql, args) {
        if (/^UPDATE inventory_stock SET reserved/i.test(sql.trim())) count.cache++
        if (/^UPDATE stock_reservations/i.test(sql.trim())) count.ledger++
        if (/^UPDATE sale_order_expected_bindings/i.test(sql.trim())) count.binding++
        for (const arg of args || []) if (Array.isArray(arg)) count.longest = Math.max(count.longest, arg.length)
        return conn.query(sql, args)
      } }
      await release(traced, f, sale, 5.03)
      const [ledger] = await conn.query('SELECT id,qty,status FROM stock_reservations WHERE product_id=? AND ref_id=? ORDER BY id', [f.productId, sale.saleId])
      const [bindings] = await conn.query('SELECT id,qty,released_at FROM sale_order_expected_bindings WHERE product_id=? AND sale_order_id=? ORDER BY id', [f.productId, sale.saleId])
      assert.equal(ledger.length, 502)
      assert.equal(bindings.length, 502)
      assert.ok(ledger.slice(0,501).every(r => r.status === 3 && +r.qty === 0.01))
      assert.ok(bindings.slice(0,501).every(r => r.released_at && +r.qty === 0.01))
      assert.deepEqual([ledger.at(-1).status, +ledger.at(-1).qty], full ? [3, 0.04] : [1, 0.02])
      assert.deepEqual([!!bindings.at(-1).released_at, +bindings.at(-1).qty], full ? [true, 0.04] : [false, 0.02])
      assert.equal(await f.bindingQty(other), 0.20)
      assert.equal((await f.stock()).reserved, full ? 0.20 : 0.22)
      assert.deepEqual(count, { cache: 1, ledger: full ? 2 : 3, binding: full ? 2 : 3, longest: 500 })
    })
  }
  test('整单取消采购退货只释放对应实物预占，保留同编号销售与绑定', async f => {
    const sale = await f.sale(4)
    await f.reserve(sale, 4)
    await f.container(1.10)
    await re.reserve(conn, { productId: f.productId, warehouseId: wh, qty: 1.10, refType: 'purchase_return',
      refId: sale.saleId, refNo: '退货', includeExpected: false })
    await re.releaseByRef(conn, 'purchase_return', sale.saleId)
    assert.equal(await f.bindingQty(sale), 4)
    const projection = await f.stock()
    assert.deepEqual([projection.quantity, projection.reserved], [1.10, 4])
  })
  test('批量履约与采购绑定均按最早记录扣减，跨500条保留最后一条余额和已履行明细', async f => {
    const a = await fragmentedReservation(f)
    const box = await f.container(5.03)
    await conn.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [a.saleId, box])
    const count = { ledger: 0, binding: 0, longest: 0 }
    const traced = { query(sql, args) {
      if (/^(UPDATE|INSERT INTO) stock_reservations/i.test(sql.trim())) count.ledger++
      if (/^UPDATE sale_order_expected_bindings/i.test(sql.trim())) count.binding++
      for (const arg of args || []) if (Array.isArray(arg)) count.longest = Math.max(count.longest, arg.length)
      return conn.query(sql, args)
    } }
    await ie.moveStock(traced, { moveType: ie.MOVE_TYPE.TASK_OUT, productId: f.productId, warehouseId: wh, qty: 5.03,
      refType: 'warehouse_task', refId: a.saleId, refNo: '分批履行', reservationRefType: 'sale_order', reservationRefId: a.saleId,
      lockedByTaskId: a.saleId })
    const [ledger] = await conn.query('SELECT id,qty,status,ref_no FROM stock_reservations WHERE product_id=? ORDER BY id', [f.productId])
    const [bindings] = await conn.query('SELECT id,qty,released_at FROM sale_order_expected_bindings WHERE product_id=? ORDER BY id', [f.productId])
    assert.equal(ledger.length, 503)
    assert.equal(bindings.length, 502)
    assert.ok(ledger.slice(0,501).every(r => r.status === 2 && +r.qty === 0.01))
    assert.ok(bindings.slice(0,501).every(r => r.released_at && +r.qty === 0.01))
    assert.deepEqual(ledger.slice(-2).map(r => [r.status, +r.qty, r.ref_no]), [[1, 0.02, '分批预占'], [2, 0.02, '分批预占']])
    assert.equal(bindings.at(-1).released_at, null)
    assert.equal(+bindings.at(-1).qty, 0.02)
    assert.equal((await f.stock()).reserved, 0.02)
    console.log('履约与采购绑定写入统计', count)
    assert.deepEqual(count, { ledger: 4, binding: 3, longest: 500 })
  })
  for (const [stage, pattern] of [
    ['预占整行', /^UPDATE stock_reservations SET status\s*=\s*2/i],
    ['预占余量', /^UPDATE stock_reservations SET qty\s*=/i],
    ['已履行拆分行', /^INSERT INTO stock_reservations/i],
    ['绑定整行', /^UPDATE sale_order_expected_bindings SET released_at\s*=/i],
    ['绑定余量', /^UPDATE sale_order_expected_bindings SET qty\s*=/i],
  ]) {
    test(stage + '写入未命中不得当作核销成功', async f => {
      const sale = await f.sale(0.75)
      await f.reserve(sale, 0.25)
      await f.reserve(sale, 0.5)
      let missed = false
      const failed = { query(sql, args) {
        if (pattern.test(sql.trim())) { missed = true; return [{ affectedRows: 0 }] }
        return conn.query(sql, args)
      } }
      await conn.query('SAVEPOINT failed_split')
      try {
        await assert.rejects(re.markFulfilled(failed, 'sale_order', sale.saleId, f.productId, wh, 0.35), mismatch)
        assert.equal(missed, true)
      } finally { await conn.query('ROLLBACK TO SAVEPOINT failed_split') }
      assert.equal(await f.bindingQty(sale), 0.75)
      assert.equal(await re.markFulfilled(conn, 'sale_order', sale.saleId, f.productId, wh, 0.35), 0.35)
      assert.equal(await f.bindingQty(sale), 0.40)
    })
  }
  test('整组履约兼容入口返回实际核销量，重复核销为零', async f => {
    await f.container(6)
    const sale = await f.sale(5)
    await f.reserve(sale, 2)
    await f.reserve(sale, 3)
    assert.equal(await re.markFulfilled(conn, 'sale_order', sale.saleId, f.productId, wh), 5)
    assert.equal(await re.markFulfilled(conn, 'sale_order', sale.saleId, f.productId, wh), 0)
  })
  test('空盒可再次承接库存，异常目标编号或目标数量精度必须先拒绝', async f => {
    const source = await f.container(3)
    const box = await ce.createContainer(conn, { productId: f.productId, warehouseId: wh, initialQty: 0,
      sourceType: ce.SOURCE_TYPE.MANUAL, barcode: 'B' + unique('T'), containerType: 2, containerStatus: ce.CONTAINER_STATUS.EMPTY })
    for (const target of [0, -1, 'abc', 1.2]) {
      await assert.rejects(ce.splitContainer(conn, { containerId: source, targetContainerId: target, qty: 1 }),
        error => error.statusCode === 400)
    }
    await conn.query('UPDATE product_items SET allow_decimal_qty=0 WHERE id=?', [f.productId])
    await conn.query('UPDATE inventory_containers SET remaining_qty=0.5,status=1 WHERE id=?', [box.containerId])
    await assert.rejects(ce.splitContainer(conn, { containerId: source, targetContainerId: box.containerId, qty: 1 }),
      error => error.code === 'QTY_INTEGER_REQUIRED')
    await conn.query('UPDATE inventory_containers SET remaining_qty=0,status=2 WHERE id=?', [box.containerId])
    const moved = await ce.splitContainer(conn, { containerId: source, targetContainerId: box.containerId, qty: 1 })
    assert.equal(moved.targetQtyAfter, 1)
    assert.equal(moved.sourceRemainingAfter, 0)
    assert.equal(moved.remainderQty, 2)
    assert.ok(moved.remainderBarcode)
    await ce.confirmSplitContainer(conn, { barcode: moved.remainderBarcode, warehouseId: wh })
    assert.equal((await f.stock()).quantity, 3)
  })
  for (const action of ['withdrawConfirm', 'reject']) {
    test(`F04 ${action} 拦截有效销售绑定`, async f => {
      await f.reserve(await f.sale(5), 5)
      if (action === 'reject') await conn.query('UPDATE purchase_orders SET status=5 WHERE id=?', [f.poId])
      const call = () => action === 'reject' ? purchase.reject(f.poId, { reason: '测试驳回' }, operator) : purchase.withdrawConfirm(f.poId, operator)
      await assert.rejects(call(), error => error.code === 'BINDING_SALE_DEPENDENCY')
    }, action === 'withdrawConfirm' ? 'READ COMMITTED' : 'REPEATABLE READ')
  }
  test('F04 旧草稿绑定不能被采购改量/重建明细抹除', async f => {
    await f.reserve(await f.sale(5), 5)
    // 模拟旧版本撤回绕过保护留下的草稿+绑定，不允许改量或换仓掩盖该依赖。
    const supplierId = await insert("INSERT INTO supply_suppliers (code,name,settlement_type) VALUES (?,'测试供应商',2)", [unique('SUP')])
    await conn.query('UPDATE purchase_orders SET status=1, supplier_id=? WHERE id=?', [supplierId, f.poId])
    await assert.rejects(purchase.update(f.poId, {
      supplierId, supplierName: '测试供应商', warehouseId: wh, warehouseName: '测试仓库', items: [],
    }), error => error.code === 'BINDING_SALE_DEPENDENCY')
    const [[item]] = await conn.query('SELECT quantity FROM purchase_order_items WHERE id=?', [f.poiId])
    assert.equal(Number(item.quantity), 10)
  })
  test('F05 多销售顺序预占5+5耗尽10供应，第三单被拒绝', async f => {
    await f.reserve(await f.sale(5), 5)
    assert.equal((await f.stock()).available, 5)
    await f.reserve(await f.sale(5), 5)
    assert.equal(await f.bindingQty(), 10)
    assert.equal((await f.stock()).available, 0)
    await assert.rejects(f.reserve(await f.sale(1), 1), /库存不足/)
  })
  test('F05 部分到货兑现绑定、释放剩余后允许采购短装结案', async f => {
    const a = await f.sale(6), b = await f.sale(4)
    await f.reserve(a, 6)
    await f.reserve(b, 4)
    const arrival = await f.receive(5)
    await arrival.putaway(arrival.containers[0])
    assert.equal(await f.bindingQty(a), 1)
    assert.equal(await f.bindingQty(b), 4)
    assert.equal((await f.stock()).reserved, 10)
    await f.ship(a, arrival.containers[0], 3)
    assert.equal((await f.stock()).reserved, 7)
    assert.equal(await f.bindingQty(a), 1)
    await re.partialReleaseByProduct(conn, { refType: 'sale_order', refId: a.saleId, productId: f.productId, warehouseId: wh, qty: 1 })
    await re.partialReleaseByProduct(conn, { refType: 'sale_order', refId: b.saleId, productId: f.productId, warehouseId: wh, qty: 2 })
    assert.equal(await f.bindingQty(b), 2)
    await assert.rejects(purchase.closeRemaining(f.poId, operator), error => error.code === 'BINDING_SALE_DEPENDENCY')
    await re.releaseByRef(conn, 'sale_order', b.saleId)
    assert.equal(await f.bindingQty(), 0)
    await purchase.closeRemaining(f.poId, operator)
    assert.equal((await f.stock()).expected, 0)
  }, 'READ COMMITTED')
  test('F05 预计占库出库不能消耗其它销售的现货份额', async f => {
    const a = await f.sale(5), b = await f.sale(5)
    await f.reserve(a, 5)
    const containerId = await f.container(5)
    await f.reserve(b, 5)
    assert.equal(await f.bindingQty(b), 0)
    await assert.rejects(f.ship(a, containerId, 5), /现货.*预占|预占.*现货/)
    assert.equal((await f.stock()).reserved, 10)
  })
  test('F05 有未占现货时履约可按量关闭本销售采购依赖', async f => {
    const a = await f.sale(5)
    await f.reserve(a, 5)
    const containerId = await f.container(5)
    await f.ship(a, containerId, 3)
    assert.equal(await f.bindingQty(a), 2)
    await f.ship(a, containerId, 2)
    assert.equal(await f.bindingQty(a), 0)
    await purchase.cancel(f.poId, operator)
  }, 'READ COMMITTED')
  test('F05 上架兑现后撤回收货不能移除现货预占支撑', async f => {
    const a = await f.sale(5)
    await f.reserve(a, 5)
    const arrival = await f.receive(5)
    await arrival.putaway(arrival.containers[0])
    assert.equal(await f.bindingQty(), 0)
    await receipt.requestVoidReceipt(arrival.taskId, { reason: '核对预占保护' }, operator, [wh])
    const [[box]] = await conn.query('SELECT barcode FROM inventory_containers WHERE id=?', [arrival.containers[0]])
    const verified = await receipt.verifyVoidContainer(arrival.taskId, box, operator, { pdaWarehouseId: wh, scopeWarehouseIds: [wh] })
    assert.equal(verified.allVerified, true)
    await assert.rejects(receipt.voidReceipt(arrival.taskId, operator, [wh], { pdaWarehouseId: wh }),
      e => e.statusCode === 409 && /预占/.test(e.message))
    assert.equal((await f.stock()).reserved, 5)
    assert.equal((await f.stock()).quantity, 5)
  }, 'READ COMMITTED')
  test('F05 两采购明细快照不能把第二销售重复绑定到已满采购行', async f => {
    await conn.query('UPDATE purchase_order_items SET quantity=5 WHERE id=?', [f.poiId])
    const po2 = await insert(`INSERT INTO purchase_orders
      (order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,status,operator_id,operator_name)
      VALUES (?,1,'测试供应商',?,'测试仓库',2,1,'测试')`, [unique('PO'), wh])
    await insert(`INSERT INTO purchase_order_items
      (order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount)
      VALUES (?,?,?,'库存回归','个',5,10,50)`, [po2, f.productId, f.code])
    const stale = await expected.getExpectedStock(conn, [{ productId: f.productId, warehouseId: wh }])
    await f.reserve(await f.sale(5), 5, stale.items)
    await f.reserve(await f.sale(5), 5, stale.items)
    const [rows] = await conn.query(`SELECT purchase_item_id,SUM(qty) AS qty FROM sale_order_expected_bindings
      WHERE product_id=? AND released_at IS NULL GROUP BY purchase_item_id`, [f.productId])
    assert.deepEqual(rows.map(r => Number(r.qty)).sort(), [5, 5])
  })
  async function cleanCommittedFixture(f) {
    const [sales] = await conn.query('SELECT order_id FROM sale_order_items WHERE product_id=?', [f.productId])
    await conn.query('DELETE FROM sale_order_expected_bindings WHERE product_id=?', [f.productId])
    await conn.query('DELETE FROM stock_reservations WHERE product_id=?', [f.productId])
    await conn.query('DELETE FROM sale_order_items WHERE product_id=?', [f.productId])
    for (const row of sales) await conn.query('DELETE FROM sale_orders WHERE id=?', [row.order_id])
    await conn.query('DELETE FROM purchase_order_items WHERE order_id=?', [f.poId])
    await conn.query('DELETE FROM purchase_orders WHERE id=?', [f.poId])
    await conn.query('DELETE FROM inventory_stock WHERE product_id=?', [f.productId])
    await conn.query('DELETE FROM product_items WHERE id=?', [f.productId])
    await conn.query('DELETE FROM inventory_warehouses WHERE id=?', [wh])
  }
  test('改单拆分使用锁定的当前结余，拆出与拆入两条流水不能沿用上架前快照', async f => {
    const source = await f.container(4)
    const arrival = await f.container(7, ce.CONTAINER_STATUS.PENDING_PUTAWAY)
    await conn.query('UPDATE inventory_containers SET locked_by_task_id=31 WHERE id=?', [source])
    const other = await mysql.createConnection(databaseOptions)
    try {
      await conn.commit()
      await other.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
      await other.beginTransaction()
      const [[old]] = await other.query('SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.productId, wh])
      assert.equal(Number(old.quantity), 4)
      await conn.beginTransaction()
      assert.equal(await ce.promotePendingContainerToActive(conn, arrival, f.productId, wh), 11)
      await conn.commit()

      const target = await ce.splitTaskLockedContainerForReturn(other, { taskId: 31, containerId: source, qty: 1 })
      const [logs] = await other.query(
        `SELECT container_id, before_qty, quantity, after_qty FROM inventory_logs
         WHERE product_id=? AND warehouse_id=? AND ref_type='container_split' AND ref_id=? ORDER BY id`,
        [f.productId, wh, source],
      )
      assert.deepEqual(logs.map(r => [+r.container_id, +r.before_qty, +r.quantity, +r.after_qty]),
        [[source, 11, 1, 11], [target.containerId, 11, 1, 11]])
    } finally {
      await other.rollback()
      await other.end()
      await conn.rollback()
      await conn.query('DELETE FROM inventory_containers WHERE product_id=? AND id IN (?)', [f.productId, [source, arrival]])
      await cleanCommittedFixture(f)
    }
  })
  test('出库核对使用当前有效预占和在途绑定，旧快照不能错认缓存异常', async f => {
    const box = await f.container(2)
    const sale = await f.sale(4)
    const reader = await mysql.createConnection(databaseOptions)
    try {
      await conn.commit()
      await reader.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
      await reader.beginTransaction()
      const [[old]] = await reader.query('SELECT reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.productId, wh])
      assert.equal(+old.reserved, 0)
      await conn.beginTransaction()
      await f.reserve(sale, 4)
      await conn.commit()
      const proof = await ie.assertOutboundPhysicalAvailable(reader, { productId: f.productId, warehouseId: wh, qty: 2,
        reservationRefType: 'sale_order', reservationRefId: sale.saleId })
      assert.deepEqual([proof.ownReserved, proof.projection.reserved, proof.physicalAvailable], [4, 4, 2])
      const [[stillOld]] = await reader.query('SELECT reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.productId, wh])
      assert.equal(+stillOld.reserved, 0)
    } finally {
      await reader.rollback()
      await reader.end()
      await conn.rollback()
      await conn.query('DELETE FROM inventory_containers WHERE id=? AND product_id=?', [box, f.productId])
      await cleanCommittedFixture(f)
    }
  })
  test('F05 并发预占在旧事务快照下也不能超配', async f => {
    const a = await f.sale(6), b = await f.sale(6)
    await conn.commit()
    const other = await mysql.createConnection(databaseOptions)
    try {
      await other.beginTransaction()
      // 固定 B 的旧快照（尚无 A 的绑定）。实际占库必须重新当前读。
      await expected.getExpectedStock(other, [{ productId: f.productId, warehouseId: wh }])
      await conn.beginTransaction()
      await f.reserve(a, 6)
      const pending = f.reserve(b, 6, null, other).then(() => null, error => error)
      await conn.commit()
      const rejection = await pending
      assert.match(rejection?.message || '', /库存不足/)
      await other.rollback()
      assert.equal((await f.stock()).reserved, 6)
      assert.equal(await f.bindingQty(), 6)
    } finally {
      await other.rollback()
      await other.end()
      await conn.rollback()
      await cleanCommittedFixture(f)
    }
  })
  test('F04 撤回与销售占库交错时，采购锁后能看到刚提交绑定', async f => {
    const a = await f.sale(5)
    await conn.commit()
    const other = await mysql.createConnection(databaseOptions)
    try {
      await conn.beginTransaction()
      await f.reserve(a, 5)
      let snapshotTaken
      const snapshot = new Promise(resolve => { snapshotTaken = resolve })
      serviceOverride = {
        query: async (...args) => {
          const result = await other.query(...args)
          if (/SELECT\s+DISTINCT\s+(?:\w+\.)?task_id\s+FROM\s+inbound_task_items/i.test(args[0])) snapshotTaken()
          return result
        },
        beginTransaction: () => other.beginTransaction(), commit: () => other.commit(),
        rollback: () => other.rollback(), release() {},
      }
      const pending = purchase.withdrawConfirm(f.poId, operator).then(() => null, error => error)
      // 关联收货单预读完成后才提交占库事务。查询形状变化必须明确失败，不能默挂。
      let timer
      try {
        await Promise.race([snapshot, pending.then(error => { throw error || new Error('撤回先于关联收货单预读完成') }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('未收到关联收货单预读信号')), 5000) })])
      } finally { clearTimeout(timer) }
      await conn.commit()
      const rejection = await pending
      assert.equal(rejection?.code, 'BINDING_SALE_DEPENDENCY')
      const [[po]] = await conn.query('SELECT status FROM purchase_orders WHERE id=?', [f.poId])
      assert.equal(Number(po.status), 2)
    } finally {
      serviceOverride = null
      await other.rollback()
      await other.end()
      await conn.rollback()
      await cleanCommittedFixture(f)
    }
  })
  test('F05 整单释放发现旧快照漏掉的新维度时安全拒绝', async f => {
    const sale = await f.sale(5)
    await conn.commit()
    const other = await mysql.createConnection(databaseOptions)
    try {
      await conn.beginTransaction()
      await conn.query("SELECT id FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=?", [sale.saleId])
      await other.beginTransaction()
      await f.reserve(sale, 5, null, other)
      await other.commit()
      await assert.rejects(re.releaseByRef(conn, 'sale_order', sale.saleId), /预占维度已变化/)
      await conn.rollback()
      assert.equal((await f.stock()).reserved, 5)
    } finally {
      await other.rollback()
      await other.end()
      await conn.rollback()
      await cleanCommittedFixture(f)
    }
  })
  test('整单释放必须先锁所有商品策略、再依序锁残留绑定和预占的库存维度', async f => {
    const sale = await f.sale(4)
    await f.reserve(sale, 4)
    // 旧版本履约已关闭预占，但该维度仍有采购绑定。
    await conn.query('UPDATE stock_reservations SET status=2 WHERE ref_id=? AND product_id=?', [sale.saleId, f.productId])
    const second = await insert("INSERT INTO product_items (code,name,unit) VALUES (?,'释放测试','个')", [unique('P')])
    await insert(`INSERT INTO stock_reservations (product_id,warehouse_id,qty,ref_type,ref_id,ref_no,status)
      VALUES (?,?,1,'sale_order',?,'测试',1)`, [second, wh, sale.saleId])
    await conn.query('UPDATE inventory_stock SET reserved=0 WHERE product_id=? AND warehouse_id=?', [f.productId, wh])
    await conn.query('INSERT INTO inventory_stock (product_id,warehouse_id,quantity,reserved) VALUES (?,?,0,1)', [second, wh])
    const locks = []
    const productPolicy = new Set()
    const trace = { query(sql, params) {
      if (sql.includes('FROM product_items') && sql.includes('FOR SHARE')) {
        for (const id of params[0]) productPolicy.add(Number(id))
      }
      if (/INSERT INTO inventory_stock/.test(sql)) {
        assert.deepEqual([...productPolicy].sort((a,b) => a-b), [f.productId, second], '锁首个库存维度前必须取得全部策略锁')
        locks.push(Number(params[0]))
      }
      return conn.query(sql, params)
    } }
    await re.releaseByRef(trace, 'sale_order', sale.saleId)
    assert.deepEqual(locks, [f.productId, second])
    assert.equal(await f.bindingQty(), 0)
  })
  test('旧快照漏掉只有预计绑定的维度时拒绝整单释放', async f => {
    const sale = await f.sale(5)
    await conn.commit()
    const other = await mysql.createConnection(databaseOptions)
    try {
      await conn.beginTransaction()
      await conn.query('SELECT id FROM sale_order_expected_bindings WHERE sale_order_id=?', [sale.saleId])
      await other.query(`INSERT INTO sale_order_expected_bindings
        (sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id,product_id,warehouse_id,qty)
        VALUES (?,?,?,?,?,?,1)`, [sale.saleId, sale.itemId, f.poId, f.poiId, f.productId, wh])
      await assert.rejects(re.releaseByRef(conn, 'sale_order', sale.saleId), /维度已变化/)
      await conn.rollback()
      assert.equal(await f.bindingQty(), 1)
    } finally {
      await other.end()
      await conn.rollback()
      await cleanCommittedFixture(f)
    }
  })
  for (const mode of ['all', 'partial', 'partialMissingCache']) {
    test(`F05 ${mode}释放与上架/履约按同一库存锁序执行`, async f => {
      const bCode = unique('PB')
      const bId = await insert("INSERT INTO product_items (code,name,unit) VALUES (?,'锁序测试B','个')", [bCode])
      const bPoi = await insert(`INSERT INTO purchase_order_items
        (order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount)
        VALUES (?,?,?,'锁序测试B','个',10,10,100)`, [f.poId, bId, bCode])
      const sale = await f.sale(5)
      const bItem = await insert(`INSERT INTO sale_order_items
        (order_id,warehouse_id,warehouse_name,product_id,product_code,product_name,unit,quantity,unit_price,amount)
        VALUES (?,?,'测试仓库',?,?,'锁序测试B','个',5,20,100)`, [sale.saleId, wh, bId, bCode])
      await f.reserve(sale, 5)
      await re.reserve(conn, { productId: bId, warehouseId: wh, qty: 5, refType: 'sale_order',
        refId: sale.saleId, refItemId: bItem, refNo: '锁序测试', includeExpected: true })
      await conn.commit()
      const puttingAway = await mysql.createConnection(databaseOptions)
      let releasing
      try {
        await puttingAway.beginTransaction()
        await puttingAway.query('SELECT quantity FROM inventory_stock FORCE INDEX (uk_product_wh) WHERE product_id=? AND warehouse_id=? FOR UPDATE', [bId, wh])
        await conn.beginTransaction()
        let attemptedStock
        const attempt = new Promise(resolve => { attemptedStock = resolve })
        const releasingConnection = { query: (sql, params) => {
          if (String(sql).includes('inventory_stock') && Number(params?.[0]) === bId) attemptedStock()
          return conn.query(sql, params)
        } }
        const release = mode === 'all'
          ? re.releaseByRef(releasingConnection, 'sale_order', sale.saleId)
          : re.partialReleaseByProduct(releasingConnection, { refType: 'sale_order', refId: sale.saleId,
            productId: bId, warehouseId: wh, qty: 4 })
        releasing = release.then(() => null, error => error)
        await Promise.race([attempt, new Promise((_, reject) => setTimeout(() => reject(new Error('未到达目标库存锁')), 2000))])
        // 上架在已持库存锁后兑现该采购明细；必须不被释放方先持有的绑定/预占行反锁。
        const concurrentOperation = mode === 'all'
          ? expected.reduceExpectedBindings(puttingAway, { purchaseItemId: bPoi }, 1)
          : re.markFulfilled(puttingAway, 'sale_order', sale.saleId, bId, wh, 1).then(async fulfilled => {
            // 正常履约还会在同一事务按实际核销量扣一次缓存。单独保留只核销明细的旧路径，验证漂移拒绝。
            assert.equal(fulfilled, 1)
            if (mode === 'partial') {
              const [r] = await puttingAway.query(
                'UPDATE inventory_stock SET reserved=reserved-? WHERE product_id=? AND warehouse_id=? AND reserved=5',
                [fulfilled, bId, wh],
              )
              assert.equal(r.affectedRows, 1)
            }
          })
        const putawayError = await concurrentOperation.then(() => null, error => error)
        if (putawayError) await puttingAway.rollback()
        else await puttingAway.commit()
        const releaseError = await releasing
        assert.equal(putawayError, null)
        if (mode === 'partialMissingCache') {
          assert.ok(releaseError, '履约未扣缓存时必须阻止释放')
          assert.ok(mismatch(releaseError))
          await conn.rollback()
        } else {
          assert.equal(releaseError, null)
          await conn.commit()
        }
        const [[balance]] = await conn.query(
          `SELECT reserved,
             (SELECT COALESCE(SUM(qty),0) FROM stock_reservations WHERE product_id=? AND warehouse_id=? AND status=1) active_qty,
             (SELECT COALESCE(SUM(qty),0) FROM sale_order_expected_bindings WHERE product_id=? AND warehouse_id=? AND released_at IS NULL) bound
             FROM inventory_stock WHERE product_id=? AND warehouse_id=?`, [bId, wh, bId, wh, bId, wh],
        )
        assert.deepEqual([+balance.reserved, +balance.active_qty, +balance.bound], mode === 'partialMissingCache' ? [5, 4, 4] : [0, 0, 0])
      } finally {
        await puttingAway.rollback()
        await puttingAway.end()
        if (releasing) await releasing
        await conn.rollback()
        await conn.query('DELETE FROM sale_order_expected_bindings WHERE product_id=?', [bId])
        await conn.query('DELETE FROM stock_reservations WHERE product_id=?', [bId])
        await conn.query('DELETE FROM sale_order_items WHERE product_id=?', [bId])
        await conn.query('DELETE FROM inventory_stock WHERE product_id=?', [bId])
        await conn.query('DELETE FROM product_items WHERE id=?', [bId])
        await cleanCommittedFixture(f)
      }
    })
  }
  let failed = 0
  const [printerBindingsBefore] = await conn.query('SELECT * FROM printer_bindings ORDER BY id')
  try {
    for (const { name, run, isolation } of tests) {
      await beginFixture(isolation)
      try { await run(await fixture()); console.log('PASS', name) }
      catch (error) { failed++; console.error('FAIL', name, error.stack) }
      finally { await conn.rollback() }
    }
    const [printerBindingsAfter] = await conn.query('SELECT * FROM printer_bindings ORDER BY id')
    assert.deepEqual(printerBindingsAfter, printerBindingsBefore, '打印夹具必须完整恢复运行前已有绑定')
  } finally { await conn.end() }
  console.log(`inventory audit: ${tests.length - failed} passed / ${failed} failed; MySQL ${server.version}; fixtures rolled back or exact-ID cleanup`)
  process.exit(failed ? 1 : 0)
}
main().catch(error => { console.error(error); process.exit(1) })
