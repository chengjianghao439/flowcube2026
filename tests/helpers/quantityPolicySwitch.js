'use strict'
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { assertCanDisableDecimals } = require('../../backend/src/modules/products/products.quantity-policy')

module.exports = async (t, conn) => {
  const tag = randomUUID().slice(0, 12)
  const [goods] = await conn.query("INSERT INTO product_items(code,name,unit,allow_decimal_qty) VALUES (?,'数量核对','米',1)", [tag])
  const pid = goods.insertId
  const [wh] = await conn.query("INSERT INTO inventory_warehouses(code,name) VALUES (?,'测试仓')", [tag])
  await conn.query('SELECT id FROM product_items WHERE id=? FOR UPDATE', [pid])
  // 编号由当前测试库分配。整件余量不触发另一条“库存条码”规则，
  // 从而能单独验证历史标签关联的未结扫描和未结盘盈。
  const [location] = await conn.query("INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES (?,?,'测试位')", [wh.insertId, tag])
  async function box(kind) {
    const barcode = 'I' + tag + kind
    const [row] = await conn.query(`INSERT INTO inventory_containers
      (barcode,product_id,warehouse_id,location_id,unit,initial_qty,remaining_qty,status)
      VALUES (?,?,?,?,'米',1,1,1)`, [barcode, pid, wh.insertId, location.insertId])
    return [row.insertId, barcode]
  }
  const conflict = async label => {
    await assert.rejects(assertCanDisableDecimals(conn, pid), e => e.statusCode === 409
      && e.code === 'PRODUCT_QTY_POLICY_CONFLICT' && e.message.includes(label), label)
  }
  const allowed = () => assertCanDisableDecimals(conn, pid)
  async function sample(name, run) {
    await t.test(name, async () => {
      await conn.query('SAVEPOINT one_document')
      try { await run() } finally { await conn.query('ROLLBACK TO SAVEPOINT one_document') }
    })
  }

  await sample('仅活动的其他出库申请限制切换，价格的小数不计', async () => {
    const [head] = await conn.query('INSERT INTO stock_outbound_orders(order_no,warehouse_id,status) VALUES (?,?,1)', [tag, wh.insertId])
    await conn.query('INSERT INTO stock_outbound_order_items(order_id,product_id,required_qty,unit_price) VALUES (?,?,1,12.1234)', [head.insertId, pid])
    await allowed()
    await conn.query('UPDATE stock_outbound_order_items SET required_qty=0.25 WHERE order_id=?', [head.insertId])
    await conflict('其他出库')
    for (const status of [2, 3, 4]) {
      await conn.query('UPDATE stock_outbound_orders SET status=? WHERE id=?', [status, head.insertId])
      if (status === 2) await conflict('其他出库')
      else await allowed()
    }
    await conn.query('UPDATE stock_outbound_orders SET status=2,deleted_at=NOW() WHERE id=?', [head.insertId])
    await allowed()
  })

  for (const target of ['target', 'verified', 'scans']) {
    await sample('期初各活动阶段核对导入量、核实量和单箱 ' + target, async () => {
      const [head] = await conn.query('INSERT INTO stock_init_batches(batch_no,warehouse_id) VALUES (?,?)', [tag, wh.insertId])
      const [item] = await conn.query(`INSERT INTO stock_init_items
        (batch_id,row_index,product_id,book_qty_snapshot,target_qty,verified_qty,status) VALUES (?,1,?,0.3,?,?,2)`,
      [head.insertId, pid, target === 'target' ? 0.3 : 1, target === 'verified' ? 0.3 : 1])
      if (target === 'scans') {
        await allowed() // 账面快照不写回库存，不能凭历史值阻止关闭。
        await conn.query(`INSERT INTO stock_init_scans
          (batch_id,item_id,entry_type,container_id,barcode,qty) VALUES ?`, [
          [[head.insertId, item.insertId, 'existing', ...await box('A'), 0.3], [head.insertId, item.insertId, 'existing', ...await box('B'), 0.7]],
        ])
      }
      for (const status of [1, 2, 5, 6, 3, 4]) {
        await conn.query('UPDATE stock_init_batches SET status=? WHERE id=?', [status, head.insertId])
        if ([3, 4].includes(status)) await allowed()
        else await conflict(target === 'scans' ? '期初逐箱' : '期初核实')
      }
      await conn.query('UPDATE stock_init_batches SET status=6,deleted_at=NOW() WHERE id=?', [head.insertId])
      await allowed()
    })
  }

  for (const target of ['item', 'scans', 'surplus']) {
    await sample('盘点草稿、进行中、待审批及批准后待落账 ' + target, async () => {
      const [head] = await conn.query(`INSERT INTO inventory_checks
        (check_no,warehouse_id,warehouse_name,operator_id,operator_name) VALUES (?,?,'仓',1,'验收')`, [tag, wh.insertId])
      const [item] = await conn.query(`INSERT INTO inventory_check_items
        (check_id,product_id,product_code,product_name,unit,book_qty,actual_qty,diff_qty) VALUES (?,?,'Q','测试','米',?,1,?)`,
      [head.insertId, pid, target === 'item' ? 0.7 : 1, target === 'item' ? 0.3 : 0])
      if (target === 'scans') {
        await conn.query(`INSERT INTO inventory_check_item_containers (check_item_id,container_id,barcode,counted_qty)
          VALUES (?,?,?,0.7),(?,?,?,0.3)`, [item.insertId, ...await box('C'), item.insertId, ...await box('D')])
      }
      if (target === 'surplus') {
        await conn.query(`INSERT INTO inventory_check_surplus_entries
          (check_id,check_item_id,product_id,location_id,qty,container_id,barcode) VALUES (?,?,?,?,0.3,?,?)`,
        [head.insertId, item.insertId, pid, location.insertId, ...await box('E')])
      }
      for (const status of [4, 5, 0, 1, 2, 3]) {
        await conn.query('UPDATE inventory_checks SET status=? WHERE id=?', [status, head.insertId])
        if ([2, 3].includes(status)) await allowed()
        else await conflict({ item: '盘点', scans: '盘点条码', surplus: '盘盈建标' }[target])
      }
      await conn.query('UPDATE inventory_checks SET status=5,deleted_at=NOW() WHERE id=?', [head.insertId])
      await allowed()
    })
  }
}
