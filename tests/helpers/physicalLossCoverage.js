'use strict'

const assert = require('node:assert/strict')
const { seedOpening } = require('./stockInitBatchPosting')
const { seedCount } = require('./stockcheckBatchPosting')

module.exports = function registerLossCoverage(test, { conn, operator, unique, warehouse }) {
  for (const kind of ['盘点盘亏', '期初核减', '撤回收货']) {
    for (const mode of ['少记预占', '其他销售的无主绑定', '真实现货预占', '有效采购绑定']) {
      test(kind + '核对' + mode, async f => {
        const ce = require('../../backend/src/engine/containerEngine')
        const wh = warehouse(), ref = unique('LOSS'), productId = f.productId
        const receipt = kind === '撤回收货'
        const qty = receipt ? 5 : 0.02
        const sale = await f.sale(qty)
        if (mode === '有效采购绑定') await f.reserve(sale, qty)
        let execute, state
        if (receipt) {
          const inbound = require('../../backend/src/modules/inbound-tasks/inbound-tasks.void')
          if (mode !== '有效采购绑定') await f.reserve(sale, qty)
          else {
            // 预占另一张采购单的到货。撤回本张收货不应删除或提前兑现那笔绑定。
            const [po] = await conn.query(`INSERT INTO purchase_orders
              (order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,status,operator_id,operator_name)
              VALUES (?,1,'测试供应商',?,'回归仓',2,1,'测试')`, [unique('P'), wh])
            const [item] = await conn.query(`INSERT INTO purchase_order_items
              (order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount)
              VALUES (?,?,?,'测试商品','个',5,1,5)`, [po.insertId, productId, f.code])
            const [moved] = await conn.query(`UPDATE sale_order_expected_bindings SET purchase_order_id=?,purchase_item_id=?
              WHERE sale_order_id=? AND purchase_item_id=? AND released_at IS NULL`, [po.insertId, item.insertId, sale.saleId, f.poiId])
            assert.equal(moved.affectedRows, 1)
          }
          const arrival = await f.receive(qty)
          await arrival.putaway(arrival.containers[0])
          const id = arrival.taskId
          await inbound.requestVoidReceipt(id, { reason: '核对预占保护' }, operator, [wh])
          const [[box]] = await conn.query('SELECT barcode FROM inventory_containers WHERE id=?', [arrival.containers[0]])
          const checked = await inbound.verifyVoidContainer(id, box, operator, { pdaWarehouseId: wh, scopeWarehouseIds: [wh] })
          assert.equal(checked.allVerified, true)
          execute = () => inbound.voidReceipt(id, operator, [wh], { pdaWarehouseId: wh })
          state = () => conn.query('SELECT * FROM inbound_tasks WHERE id=?', [id])
        } else {
          const init = kind === '期初核减'
          const seed = init ? seedOpening : seedCount
          const { id } = await seed(conn, { productId, wh, ref, active: 2, pending: 0 })
          if (init) {
            await ce.syncStockFromContainers(conn, productId, wh)
            const service = require('../../backend/src/modules/import/import.stock-init')
            const { reviewVersion } = await service.getInitBatchById(id, [wh])
            execute = () => service.completeInitBatch(id, operator, { expectedReviewVersion: reviewVersion, requestKey: ref, pdaWarehouseId: wh, scopeWarehouseIds: [wh] })
            state = () => conn.query('SELECT * FROM stock_init_batches WHERE id=?', [id])
          } else {
            const service = require('../../backend/src/modules/stockcheck/stockcheck.service')
            execute = () => service.submit(id, operator, [wh], ref, wh)
            state = () => conn.query('SELECT * FROM inventory_checks WHERE id=?', [id])
          }
          if (mode !== '有效采购绑定') await f.reserve(sale, qty)
        }
        assert.equal((await f.stock()).quantity, qty)
        assert.equal((await f.stock()).reserved, qty)
        assert.equal(await f.bindingQty(), mode === '有效采购绑定' ? qty : 0)
        if (mode === '有效采购绑定') {
          await execute()
          const after = await f.stock()
          assert.deepEqual([after.quantity, after.reserved, await f.bindingQty(sale)], [0, qty, qty])
          return
        }
        if (mode === '少记预占') {
          await conn.query('UPDATE inventory_stock SET reserved=0 WHERE product_id=? AND warehouse_id=?', [productId, wh])
        } else if (mode === '其他销售的无主绑定') {
          const other = await f.sale(qty)
          await conn.query(`INSERT INTO sale_order_expected_bindings
            (sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id,product_id,warehouse_id,qty)
            VALUES (?,?,?,?,?,?,?)`, [other.saleId, other.itemId, f.poId, f.poiId, productId, wh, qty])
        }
        const snapshot = async () => {
          const rows = [(await state())[0]]
          for (const table of ['inventory_containers', 'inventory_stock', 'inventory_logs', 'stock_reservations', 'sale_order_expected_bindings']) {
            rows.push((await conn.query('SELECT * FROM ?? WHERE product_id=? AND warehouse_id=?', [table, productId, wh]))[0])
          }
          rows.push((await conn.query('SELECT * FROM operation_requests WHERE request_key=?', [ref]))[0])
          return rows
        }
        const before = await snapshot()
        if (mode === '真实现货预占') {
          await assert.rejects(execute(), e => e.statusCode === 409 &&
            (receipt ? /预占/.test(e.message) : e.code === 'STOCKCHECK_RESERVED_SHORTAGE'))
        } else {
          await assert.rejects(execute(), { statusCode: 409, code: 'STOCK_RESERVATION_MISMATCH' })
        }
        assert.deepEqual(await snapshot(), before)
      }, kind === '撤回收货' ? 'READ COMMITTED' : 'REPEATABLE READ')
    }
  }
}
