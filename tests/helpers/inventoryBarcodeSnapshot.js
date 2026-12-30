'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { interleave } = require('./interleaved-read')
const inventory = require('../../backend/src/modules/inventory/inventory.service')

module.exports = async function verifyBarcodeScope(t, pool) {
  const tag = 'BQ' + randomUUID().slice(0, 8).toUpperCase()
  const insert = async (sql, params) => Number((await pool.query(sql, params))[0].insertId)
  const warehouse = code => insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag + code, tag])
  const a = await warehouse('A'), b = await warehouse('B')
  const productId = await insert('INSERT INTO product_items(code,name) VALUES (?,?)', [tag, tag])
  const ref = 'IN' + tag, taskNo = 'WT' + tag
  const source = await insert('INSERT INTO inbound_tasks(warehouse_id,task_no,status) VALUES (?,?,3)', [b, ref])
  const task = await insert('INSERT INTO warehouse_tasks(warehouse_id,task_no,warehouse_name,customer_name,status) VALUES (?,?,?,?,1)', [b, taskNo, tag, tag])
  const box = await insert(
    `INSERT INTO inventory_containers(barcode,product_id,warehouse_id,remaining_qty,inbound_task_id,source_type,source_ref_type,source_ref_id,source_ref_no,remark)
     VALUES (?,?,?,1.25,?,'inbound_task','inbound_task',?,?,?)`,
    [tag, productId, a, source, source, ref, '收货来源 ' + ref],
  )
  t.after(async () => {
    await pool.query('DELETE FROM inventory_containers WHERE id=?', [box])
    await pool.query('DELETE FROM inbound_tasks WHERE id=?', [source])
    await pool.query('DELETE FROM warehouse_tasks WHERE id=?', [task])
    await pool.query('DELETE FROM product_items WHERE id=?', [productId])
    await pool.query('DELETE FROM inventory_warehouses WHERE id IN (?)', [[a, b]])
  })
  const scan = () => inventory.getContainerByBarcode(tag, [a])
  const lookup = async () => (await inventory.queryByBarcode(tag, { scopeWarehouseIds: [a] }))[0]
  const list = async () => (await inventory.getContainers({ productId, scopeWarehouseIds: [a] }))[0]
  const changeSource = id => pool.query('UPDATE inbound_tasks SET warehouse_id=? WHERE id=?', [id, source])
  for (const [label, read, field] of [['作业扫码', scan, 'inboundTaskId'], ['只读查货', lookup, 'remark'], ['库存明细', list, 'sourceRefNo']]) {
    await t.test(label + '按读取条码时的来源仓控制可见字段', async () => {
      await changeSource(b)
      const result = await interleave(/FROM inventory_containers c/, read, () => changeSource(a))
      assert.equal(result.remainingQty, 1.25)
      assert.equal(result[field], null)
      assert.ok(!JSON.stringify(result).includes(ref))
      assert.ok((await read())[field])
    })
  }
  await t.test('跨仓任务号不展示，仍按已锁定处理', async () => {
    await pool.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [task, box])
    const row = await lookup()
    assert.deepEqual([row.locked, row.lockedByTaskId, row.lockedByTaskNo, row.remainingQty], [true, null, null, 1.25])
    assert.ok(!JSON.stringify(row).includes(taskNo))
    await assert.rejects(scan(), { statusCode: 409, code: 'CONTAINER_LOCKED' })
    await assert.rejects(inventory.getContainerByBarcode(tag, [b]), { statusCode: 403 })
  })
  await t.test('本仓有效任务锁保持编号和任务单号', async () => {
    await pool.query('UPDATE warehouse_tasks SET warehouse_id=? WHERE id=?', [a, task])
    for (const row of [await lookup(), await scan()]) assert.deepEqual([row.lockedByTaskId, row.lockedByTaskNo], [task, taskNo])
  })
}
