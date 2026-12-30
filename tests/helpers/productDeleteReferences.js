'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { race } = require('./locationWriteRace')
const products = require('../../backend/src/modules/products/products.service')
const bindings = require('../../backend/src/modules/racks/rack-bindings.service')

async function verifyProductDeletion(t, pool) {
  const tag = 'PD' + randomUUID().slice(0, 7)
  const insert = async (sql, args) => Number((await pool.query(sql, args))[0].insertId)
  const wh = await insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag, tag])
  const rackId = await insert('INSERT INTO warehouse_racks(warehouse_id,code) VALUES (?,?)', [wh, tag])
  const ctx = { pdaWarehouseId: wh, scopeWarehouseIds: [wh] }
  const bind = productId => bindings.bindProductToRack({ rackId, productId }, null, ctx)
  const ids = []
  const product = async () => {
    const id = await insert("INSERT INTO product_items(code,name,unit) VALUES (?,?,'个')", [tag + ids.length, tag])
    ids.push(id)
    return id
  }
  t.after(async () => {
    await pool.query('DELETE FROM product_rack_bindings WHERE rack_id=?', [rackId])
    await pool.query('DELETE FROM warehouse_racks WHERE id=?', [rackId])
    if (ids.length) await pool.query('DELETE FROM product_items WHERE id IN (?)', [ids])
    await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [wh])
  })
  const protectedProduct = async id => {
    await assert.rejects(products.softDelete(id), { statusCode: 409 })
    const [[row]] = await pool.query('SELECT deleted_at FROM product_items WHERE id=?', [id])
    assert.equal(row.deleted_at, null)
  }

  await t.test('PDA 商品定位保留主档，解绑后可删除未使用商品', async () => {
    const id = await product()
    const result = await bind(id)
    await protectedProduct(id)
    await bindings.unbindProduct(result.binding.id, null, ctx)
    await products.softDelete(id)
    await assert.rejects(products.softDelete(id), { statusCode: 404 })
  })
  await t.test('删除核完引用后，不能趁空档再建绑定', async () => {
    const id = await product()
    const blocked = await race(pool, /FROM product_price_history/, () => products.softDelete(id),
      'SELECT id FROM product_items WHERE id=? AND deleted_at IS NULL FOR UPDATE NOWAIT', id, () => bind(id))
    const [[row]] = await pool.query('SELECT COUNT(*) n FROM product_rack_bindings WHERE product_id=?', [id])
    assert.equal(Number(row.n), 0, '商品已删除仍有活跃商品绑定')
    assert.equal(blocked, true)
    await assert.rejects(bind(id), { statusCode: 404 })
  })
  await t.test('当前套件的组件不能删除，停用套件仍保留组件，解除引用后不被历史版本阻拦', async st => {
    const id = await product()
    const kit = await insert('INSERT INTO kit_definitions(code,name) VALUES (?,?)', [tag, tag])
    st.after(async () => {
      await pool.query('UPDATE kit_definitions SET current_version_id=NULL WHERE id=?', [kit])
      await pool.query('DELETE FROM kit_definition_components WHERE product_id=?', [id])
      await pool.query('DELETE FROM kit_definition_versions WHERE kit_id=?', [kit])
      await pool.query('DELETE FROM kit_definitions WHERE id=?', [kit])
    })
    const version = await insert('INSERT INTO kit_definition_versions(kit_id,version_no,reference_unit_price) VALUES (?,1,1)', [kit])
    await pool.query("INSERT INTO kit_definition_components(version_id,product_id,base_qty,reference_price,amount_weight,weight_source,sort_no) VALUES (?,?,1,1,1,'manual',1)", [version, id])
    await pool.query('UPDATE kit_definitions SET current_version_id=? WHERE id=?', [version, kit])
    await protectedProduct(id)
    await pool.query('UPDATE kit_definitions SET is_active=0 WHERE id=?', [kit])
    await protectedProduct(id)
    await pool.query('UPDATE kit_definitions SET deleted_at=NOW() WHERE id=?', [kit])
    await products.softDelete(id)
  })
  await t.test('仅有库存预占时也不能删除商品', async st => {
    const id = await product()
    st.after(() => pool.query('DELETE FROM stock_reservations WHERE product_id=?', [id]))
    await pool.query("INSERT INTO stock_reservations(product_id,warehouse_id,qty,ref_type,ref_id,ref_no) VALUES (?,?,0.01,'sale',?,?)", [id, wh, id, tag])
    await protectedProduct(id)
  })
  await t.test('原有库存引用仍受保护', async st => {
    const id = await product()
    st.after(() => pool.query('DELETE FROM inventory_stock WHERE product_id=?', [id]))
    await pool.query('INSERT INTO inventory_stock(product_id,warehouse_id,quantity) VALUES (?,?,0)', [id, wh])
    await protectedProduct(id)
  })
  await t.test('价目表保留当前商品，已删除价目表不再占用', async st => {
    const id = await product()
    const list = await insert('INSERT INTO price_lists(name) VALUES (?)', [tag])
    st.after(async () => {
      await pool.query('DELETE FROM price_list_items WHERE list_id=?', [list])
      await pool.query('DELETE FROM price_lists WHERE id=?', [list])
    })
    await pool.query("INSERT INTO price_list_items(list_id,product_id,product_code,product_name,unit,sale_price) VALUES (?,?,'P','样品','个',2.01)", [list, id])
    await protectedProduct(id)
    await pool.query('UPDATE price_lists SET deleted_at=NOW() WHERE id=?', [list])
    await products.softDelete(id)
  })

  await t.test('在途供给仍绑定时无法删除，释放后不再占用', async st => {
    const id = await product()
    st.after(() => pool.query('DELETE FROM sale_order_expected_bindings WHERE product_id=?', [id]))
    await pool.query('INSERT INTO sale_order_expected_bindings(sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id,product_id,warehouse_id,qty) VALUES (?,?,?,?,?,?,0.01)',
      [id, id, id, id, id, wh])
    await protectedProduct(id)
    await pool.query('UPDATE sale_order_expected_bindings SET released_at=NOW() WHERE product_id=?', [id])
    await products.softDelete(id)
  })
  await t.test('已退役的历史请购单不能单独阻止删除', async st => {
    const id = await product()
    const req = await insert("INSERT INTO purchase_requisitions(requisition_no,warehouse_id,warehouse_name,applicant_id,applicant_name) VALUES (?,?,'甲',1,'测试员')", [tag, wh])
    st.after(async () => {
      await pool.query('DELETE FROM purchase_requisition_items WHERE requisition_id=?', [req])
      await pool.query('DELETE FROM purchase_requisitions WHERE id=?', [req])
    })
    await pool.query("INSERT INTO purchase_requisition_items(requisition_id,product_id,product_code,product_name,unit,quantity) VALUES (?,?,'P','样品','个',1)", [req, id])
    await products.softDelete(id)
    await assert.rejects(products.softDelete(id), { statusCode: 404 })
  })

  await t.test('删除空白商品只执行三条业务 SQL，单次核验保留原 15 类保护', async st => {
    const id = await product()
    const borrow = pool.getConnection.bind(pool)
    const calls = []
    st.mock.method(pool, 'getConnection', async () => {
      const conn = await borrow()
      const query = conn.query.bind(conn)
      conn.query = (sql, args) => {
        calls.push({ sql, args })
        return query(sql, args)
      }
      return conn
    })
    await products.softDelete(id)
    assert.equal(calls.length, 3)
    for (const { args } of calls) assert.deepEqual(args, [id])
    assert.match(calls[0].sql, /FROM product_items.*FOR UPDATE/)
    assert.match(calls[2].sql, /UPDATE product_items SET deleted_at/)
    for (const table of [
      'sale_order_items', 'purchase_order_items', 'warehouse_task_items', 'inbound_task_items', 'inventory_check_items',
      'purchase_return_items', 'sale_return_items', 'package_items', 'inventory_containers', 'inventory_stock',
      'inventory_logs', 'scan_logs', 'price_change_requests', 'demand_forecasts', 'product_price_history',
    ]) assert.ok(calls[1].sql.includes('FROM ' + table + ' WHERE product_id=target.id)'), table)
    assert.doesNotMatch(calls[1].sql, /purchase_requisition/)
  })

  // 每个商品只有一种业务引用，避免已经有库存或历史单据掩盖缺失的检查。
  const samples = [
    ['其他出库',
      'INSERT INTO stock_outbound_orders(order_no,warehouse_id) VALUES (?,?)',
      'INSERT INTO stock_outbound_order_items(order_id,product_id,required_qty) VALUES (?,?,1)',
      'DELETE FROM stock_outbound_order_items WHERE order_id=?', 'DELETE FROM stock_outbound_orders WHERE id=?'],
    ['调拨',
      "INSERT INTO transfer_orders(order_no,from_warehouse_id,from_warehouse_name,to_warehouse_id,to_warehouse_name,operator_id,operator_name) VALUES (?,?,'甲',1,'乙',1,'测试员')",
      "INSERT INTO transfer_order_items(order_id,product_id,product_code,product_name,unit,quantity) VALUES (?,?,'P','样品','个',1)",
      'DELETE FROM transfer_order_items WHERE order_id=?', 'DELETE FROM transfer_orders WHERE id=?'],
    ['库存处置',
      "INSERT INTO inventory_disposal_orders(disposal_no,warehouse_id,warehouse_name,operator_id,operator_name) VALUES (?,?,'甲',1,'测试员')",
      "INSERT INTO inventory_disposal_items(disposal_id,product_id,product_code,product_name,unit,quantity,dispose_type) VALUES (?,?,'P','样品','个',1,1)",
      'DELETE FROM inventory_disposal_items WHERE disposal_id=?', 'DELETE FROM inventory_disposal_orders WHERE id=?'],
    ['期初库存',
      'INSERT INTO stock_init_batches(batch_no,warehouse_id) VALUES (?,?)',
      'INSERT INTO stock_init_items(batch_id,product_id,row_index,target_qty) VALUES (?,?,1,1)',
      'DELETE FROM stock_init_items WHERE batch_id=?', 'DELETE FROM stock_init_batches WHERE id=?'],
    ['采购计划',
      'INSERT INTO procurement_plans(code,horizon_days,forecast_window,operator_id) VALUES (?,10,30,1)',
      'INSERT INTO procurement_plan_items(plan_id,product_id,warehouse_id) VALUES (?,?,?)',
      'DELETE FROM procurement_plan_items WHERE plan_id=?', 'DELETE FROM procurement_plans WHERE id=?'],
  ]
  for (const [name, header, detail, removeDetail, removeHeader] of samples) {
    await t.test(name + '明细单独保留商品', async st => {
      const id = await product()
      const plan = name === '采购计划'
      const headerId = await insert(header, plan ? [tag] : [tag, wh])
      st.after(async () => {
        await pool.query(removeDetail, [headerId])
        await pool.query(removeHeader, [headerId])
      })
      await pool.query(detail, plan ? [headerId, id, wh] : [headerId, id])
      await protectedProduct(id)
    })
  }
}

module.exports = { verifyProductDeletion }
