'use strict'

const assert = require('node:assert/strict')

module.exports = async function checkCreateReplay({ t, pool, req, insert, task, author, ref, a, b, product }) {
  const addShortage = async (wid, suffix) => {
    const id = await task(wid, suffix)
    const lineId = await insert(`INSERT INTO warehouse_task_items(task_id,product_id,product_code,product_name,unit,required_qty)
      VALUES (?,?,?,?,'个',3)`, [id, product, ref, ref])
    return insert(`INSERT INTO warehouse_task_shortages(task_id,task_no,task_item_id,warehouse_id,product_id,required_qty,picked_qty,shortage_qty)
      VALUES (?,?,?,?,?,3,1,2)`, [id, ref + suffix, lineId, wid, product])
  }
  const x = await addShortage(a, 'C1'), y = await addShortage(a, 'C2'), z = await addShortage(b, 'C3')
  const shortage = id => ({ shortageIds: [id] })
  const outbound = warehouseId => ({ warehouseId, submit: false, items: [{ productId: product, quantity: 1 }] })
  const proof = async () => {
    const [[row]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM stock_outbound_orders WHERE warehouse_id IN (?)) AS orders_count,
              (SELECT COUNT(*) FROM inventory_checks WHERE warehouse_id IN (?)) AS checks_count,
              (SELECT COALESCE(SUM(remaining_qty),0) FROM inventory_containers
                WHERE warehouse_id IN (?) AND product_id=? AND status=1 AND deleted_at IS NULL) AS qty`,
      [[a,b], [a,b], [a,b], product],
    )
    const [shortages] = await pool.query('SELECT id,status,stockcheck_id FROM warehouse_task_shortages WHERE id IN (?) ORDER BY id', [[x,y,z]])
    return { ...row, shortages }
  }
  for (const [name, path, action, firstInput, secondInput, field] of [
    ['其他出库', '/api/stock-outbound-orders', 'stock_outbound.create', outbound(a), outbound(b), 'id'],
    ['异常转草稿', '/api/warehouse-tasks/shortages/to-stockcheck-draft', 'shortage.to-stockcheck-draft', shortage(x), shortage(z), 'stockcheckId'],
  ]) {
    const key = ref + '-' + field
    const submit = data => req('POST', path, author, data, undefined, { 'X-Request-Key': key })
    const first = await submit(firstInput)
    assert.equal(first.status, 201, name + ' 首次创建 ' + (first.body.code || ''))
    const id = first.body.data[field]
    const [[row]] = await pool.query('SELECT id,action,resource_id FROM operation_requests WHERE request_key=? AND user_id=?', [key, author.id])
    assert.equal(Number(row.resource_id), id)
    assert.ok(row.action.startsWith(action + '.'))
    const before = await proof()
    await t.test(name + ' 原键重试核对实际绑定列', async () => {
      const retry = await submit(firstInput)
      assert.equal(retry.status, 201)
      assert.equal(retry.body.data[field], id)
      await pool.query('UPDATE operation_requests SET resource_id=resource_id+1 WHERE id=?', [row.id])
      try {
        const bad = await submit(firstInput)
        assert.equal(bad.status, 409)
        assert.equal(bad.body.code, 'WAREHOUSE_WORK_RECEIPT_INVALID')
      } finally { await pool.query('UPDATE operation_requests SET resource_id=? WHERE id=?', [id, row.id]) }
    })
    await pool.query('UPDATE operation_requests SET action=? WHERE id=?', [action, row.id])
    await t.test(name + ' 旧版只能回到原仓与原异常', async () => {
      const valid = await submit(firstInput)
      assert.equal(valid.status, 201)
      assert.equal(valid.body.data[field], id)
      if (field === 'stockcheckId') {
        const other = await submit(shortage(y))
        assert.equal(other.status, 409)
        assert.equal(other.body.code, 'WAREHOUSE_WORK_RECEIPT_INVALID')
      } else {
        for (const patch of [
          { items: [{ productId: product, quantity: 2 }] }, { submit: true }, { reasonType: 'sample' }, { remark: '新申请' },
          ...[{ supplierId: 1 }, { unitPrice: 0.01 }, { remark: '新行' }].map(change => ({ items: [{ ...firstInput.items[0], ...change }] })),
        ]) {
          const other = await submit({ ...firstInput, ...patch })
          assert.equal(other.status, 409)
          assert.equal(other.body.code, 'WAREHOUSE_WORK_RECEIPT_INVALID')
        }
      }
      const mismatch = await submit(secondInput)
      assert.equal(mismatch.status, 409)
      assert.equal(mismatch.body.code, 'WAREHOUSE_WORK_RECEIPT_INVALID')
    })
    await t.test(name + ' 旧版回执在撤仓后不能从另一个仓取回', async () => {
      await pool.query('DELETE FROM user_warehouse_scope WHERE user_id=? AND warehouse_id=?', [author.id, a])
      try {
        const denied = await submit(secondInput)
        assert.equal(denied.status, 403)
        assert.equal(denied.body.code, 'WAREHOUSE_SCOPE_DENIED')
        assert.equal(denied.body.data?.[field], undefined)
      } finally {
        await pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)', [author.id, a])
      }
    })
    assert.deepEqual(await proof(), before)
  }
}
