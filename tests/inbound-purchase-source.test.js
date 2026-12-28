'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const p = path.join(__dirname, '../backend/src/modules/inbound-tasks/inbound-purchase-source.js')
const available = fs.existsSync(p)
const source = available ? require(p) : {}
const item = overrides => ({ id: 1, purchase_order_id: 1, purchase_item_id: 11, product_id: 8, source_item_id: 11, source_order_id: 1, source_product_id: 8, ...overrides })
test('来源校验模块存在', () => assert.equal(typeof source.validateSourceItems, 'function'))
for (const [name, rows] of [
  ['无明细', []], ['无采购', [item({ purchase_order_id: null })]],
  ['无采购明细', [item({ purchase_item_id: null })]], ['采购明细不存在', [item({ source_item_id: null })]],
  ['采购订单错配', [item({ source_order_id: 2 })]], ['商品错配', [item({ source_product_id: 9 })]],
  ['非法采购ID', [item({ purchase_order_id: -1 })]],
]) test(name + '拒绝而非静默跳过', { skip: !available }, () => {
  assert.throws(() => source.validateSourceItems(rows), { code: 'INBOUND_PURCHASE_SOURCE_INVALID', statusCode: 409 })
})

// 仅在内存执行生产 SELECT；记录发往 MySQL 的锁读顺序，不模拟真实锁等待。
function inboundSources(t, change = '') {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE purchase_orders(id INTEGER PRIMARY KEY,order_no,status,warehouse_id,deleted_at);
    CREATE TABLE purchase_order_items(id INTEGER PRIMARY KEY,order_id,product_id);
    CREATE TABLE inbound_tasks(id INTEGER PRIMARY KEY,purchase_order_id,warehouse_id,status,deleted_at);
    CREATE TABLE inbound_task_items(id INTEGER PRIMARY KEY,task_id,purchase_order_id,purchase_item_id,product_id);
    CREATE TABLE inventory_containers(id,source_ref_type,source_ref_id,deleted_at,status,inbound_task_item_id);
    INSERT INTO purchase_orders VALUES (1,'PO1',2,8,NULL),(2,'PO2',2,8,NULL);
    INSERT INTO purchase_order_items VALUES (11,1,3),(21,2,4);
    INSERT INTO inbound_tasks VALUES (7,NULL,8,3,NULL),(8,1,9,5,NULL),(9,1,9,3,1);
    INSERT INTO inbound_task_items VALUES (71,7,2,21,4),(72,7,1,11,3),(81,8,1,11,3),(91,9,1,11,3);
    ${change};
    PRAGMA query_only=ON;
  `)
  const locks = []
  return {
    locks,
    async query(sql, args) {
      assert.match(sql, /^\s*SELECT/)
      if (sql.includes('FOR UPDATE')) {
        assert.match(sql, /FROM purchase_orders WHERE id = \?/)
        locks.push(args[0])
      }
      return [db.prepare(sql.replace(/ FOR (UPDATE|SHARE)$/, '')).all(...args)]
    },
  }
}

test('普通及当前读都支持混单来自多个采购单，结算排除已作废和软删收货', async t => {
  const conn = inboundSources(t)
  await source.assertPurchaseOrdersOpen(conn, 7)
  await source.assertPurchaseOrdersOpen(conn, 7, '结束收货', { currentRead: true, warehouseId: 8 })
  assert.deepEqual(conn.locks, [1, 2, 1, 2])
  await source.assertPurchaseSettlementSources(conn, 1)
  await source.assertPurchaseSettlementSources(conn, 2)
})

for (const label of ['收货', '上架', '撤回收货', '结束收货']) {
  test(label + '按任务仓核对每个采购单，第二来源错仓也必须拒绝', async t => {
    const conn = inboundSources(t, 'UPDATE purchase_orders SET warehouse_id=9 WHERE id=2')
    const options = label === '结束收货' ? { currentRead: true, warehouseId: 8 } : {}
    await assert.rejects(source.assertPurchaseOrdersOpen(conn, 7, label, options),
      { statusCode: 409, code: 'INBOUND_PURCHASE_SOURCE_INVALID' })
    assert.deepEqual(conn.locks, [1, 2])
  })
}

for (const [name, change] of [
  ['同采购明细错仓', 'UPDATE inbound_tasks SET warehouse_id=9 WHERE id=7'],
  ['同采购明细错单', 'UPDATE inbound_task_items SET purchase_order_id=2 WHERE id=72'],
  ['同采购明细错品', 'UPDATE inbound_task_items SET product_id=4 WHERE id=72'],
  ['混单中缺采购单', 'UPDATE inbound_task_items SET purchase_order_id=NULL WHERE id=72'],
]) {
  test('采购结算按采购明细反查，' + name + '不可遗漏', async t => {
    const conn = inboundSources(t, change)
    await assert.rejects(source.assertPurchaseSettlementSources(conn, 1),
      { statusCode: 409, code: 'INBOUND_PURCHASE_SOURCE_INVALID' })
    assert.deepEqual(conn.locks, [])
  })
}
test('混单来源去重并按ID排序', { skip: !available }, () => {
  assert.deepEqual(source.validateSourceItems([item({ purchase_order_id: 2, source_order_id: 2 }), item(), item()]), [1, 2])
})
test('空ID直接调用也拒绝', { skip: !available }, async () => {
  await assert.rejects(source.assertPurchaseOrderOpen({ query: () => assert.fail('不得查询') }, null), { code: 'INBOUND_PURCHASE_SOURCE_INVALID' })
})
test('已取消采购仍被拒绝', { skip: !available }, async () => {
  await assert.rejects(source.assertPurchaseOrderOpen({ query: async () => [[{ id: 1, order_no: 'PO-1', status: 4 }]] }, 1), /已取消/)
})
