'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { configureTestEnvironment, validateTestEnvironment } = require('./helpers/testEnvironment')
configureTestEnvironment()
const config = validateTestEnvironment()
assert.equal(config.database, 'flowcube_repair20260908_test')
const mysql = require('../backend/node_modules/mysql2/promise')
const { assertOwnedRepairInstance } = require('./helpers/repairInstanceOwnership')
const { audit, checks } = require('../backend/scripts/audit-business-consistency.cjs')

test('一致性扫描：状态口径、真实异常与完整计数', async t => {
  const c = await mysql.createConnection(config)
  // 归属门：本套件在复合命令 smoke:legacy-receivable-repair 内与本批专属库共享连接并写入，
  // 必须在任何写入（含下方 INSERT）之前证明目标库属本批新建的临时容器。
  // 未通过即抛出；此时 `authorized` 仍为 false，finally 只关闭连接，**绝不执行定向删除**。
  let authorized = false
  try {
    await assertOwnedRepairInstance(c, { config })
    authorized = true
    await t.test('所有检查在当前迁移结构上可执行', async () => {
      const r = await audit(c)
      assert.deepEqual(r.checks.filter(x => x.error), [])
    })
    await verifySourceChecks(t, c)
    await verifyMoneyChecks(t, c)
    await verifyKitReceivables(t, c)
    await verifyOrdinaryReceivables(t, c)
    await verifyFrozenPayables(t, c)
    await verifyReservationCoverage(t, c)
    await verifyShipmentEvidence(t, c)
    await verifyContainerBalances(t, c)
    await verifyPartyChecks(t, c)
    await verifyRefundChecks(t, c)
    await verifyReceiptChecks(t, c)
    await c.query("INSERT INTO inbound_tasks(id,task_no,warehouse_id,status,audit_status) VALUES(9001,'TEST-AUDIT-9001',9001,3,0)")
    await c.query("INSERT INTO inbound_task_items(id,task_id,product_id,product_name,ordered_qty,received_qty,putaway_qty) VALUES(9001,9001,9001,'模拟商品',1,1,0)")
    await t.test('待上架且已收未上架，不误报已完成数量缺失', async () => {
      const [rows] = await c.query(checks.find(x => x.id === 'inbound_completed_projection').sql)
      assert.equal(rows.filter(x => x.id === 9001).length, 0)
    })
    await c.query('UPDATE inbound_tasks SET status=4 WHERE id=9001')
    await t.test('已完成却未上架或未结算会被检出', async () => {
      const [rows] = await c.query(checks.find(x => x.id === 'inbound_completed_projection').sql)
      assert.equal(rows.filter(x => x.id === 9001).length, 1)
    })
    await t.test('超过样本上限仍返回完整异常数，扫描不改库存', async () => {
      for (let i = 0; i < 105; i++) await c.query('INSERT INTO inventory_stock(product_id,warehouse_id,quantity,reserved) VALUES(?,9001,1,0)', [9100 + i])
      const result = (await audit(c)).checks.find(x => x.id === 'inventory_stock_projection')
      assert.equal(result.count, 105)
      assert.equal(result.samples.length, 100)
      const [[row]] = await c.query('SELECT SUM(quantity) qty FROM inventory_stock WHERE warehouse_id=9001 AND product_id BETWEEN 9100 AND 9204')
      assert.equal(Number(row.qty), 105)
    })
  } finally {
    // 定向删除失败也必须关连接：嵌套 try/finally，仍尝试后续收尾，任一收尾失败保持非 0、不静默吞。
    try {
      if (authorized) {
        await c.query('DELETE FROM inbound_task_items WHERE id=9001')
        await c.query('DELETE FROM inbound_tasks WHERE id=9001')
        await c.query('DELETE FROM inventory_stock WHERE warehouse_id=9001 AND product_id BETWEEN 9100 AND 9204')
      }
    } finally {
      await c.end()
    }
  }
})

async function checkRows(c, name, first, last) {
  const [rows] = await c.query(checks.find(x => x.id === name).sql)
  return rows.map(r => Number(r.id)).filter(id => id >= first && id <= last).sort((a, b) => a - b)
}

async function withFixture(c, run) {
  // 同连接直接执行原检查 SELECT，避免 audit() 内部另起只读事务提交这些临时业务行。
  await c.beginTransaction()
  try { await run() } finally { await c.rollback() }
}

async function seedPurchase(c) {
  await c.query(`INSERT INTO purchase_orders
    (id,order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,operator_id,operator_name,status,total_amount,deleted_at)
    VALUES (93001,'AUDIT-PO-1',91,'供方',901,'本仓',1,'验收',2,32,NULL),
           (93002,'AUDIT-PO-2',91,'供方',901,'本仓',1,'验收',2,32,NULL),
           (93003,'AUDIT-PO-3',91,'供方',901,'本仓',1,'验收',2,32,NOW())`)
  await c.query(`INSERT INTO purchase_order_items
    (id,order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount)
    VALUES (93101,93001,91,'P91','样品','件',4,8,32),(93102,93002,91,'P91','样品','件',4,8,32),
           (93103,93003,91,'P91','样品','件',4,8,32)`)
}

async function verifySourceChecks(t, c) {
  await t.test('批量应付差异在原扫描时限内完整计数，同单多处来源异常不得放大金额或条数', () => withFixture(c, async () => {
    const count = 6000
    const first = 3000000
    const ids = JSON.stringify(Array.from({ length: count }, (_, i) => first + i))
    await c.query(`INSERT INTO purchase_orders
      (id,order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,operator_id,operator_name,status,total_amount)
      SELECT id,CONCAT('QA-AP-',id),91,'供方',901,'本仓',1,'验收',3,32
      FROM JSON_TABLE(?, '$[*]' COLUMNS (id INT PATH '$')) seq`, [ids])
    const range = [first, first + count]
    await c.query(`INSERT INTO purchase_order_items(id,order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount)
      SELECT id,id,91,'QA','样品','件',4,8,32 FROM purchase_orders WHERE id>=? AND id<?`, range)
    await c.query(`INSERT INTO inbound_tasks(id,task_no,purchase_order_id,warehouse_id,status,audit_status)
      SELECT id,CONCAT('QA-IN-',id),id,901,4,1 FROM purchase_orders WHERE id>=? AND id<?`, range)
    await c.query(`INSERT INTO inbound_task_items
        (task_id,purchase_order_id,purchase_item_id,product_id,product_name,ordered_qty,received_qty,putaway_qty)
      SELECT id,id,id,91,'样品',4,4,4 FROM purchase_orders WHERE id>=? AND id<?`, range)
    // 同一原单既由任务头、明细指向，又有两条异常行。两条不属于有效结算，不能重复计数。
    await c.query('UPDATE inbound_tasks SET warehouse_id=902 WHERE id=?', [first])
    await c.query(`INSERT INTO inbound_task_items
        (task_id,purchase_order_id,purchase_item_id,product_id,product_name,ordered_qty,received_qty,putaway_qty)
      VALUES (?,NULL,?,91,'样品',0,0,0)`, [first, first])
    const sql = checks.find(x => x.id === 'purchase_payable_projection').sql
    const [rows] = await c.query(`SELECT id,expected_amount,review_reason,COUNT(*) OVER() AS n FROM (${sql}) q
      WHERE id>=? AND id<? ORDER BY id LIMIT 100`, range)
    assert.equal(rows.length, 100)
    assert.equal(Number(rows[0].n), count)
    assert.equal(rows[0].review_reason, 'source_identity')
    assert.equal(rows[0].expected_amount, null)
    assert.equal(Number(rows[1].id), first + 1)
    assert.equal(Number(rows[1].expected_amount), 32)
  }))

  await t.test('错仓已审数量和应付同向多算时仍须单独报来源，正确混单与已作废或软删任务不报错', () => withFixture(c, async () => {
    await seedPurchase(c)
    await c.query(`INSERT INTO inbound_tasks(id,task_no,purchase_order_id,warehouse_id,status,audit_status,deleted_at) VALUES
      (93201,'AUDIT-IT-1',NULL,901,4,1,NULL),(93202,'AUDIT-IT-2',93001,902,4,1,NULL),
      (93203,'AUDIT-IT-3',93001,902,5,0,NULL),(93204,'AUDIT-IT-4',93001,902,4,1,NOW()),
      (93205,'AUDIT-IT-5',93002,902,3,0,NULL),(93206,'AUDIT-IT-6',93003,901,3,0,NULL),
      (93207,'AUDIT-IT-7',93001,901,3,0,NULL),(93208,'AUDIT-IT-8',93001,901,3,0,NULL)`)
    await c.query(`INSERT INTO inbound_task_items
      (task_id,purchase_order_id,purchase_item_id,product_id,product_name,ordered_qty,received_qty,putaway_qty) VALUES
      (93201,93001,93101,91,'样品',2,2,2),(93201,93002,93102,91,'样品',2,2,2),
      (93202,93001,93101,91,'样品',2,2,2),(93203,93001,93101,91,'样品',2,2,0),
      (93204,93001,93101,91,'样品',2,2,2),(93205,93002,93102,91,'样品',1,1,0),
      (93206,93003,93103,91,'样品',1,1,0),(93207,93001,93101,92,'错品',1,1,0),
      (93208,93001,93102,91,'样品',1,1,0)`)
    await c.query(`INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,balance)
      VALUES (1,93001,'AUDIT-PO-1','供方',32,32)`)
    const [gross] = await c.query(checks.find(x => x.id === 'purchase_payable_projection').sql)
    assert.equal(gross.some(r => Number(r.id) === 93001), false, '原应付和两次收货均为32，金额相等不足以证明来源')
    assert.deepEqual(await checkRows(c, 'inbound_purchase_link', 93201, 93208), [93202, 93205, 93206, 93207, 93208])
  }))

  await t.test('应付保留原差额疑点，仅来源可靠的旧整分给推算金额，精确一分与空应付都要核查', () => withFixture(c, async () => {
    await seedPurchase(c)
    await c.query("INSERT INTO inbound_tasks(id,task_no,purchase_order_id,warehouse_id,status,audit_status) VALUES (93211,'AUDIT-IT-11',93001,901,4,1)")
    await c.query(`INSERT INTO inbound_task_items
      (task_id,purchase_order_id,purchase_item_id,product_id,product_name,ordered_qty,received_qty,putaway_qty)
      VALUES (93211,93001,93101,91,'样品',4,4,4)`)
    const projected = async () => {
      const [rows] = await c.query(checks.find(x => x.id === 'purchase_payable_projection').sql)
      return rows.filter(r => Number(r.id) === 93001).map(r => [
        r.recorded_amount == null ? null : Number(r.recorded_amount),
        r.expected_amount == null ? null : Number(r.expected_amount),
        r.review_reason ?? null,
      ])
    }
    assert.deepEqual(await projected(), [[null, 32, null]])
    await c.query(`INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,balance)
      VALUES (1,93001,'AUDIT-PO-1','供方',31.99,31.99)`)
    assert.deepEqual(await projected(), [[31.99, 32, null]])
    await c.query('UPDATE payment_records SET total_amount=32,balance=32 WHERE type=1 AND order_id=93001')
    assert.deepEqual(await projected(), [])
    await c.query('UPDATE payment_records SET total_amount=16,balance=16 WHERE type=1 AND order_id=93001')
    await c.query('UPDATE inbound_tasks SET warehouse_id=902 WHERE id=93211')
    assert.deepEqual(await projected(), [[16, null, 'source_identity']])
    await c.query('UPDATE inbound_tasks SET warehouse_id=901 WHERE id=93211')
    const basis = require('../backend/src/modules/purchase/purchase.cash-money').freezeBasis(
      { id: 93001, supplier_id: 91, warehouse_id: 901, total_amount: 32 },
      [{ id: 93101, product_id: 91, unit: '件', quantity: 4, unit_price: 8, amount: 32 }])
    await c.query('UPDATE purchase_orders SET cash_basis=? WHERE id=93001', [JSON.stringify(basis)])
    assert.deepEqual(await projected(), [[16, null, 'frozen_cash_basis']])
    await c.query('UPDATE purchase_orders SET cash_basis=NULL WHERE id=93001')
    await c.query('UPDATE purchase_order_items SET unit_price=8.001 WHERE id=93101')
    assert.deepEqual(await projected(), [[16, null, 'legacy_precision']])
    await c.query('DELETE FROM payment_records WHERE type=1 AND order_id=93001')
    await c.query('UPDATE purchase_order_items SET unit_price=0.01,quantity=1,amount=0.01 WHERE id=93101')
    await c.query('UPDATE purchase_orders SET total_amount=0.01 WHERE id=93001')
    await c.query('UPDATE inbound_task_items SET ordered_qty=1,received_qty=1,putaway_qty=1 WHERE task_id=93211')
    assert.deepEqual(await projected(), [[null, 0.01, null]])
    await c.query('UPDATE inbound_tasks SET audit_status=0 WHERE id=93211')
    assert.deepEqual(await projected(), [])
  }))

  await t.test('采退按有效头和明细归属核对，保留无源文本、空单号及已撤销的历史', () => withFixture(c, async () => {
    await seedPurchase(c)
    // id、原单、原单号、供应商、仓、状态、来源行、商品、软删。
    const cases = [
      [93301, 93001, 'AUDIT-PO-1', 91, 901, 1, 93101, 91, false],
      [93302, 93001, 'AUDIT-PO-1', 91, 902, 2, 93101, 91, false],
      [93303, 93001, 'AUDIT-PO-1', 92, 901, 1, 93101, 91, false],
      [93304, 93001, 'AUDIT-PO-1', 91, 901, 3, 93101, 92, false],
      [93305, 93001, 'AUDIT-PO-1', 91, 901, 1, 93102, 91, false],
      [93306, 93001, 'AUDIT-PO-1', 91, 902, 4, 93101, 91, false],
      [93307, 93001, 'AUDIT-PO-1', 91, 902, 1, 93101, 91, true],
      [93308, 93001, null, 91, 901, 2, 93101, 91, false],
      [93309, null, '历史文本', 91, 901, 1, null, 91, false],
      [93310, 93001, 'AUDIT-PO-2', 91, 901, 1, 93101, 91, false],
      [93311, null, '历史文本', 91, 901, 1, 93101, 91, false],
      [93312, 93001, 'AUDIT-PO-1', 91, 901, 1, null, 91, false],
      [93313, 93003, 'AUDIT-PO-3', 91, 901, 2, 93103, 91, false],
    ]
    await c.query(`INSERT INTO purchase_returns
      (id,return_no,purchase_order_id,purchase_order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,
       status,total_amount,operator_id,operator_name,deleted_at) VALUES ?`,
    [cases.map(([id, po, no, supplier, wh, status, , , deleted]) =>
      [id, 'AUDIT-PR-' + id, po, no, supplier, '供方', wh, '仓库', status, 8, 1, '验收', deleted ? '2026-01-01 00:00:00' : null])])
    await c.query(`INSERT INTO purchase_return_items
      (return_id,purchase_item_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES ?`,
    [cases.map(([id, , , , , , item, product]) => [id, item, product, 'P91', '样品', '件', 1, 8, 8])])
    assert.deepEqual(await checkRows(c, 'purchase_return_source', 93301, 93313),
      [93302, 93303, 93304, 93305, 93310, 93311, 93312, 93313])
  }))

  await t.test('按单据类型、商品和仓库找出预占串单、漏记及孤立采退，历史履行不计入有效量', () => withFixture(c, async () => {
    const first = 96201
    const describe = async () => {
      const sql = checks.find(x => x.id === 'reservation_document_delta')?.sql
      assert.ok(sql, '需要按来源核对销售与采购退货的有效预占')
      const [rows] = await c.query(`SELECT * FROM (${sql}) r WHERE id BETWEEN ? AND ? ORDER BY id,ref_type,product_id,warehouse_id`,
        [first, first + 8])
      return rows.map(r => [r.ref_type, Number(r.id), Number(r.product_id), Number(r.warehouse_id),
        Number(r.required_qty), Number(r.reserved_qty), r.reason])
    }
    const sale = 'sale_order', pr = 'purchase_return'
    await c.query(`INSERT INTO sale_orders
      (id,order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name,status,commercial_model) VALUES ?`,
    [[3, 6, 2, 3, 4, 2].map((status, i) => [first+i, 'AUD-SD-'+i, 901, '合成客户', 901, '本仓', 1, '验收', status, i===5 ? 'kit-v1' : null])])
    await c.query(`INSERT INTO sale_order_items
      (order_id,product_id,product_code,product_name,unit,warehouse_id,quantity,reserved_qty,shipped_qty,unit_price,amount) VALUES ?`,
    [[
      [0, 91, null, 2.10, 1.10], [1, 91, 902, 1, 0], [2, 91, 901, 1, 0],
      [3, 91, 901, 0.1, 0.2], [3, 91, 901, 1.1, 0], [4, 93, 901, 2, 2], [5, 94, 901, 2, 0],
    ].map(([i, product, wh, reserved, shipped]) => [first+i, product, 'A', '样品', '米', wh, 3, reserved, shipped, 1, 3])])
    await c.query(`INSERT INTO purchase_returns
      (id,return_no,supplier_id,supplier_name,warehouse_id,warehouse_name,status,total_amount,operator_id,operator_name,deleted_at) VALUES ?`,
    [[2, 3, 4, 2, 2, 2].map((status, i) => [first+i,'AUD-PRD-'+i,901,'合成供应商',901,'本仓',status,1,1,'验收',i===3 ? '2026-01-01' : null])])
    await c.query(`INSERT INTO purchase_return_items
      (return_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES ?`,
    [[[0,0.1], [0,0.9], [1,1], [2,1], [3,1], [4,1], [5,1]].map(([i,q]) => [first+i,91,'A','样品','米',q,1,q])])
    const entries = [
      [sale,0,91,901,1.01], [pr,0,91,901,0.99],
      [sale,1,91,901,1], [sale,2,91,901,0.3], [sale,2,91,901,0.7], [sale,2,92,902,1],
      [sale,3,91,901,1], [sale,4,93,901,1,2], [sale,5,94,901,1],
      [pr,1,91,901,1,2], [pr,2,91,901,1], [pr,3,91,901,1], [pr,4,91,901,1,3],
      [pr,5,91,901,1,1,'AUD-wrong'], [pr,6,91,901,1],
    ]
    await c.query(`INSERT INTO stock_reservations
      (ref_type,ref_id,product_id,warehouse_id,qty,status,ref_no) VALUES ?`,
    [entries.map(([kind,i,p,w,q,status=1,no]) => [kind,first+i,p,w,q,status,no ?? (kind===sale ? 'AUD-SD-' : 'AUD-PRD-')+i])])
    assert.deepEqual(await describe(), [
      [pr,96201,91,901,1,0.99,'amount'], [sale,96201,91,901,1,1.01,'amount'],
      [sale,96202,91,901,0,1,'amount'], [sale,96202,91,902,1,0,'amount'],
      [pr,96203,91,901,0,1,'source'], [sale,96203,92,902,0,1,'amount'],
      [pr,96204,91,901,0,1,'source'], [sale,96204,91,901,1,1,'line'],
      [pr,96205,91,901,1,0,'amount'], [pr,96206,91,901,1,1,'source'], [pr,96207,91,901,0,1,'source'],
    ])
  }))

  await t.test('已取消销售单不应留有效预占，已占库、拣货、部分占库和已释放不误报', () => withFixture(c, async () => {
    const stages = [1, 2, 3, 4, 5, 6, 5]
    await c.query(`INSERT INTO sale_orders
      (id,order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name,status) VALUES ?`,
    [stages.map((state, i) => [93401 + i, 'AUDIT-SO-' + i, 91, '客户', 901, '本仓', 1, '验收', state])])
    await c.query(`INSERT INTO stock_reservations
      (id,product_id,warehouse_id,qty,ref_type,ref_id,ref_no,status) VALUES ?`,
    [stages.map((_, i) => [93501 + i, 91, 901, 2, 'sale_order', 93401 + i, 'AUDIT-SO-' + i, i === 6 ? 3 : 1])])
    await c.query('INSERT INTO inventory_stock(product_id,warehouse_id,quantity,reserved) VALUES(91,901,30,12)')
    const [balances] = await c.query(checks.find(x => x.id === 'inventory_reserved_projection').sql)
    assert.equal(balances.some(r => Number(r.product_id) === 91 && Number(r.warehouse_id) === 901), false)
    assert.deepEqual(await checkRows(c, 'active_reservation_state', 93501, 93507), [93501, 93504, 93505])
  }))

  await t.test('非空实物锁必须有有效的仓库任务，保留正常作业、调拨在途及已解锁的历史', () => withFixture(c, async () => {
    await c.query(`INSERT INTO warehouse_tasks
      (id,task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,status,deleted_at) VALUES
      (93601,'AUDIT-WT-1',1,'SO1',91,'客户',901,'本仓',3,NULL),
      (93602,'AUDIT-WT-2',2,'SO2',91,'客户',901,'本仓',7,NULL),
      (93603,'AUDIT-WT-3',3,'SO3',91,'客户',901,'本仓',8,NULL),
      (93604,'AUDIT-WT-4',4,'SO4',91,'客户',901,'本仓',3,NOW())`)
    await c.query(`INSERT INTO inventory_containers
      (id,barcode,product_id,warehouse_id,initial_qty,remaining_qty,status,locked_by_task_id,transfer_order_id,deleted_at) VALUES
      (93701,'AUDIT-C-1',91,901,2,2,1,93601,NULL,NULL),(93702,'AUDIT-C-2',91,901,2,2,1,93602,NULL,NULL),
      (93703,'AUDIT-C-3',91,901,2,2,1,93603,NULL,NULL),(93704,'AUDIT-C-4',91,901,2,2,1,93604,NULL,NULL),
      (93705,'AUDIT-C-5',91,901,2,2,1,93605,NULL,NULL),(93706,'AUDIT-C-6',91,901,2,2,4,NULL,93700,NULL),
      (93707,'AUDIT-C-7',91,901,2,2,1,NULL,NULL,NULL),(93708,'AUDIT-C-8',91,901,2,2,1,93605,NULL,NOW()),
      (93709,'AUDIT-C-9',91,901,2,0,2,93602,NULL,NULL)`)
    assert.deepEqual(await checkRows(c, 'task_lock_leak', 93701, 93709), [93702, 93703, 93704, 93705])
  }))
}

async function verifyPartyChecks(t, c) {
  const verify = (name, expected) => t.test('往来归属：' + name, () => withFixture(c, async () => {
    await seedPartyCases(c)
    assert.deepEqual(await checkRows(c, name, 95101, 95199), expected)
  }))
  await verify('payment_party_identity', [95102, 95104])
  await verify('payment_adjustment_identity', [95101, 95103, 95106, 95107, 95199])
  await verify('receipt_entry_identity', [95102, 95103, 95105, 95106, 95107, 95108])
  await verify('statement_party_identity', [95102, 95103, 95104, 95105])
  await verify('sale_return_source', [95102])
}

async function seedPartyCases(c) {
  // 同名、编号跨类型相同、原单保留但手工编号缺失，与真正冲突要区分。
  await c.query(`INSERT INTO sale_orders(id,order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name)
    VALUES(95101,'A-S1',52,'往来',1,'测试仓',1,'测试'),(95102,'A-S2',52,'往来',1,'测试仓',1,'测试')`)
  await c.query(`INSERT INTO purchase_orders(id,order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,operator_id,operator_name)
    VALUES(95103,'A-P3',52,'往来',1,'测试仓',1,'测试'),(95104,'A-P4',52,'往来',1,'测试仓',1,'测试')`)
  await c.query(`INSERT INTO sale_returns(id,return_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name)
    VALUES(95101,'A-RT1',95101,'A-S1',52,'旧称',1,'测试仓',1,'测试'),
          (95102,'A-RT2',95102,'A-S2',53,'往来',1,'测试仓',1,'测试')`)
  await c.query(`INSERT INTO payment_records(id,type,order_id,order_no,party_id,party_name,total_amount,balance) VALUES
    (95101,2,95101,'A-S1',NULL,'旧称',50,50),(95102,2,95102,'A-S2',53,'往来',50,50),
    (95103,1,95103,'A-P3',NULL,'往来',50,50),(95104,1,95104,'A-P4',54,'往来',50,50),
    (95105,2,NULL,'M1',52,'往来',50,50),(95106,2,NULL,'M2',NULL,'往来',50,50),
    (95107,2,NULL,'M3',53,'往来',50,50),(95108,2,NULL,'M4',NULL,'往来',50,50),
    (95109,2,NULL,'M5',52,'往来',50,50),(95110,2,NULL,'M6',52,'往来',50,50),
    (95111,2,NULL,'M7',NULL,'往来',50,50)`)
  // 生效错单位、方向、矛盾的两条旧折让、缺原账。已冲销和历史缺编号不误报。
  await c.query(`INSERT INTO payment_adjustments
    (adjust_no,adjust_type,payment_record_id,party_type,party_id,amount,account_code,business_date,reason,status) VALUES
    ('A-1','discount',95101,2,53,1,'6603',CURDATE(),'测试',1),('A-2','discount',95103,1,54,1,'6603',CURDATE(),'测试',1),
    ('A-3','discount',95105,2,NULL,1,'6603',CURDATE(),'测试',1),('A-4','discount',95105,2,99,1,'6603',CURDATE(),'测试',2),
    ('A-5','discount',95106,2,52,1,'6603',CURDATE(),'测试',1),('A-6','discount',95106,2,53,1,'6603',CURDATE(),'测试',1),
    ('A-7','discount',95107,1,53,1,'6603',CURDATE(),'测试',1),('A-8','discount',95199,2,52,1,'6603',CURDATE(),'测试',1)`)
  await c.query(`INSERT INTO payment_receipts(id,receipt_no,type,party_id,party_name,amount,balance,payment_date) VALUES
    (95101,'AR-1',2,52,'往来',20,20,CURDATE()),(95102,'AR-2',2,53,'往来',20,20,CURDATE()),
    (95103,'AR-3',1,52,'往来',20,20,CURDATE()),(95104,'AR-4',2,NULL,'往来',20,20,CURDATE())`)
  await c.query(`INSERT INTO payment_entries(id,record_id,receipt_id,amount,payment_date) VALUES
    (95101,95101,95101,1,CURDATE()),(95102,95101,95102,1,CURDATE()),(95103,95101,95103,1,CURDATE()),
    (95104,95106,95104,1,CURDATE()),(95105,95106,95101,1,CURDATE()),(95106,95101,95199,1,CURDATE()),
    (95107,95101,95104,1,CURDATE()),(95108,95102,95102,1,CURDATE()),(95109,95101,NULL,1,CURDATE())`)
  await c.query(`INSERT INTO reconciliation_statements(id,statement_no,type,party_id,party_name) VALUES
    (95101,'A-01',2,NULL,'往来'),(95102,'A-02',2,52,'往来'),(95103,'A-03',2,NULL,'往来'),
    (95104,'A-04',2,NULL,'往来'),(95105,'A-05',2,52,'往来'),(95106,'A-06',2,NULL,'往来')`)
  await c.query(`INSERT INTO reconciliation_statement_items(statement_id,record_id,order_no,total_amount) VALUES
    (95101,95101,'A-S1',50),(95102,95106,'M2',50),(95103,95105,'M1',50),(95103,95107,'M3',50),
    (95104,95109,'M5',50),(95104,95108,'M4',50),(95105,95103,'A-P3',50),(95106,95111,'M7',50)`)
}

async function verifyReceiptChecks(t, c) {
  await t.test('单头金额自洽仍能发现分录少计、退款缺证、错方向和孤立往来，期初单独标注', () => withFixture(c, async () => {
    await c.query(`INSERT INTO payment_records(id,type,order_no,party_name,total_amount,balance)
      VALUES(97101,2,'VE-01','核账',500,500),(97102,1,'VE-02','核账',500,500)`)
    const settled = [30.01,5,0,10.01,10.01,0,4.99,0,0,0,0]
    await c.query(`INSERT INTO payment_receipts
      (id,receipt_no,type,party_id,party_name,amount,settled_amount,balance,status,payment_date) VALUES ?`,
    [settled.map((amount, i) => [97101+i,'VR'+(97101+i),[1,7].includes(i) ? 1 : 2,i===1 ? null : 42,
      '核账',100,amount,(100-amount).toFixed(2),amount ? 2 : 1,'2026-08-05'])])
    await c.query(`INSERT INTO payment_entries(record_id,receipt_id,amount,payment_date) VALUES
      (97101,97101,20,CURDATE()),(97101,97101,-5,CURDATE()),(97101,NULL,25,CURDATE()),
      (97101,97103,40,CURDATE()),(97101,97107,4.9901,CURDATE())`)
    await c.query("INSERT INTO finance_accounts(id,code,name) VALUES(97101,'ZV-1','合成核账账户')")
    await c.query(`INSERT INTO finance_account_transactions
      (id,account_id,direction,amount,biz_type,biz_id,biz_no,party_name,balance_after,happened_at) VALUES ?`,
    [[
      [97101,2,10.01,5,97101],[97102,2,5,5,97101],[97103,1,5,10,97102],
      [97104,2,10.01,5,97104],[97105,2,10.01,5,97105],[97106,2,10.01,10,97108],
      [97107,2,10.01,5,97109],[97108,2,10.01,5,97110],[97109,2,10.01,5,97999],
    ].map(([id,direction,amount,type,receipt]) =>
      [id,97101,direction,amount,type,receipt,'VR'+receipt+'-RF','核账',0,'2026-08-05'])])
    await c.query(`INSERT INTO finance_account_transactions
      (id,account_id,direction,amount,biz_type,biz_id,biz_no,party_name,balance_after,happened_at) VALUES
      (97110,97101,2,2,5,97101,'SS-97101','核账',0,'2026-08-05'),
      (97111,97101,1,1,10,NULL,NULL,NULL,0,'2026-08-05')`)
    await c.query(`INSERT INTO refund_orders(id,refund_no,sale_order_id,sale_order_no,customer_name,amount,status,account_id)
      VALUES(97101,'SS-97101',1,'SS-1','核账',2,3,97101)`)
    await c.query(`INSERT INTO party_ledger_events
      (type,party_id,party_name,receipt_id,document_no,event_type,delta,business_date,baseline_key)
      SELECT r.type,IF(f.id=97105,43,r.party_id),r.party_name,r.id,f.biz_no,
        IF(r.type=2,'CUSTOMER_ADVANCE_REFUND','SUPPLIER_ADVANCE_REFUND'),
        IF(f.id=97107,10,f.amount),IF(f.id=97108,'2026-08-06',f.happened_at),CONCAT('advance_refund:',f.id)
      FROM finance_account_transactions f JOIN payment_receipts r ON r.id=f.biz_id
      WHERE f.id BETWEEN 97101 AND 97108 AND f.id<>97104`)
    await c.query(`INSERT INTO party_ledger_events
      (type,party_id,party_name,receipt_id,document_no,event_type,delta,business_date,baseline_key) VALUES
      (2,42,'核账',97104,'VR97104','OPENING_ADVANCE',-89.99,'2026-08-05','receipt:97104'),
      (2,42,'核账',97106,'VR97106-RF','CUSTOMER_ADVANCE_REFUND',5,'2026-08-05','advance_refund:97998')`)
    assert.deepEqual(await checkRows(c,'receipt_arithmetic',97101,97111), [])
    const [rows] = await c.query(checks.find(row => row.id === 'receipt_settlement').sql)
    const byId = new Map(rows.map(row => [Number(row.id), row]))
    assert.deepEqual([...byId.keys()].filter(id => id>=97101 && id<=97111).sort((a,b) => a-b),
      [97103,97104,97105,97106,97107,97108,97109,97110])
    assert.equal(Number(byId.get(97103).entry_amount), 40)
    assert.equal(Number(byId.get(97104).has_opening), 1)
    assert.equal(Number(byId.get(97105).verified_refund), 0)
    assert.equal(Number(byId.get(97106).refund_events), 1)
    assert.equal(Number(byId.get(97107).entry_amount), 4.9901)
    assert.deepEqual(await checkRows(c,'refund_fund_origin',97101,97111), [97104,97105,97106,97107,97108,97109])
    await c.query(`INSERT INTO payment_entries(record_id,receipt_id,amount,payment_date) VALUES
      (97101,97111,0.004,CURDATE()),(97101,97111,-0.004,CURDATE()),(97102,97102,-1,CURDATE())`)
    await c.query('UPDATE payment_receipts SET settled_amount=4,balance=96 WHERE id=97102')
    // 两张单的汇总与账面仍相等。分别核查负净额、互抵的非分分录。
    assert.deepEqual(await checkRows(c,'receipt_settlement',97102,97102), [97102])
    assert.deepEqual(await checkRows(c,'receipt_settlement',97111,97111), [97111])
  }))
}

async function verifyRefundChecks(t, c) {
  await t.test('客户退款关联的应收与原销售单必须同时匹配，历史缺应收和取消单原孤儿告警保留', () => withFixture(c, async () => {
    await seedPartyCases(c)
    await c.query(`INSERT INTO refund_orders(id,refund_no,sale_order_id,sale_order_no,customer_name,amount,status,payment_record_id) VALUES
      (96101,'RF1',95101,'A-S1','旧称',1,1,95101),(96102,'RF2',95101,'A-S1','旧称',1,2,95102),
      (96103,'RF3',95102,'A-S2','旧称',1,3,95102),(96104,'RF4',95101,'A-S1','旧称',1,2,95103),
      (96105,'RF5',95101,'a-s1','旧称',1,3,95101),(96106,'RF6',95101,'A-S1','旧称',1,3,NULL),
      (96107,'RF7',95101,'A-S1','旧称',1,4,95999),(96108,'RF8',95101,'A-S1','旧称',1,4,NULL),
      (96109,'RF9',95101,'A-S1','旧称',1,1,95105),(96110,'RF10',95999,'A-S1','旧称',1,2,95101)`)
    assert.deepEqual(await checkRows(c, 'refund_source', 96101, 96110), [96102,96103,96104,96105,96106,96107,96109,96110])
  }))

  await t.test('逐单核对退货退款资金和负分录，分组不相乘，同编号预收支出单独核实', () => withFixture(c, async () => {
    await seedPartyCases(c)
    const ids = Array.from({ length: 14 }, (_, n) => 96201 + n)
    await c.query(`INSERT INTO refund_orders
      (id,refund_no,sale_order_id,sale_order_no,customer_name,amount,status,payment_record_id,account_id,refund_date) VALUES ?`,
    [ids.map(id => [id,'RF' + id,95101,'A-S1','往来',id === 96213 ? 1.001 : 10.01,
      [96210,96211,96212].includes(id) ? 2 : 3,95101,96201,'2026-08-05'])])
    await c.query("INSERT INTO finance_accounts(id,code,name) VALUES(96201,'ZA-1','核账甲'),(96202,'ZA-2','核账乙')")
    await c.query(`INSERT INTO finance_account_transactions
      (account_id,direction,amount,biz_type,biz_id,biz_no,balance_after,happened_at)
      SELECT IF(id=96203,96202,96201),IF(id=96204,1,2),amount+IF(id=96205,0.0001,0),5,id,refund_no,0,
        IF(id=96206,'2026-08-06','2026-08-05')
      FROM refund_orders WHERE id BETWEEN 96201 AND 96214 AND id NOT IN (96202,96210)`)
    await c.query(`INSERT INTO finance_account_transactions
      (account_id,direction,amount,biz_type,biz_id,biz_no,balance_after,happened_at) VALUES
      (96201,2,10.01,5,96201,'AR-1-RF',0,'2026-08-05'),(96201,2,10.01,5,96214,'RF96214',0,'2026-08-05')`)
    await c.query(`INSERT INTO payment_entries(record_id,amount,payment_date,method,remark)
      SELECT IF(id=96207,95102,95101),IF(id=96208,amount,-amount),'2026-08-05','refund',CONCAT('退货退款 ',refund_no)
      FROM refund_orders WHERE id BETWEEN 96201 AND 96214 AND id NOT IN (96209,96210,96211)`)
    await c.query(`INSERT INTO payment_entries(record_id,amount,payment_date,method,remark)
      VALUES(95101,-10.01,'2026-08-05','refund','退货退款 RF96214')`)
    const [rows] = await c.query(checks.find(row => row.id === 'refund_cash_projection').sql)
    const byId = new Map(rows.map(row => [Number(row.id), row]))
    assert.deepEqual([...byId.keys()].filter(id => ids.includes(id)).sort((a,b) => a-b), ids.filter(id => ![96201,96210].includes(id)))
    assert.equal(Number(byId.get(96214).fund_count), 2)
    assert.equal(Number(byId.get(96214).entry_count), 2)
    assert.equal(Number(byId.get(96205).fund_amount), 10.0101)
  }))

  await t.test('同销售单草稿与已确认合计按分比较，已执行及已取消不再占用在途金额，逐笔识别非分金额', () => withFixture(c, async () => {
    await seedPartyCases(c)
    await c.query('UPDATE payment_records SET paid_amount=10.01,balance=39.99 WHERE id=95101')
    await c.query(`INSERT INTO refund_orders(id,refund_no,sale_order_id,sale_order_no,customer_name,amount,status,payment_record_id) VALUES
      (96301,'F1',95101,'A-S1','往来',10,1,95101),(96302,'F2',95101,'A-S1','往来',0.01,2,95101),
      (96303,'F3',95101,'A-S1','往来',10,3,95101),(96304,'F4',95101,'A-S1','往来',10,4,95101)`)
    const check = () => checkRows(c, 'refund_pending_capacity', 95101, 95101)
    assert.deepEqual(await check(), [])
    await c.query('UPDATE refund_orders SET amount=0.02 WHERE id=96302')
    assert.deepEqual(await check(), [95101])
    await c.query('UPDATE refund_orders SET amount=IF(id=96301,0.004,0.006) WHERE id IN (96301,96302)')
    assert.deepEqual(await check(), [95101])
    await c.query('UPDATE refund_orders SET amount=IF(id=96301,-0.01,0.01) WHERE id IN (96301,96302)')
    assert.deepEqual(await check(), [95101])
  }))
}

async function verifyMoneyChecks(t, c) {
  await t.test('同一四位精度的原账、分录、收付与资金余额，相差 0.0001 仍报告，等值四位数不误报', () => withFixture(c, async () => {
    await c.query(`INSERT INTO payment_records(id,type,order_no,party_name,total_amount,paid_amount,balance,status) VALUES
      (94001,2,'A-001','模拟往来',5.0022,1.0011,4.0011,2),(94002,1,'A-002','模拟往来',5.0022,1.0011,4.0010,2),
      (94003,2,'A-003','模拟往来',5.0022,1.0010,4.0012,2),(94004,1,'A-004','模拟往来',5.0022,1.0012,4.0010,2)`)
    await c.query(`INSERT INTO payment_entries(record_id,amount,payment_date)
      SELECT id,1.0011,'2026-08-08' FROM payment_records WHERE id BETWEEN 94001 AND 94004`)
    await c.query(`INSERT INTO payment_receipts(id,receipt_no,type,party_name,amount,settled_amount,balance,status,payment_date) VALUES
      (94001,'R-001',2,'模拟往来',5.0022,1.0011,4.0011,2,'2026-08-08'),
      (94002,'R-002',1,'模拟往来',5.0022,1.0011,4.0012,2,'2026-08-08'),
      (94003,'R-003',2,'模拟往来',5,6,-1,3,'2026-08-08'),
      (94004,'R-004',1,'模拟往来',5,0,5,3,'2026-08-08'),
      (94005,'R-005',2,'模拟往来',5,-1,6,1,'2026-08-08')`)
    await c.query(`INSERT INTO finance_accounts(id,code,name,opening_balance,current_balance) VALUES
      (94001,'AUD-001','模拟账户一',999999999999.1001,999999999999.2002),
      (94002,'AUD-002','模拟账户二',999999999999.1001,999999999999.2003)`)
    await c.query(`INSERT INTO finance_account_transactions(account_id,direction,amount,biz_type,balance_after,happened_at)
      VALUES(94001,1,0.1001,1,999999999999.2002,'2026-08-08'),(94002,1,0.1001,1,999999999999.2002,'2026-08-08')`)
    assert.deepEqual(await checkRows(c, 'payment_arithmetic', 94001, 94004), [94002])
    assert.deepEqual(await checkRows(c, 'payment_entries_total', 94001, 94004), [94003, 94004])
    assert.deepEqual(await checkRows(c, 'receipt_arithmetic', 94001, 94005), [94002, 94003, 94004, 94005])
    assert.deepEqual(await checkRows(c, 'finance_account_balance', 94001, 94002), [94002])
  }))

  await t.test('月结核销封顶、草稿和零额状态与业务一致，保留超收线索，另检出未封顶与四位差额', () => withFixture(c, async () => {
    await c.query(`INSERT INTO payment_records(id,type,order_no,party_name,total_amount,paid_amount,balance,status) VALUES
      (94101,2,'B-001','模拟往来',1,1,0,3),(94102,2,'B-002','模拟往来',1,1,0,3),
      (94103,2,'B-003','模拟往来',1,1.03,0,3),(94104,2,'B-004','模拟往来',1,1.03,0,3),
      (94105,2,'B-005','模拟往来',0,0,0,3),(94106,2,'B-006','模拟往来',0,0,0,3),
      (94107,2,'B-007','模拟往来',1,0.9,0.1,2),(94108,2,'B-008','模拟往来',1,0.9,0.1,2)`)
    await c.query(`INSERT INTO reconciliation_statements(id,statement_no,type,party_name,total_amount,settled_amount,balance,status)
      VALUES(94101,'S-001',2,'模拟往来',1,1,0,1),(94102,'S-002',2,'模拟往来',1,1,0,2),
      (94103,'S-003',2,'模拟往来',1,1,0,3),(94104,'S-004',2,'模拟往来',1,1.03,0,3),
      (94105,'S-005',2,'模拟往来',0,0,0,3),(94106,'S-006',2,'模拟往来',0,0,0,2),
      (94107,'S-007',2,'模拟往来',1,0.9,0.0999,2),(94108,'S-008',2,'模拟往来',1.0001,0.9,0.1,2),
      (94109,'S-009',2,'模拟往来',0,0,0,2)`)
    await c.query(`INSERT INTO reconciliation_statement_items(statement_id,record_id,order_no,total_amount)
      SELECT id,id,order_no,total_amount FROM payment_records WHERE id BETWEEN 94101 AND 94108`)
    const [rows] = await c.query(checks.find(x => x.id === 'statement_projection').sql)
    const results = rows.filter(r => r.id >= 94101 && r.id <= 94109).sort((a,b) => a.id - b.id)
    assert.deepEqual(results.map(r => Number(r.id)), [94102, 94103, 94104, 94106, 94107, 94108])
    assert.deepEqual(results.map(r => Number(r.projection_mismatch)), [1, 0, 1, 1, 1, 1])
    assert.equal(results[1].review_reason, 'excess_paid')
    assert.equal(Number(results[1].source_paid), 1.03)
    assert.equal(Number(results[1].expected_settled), 1)
    assert.equal(Number(results[2].expected_status), 3)
  }))

  await t.test('发票与凭证一分差额、报销 0.0001 均不漏报', () => withFixture(c, async () => {
    await c.query(`INSERT INTO fin_invoices(id,invoice_type,party_name,invoice_date,amount_no_tax,tax_amount,amount_with_tax) VALUES
      (94201,1,'模拟往来','2026-08-08',0.10,0.20,0.30),(94202,1,'模拟往来','2026-08-08',0.10,0.20,0.29)`)
    await c.query(`INSERT INTO acct_vouchers(id,voucher_no,voucher_date,period,source_type,total_debit,total_credit) VALUES
      (94201,'V-A','2026-08-08','202608','manual',0.01,0.01),(94202,'V-B','2026-08-08','202608','manual',0.01,0.01),
      (94203,'V-C','2026-08-08','202608','manual',0.01,0)`)
    await c.query(`INSERT INTO acct_voucher_entries(voucher_id,line_no,account_id,account_code,account_name,direction,amount) VALUES
      (94201,1,1,'1001','模拟借',1,0.01),(94201,2,2,'1002','模拟贷',2,0.01),(94203,1,1,'1001','模拟借',1,0.01)`)
    await c.query(`INSERT INTO expense_claims(id,claim_no,applicant_id,applicant_name,total_amount) VALUES
      (94201,'E-001',1,'模拟人',0.1001),(94202,'E-002',1,'模拟人',0.1000)`)
    await c.query(`INSERT INTO expense_claim_items(claim_id,category_id,category_name,amount,happened_at) VALUES
      (94201,1,'模拟类',0.1001,'2026-08-08'),(94202,1,'模拟类',0.1001,'2026-08-08')`)
    assert.deepEqual(await checkRows(c, 'invoice_arithmetic', 94201, 94202), [94202])
    assert.deepEqual(await checkRows(c, 'voucher_balance', 94201, 94203), [94202, 94203])
    assert.deepEqual(await checkRows(c, 'expense_amount', 94201, 94202), [94202])
  }))
}

async function verifyReservationCoverage(t, c) {
  await t.test('6000 个商品分开汇总在途预占及实物，3000 处不足仅返回 100 个样本', async t => withFixture(c, async () => {
    const first = 4000000, count = 6000
    const range = [first, first + count]
    await seedPurchase(c)
    await c.query(`INSERT INTO sale_orders
      (id,order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name,status)
      VALUES(94300,'AUD-MANY',91,'客户',901,'本仓',1,'验收',2)`)
    await c.query(`INSERT INTO sale_order_items(id,order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount,warehouse_id)
      SELECT id,94300,id,CONCAT('AUD',id),'模拟商品','米',2,8,16,901
      FROM JSON_TABLE(?, '$[*]' COLUMNS (id INT PATH '$')) seq`,
    [JSON.stringify(Array.from({ length: count }, (_, i) => first + i))])
    await c.query(`INSERT INTO purchase_order_items(id,order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount)
      SELECT id,93001,id,product_code,product_name,unit,1,8,8 FROM sale_order_items WHERE id>=? AND id<?`, range)
    await c.query(`INSERT INTO stock_reservations(product_id,warehouse_id,qty,ref_type,ref_id,ref_no,status)
      SELECT id,901,2,'sale_order',94300,'AUD-MANY',1 FROM sale_order_items WHERE id>=? AND id<?`, range)
    await c.query(`INSERT INTO sale_order_expected_bindings
      (sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id,product_id,warehouse_id,qty)
      SELECT 94300,id,93001,id,id,901,1 FROM sale_order_items WHERE id>=? AND id<?`, range)
    await c.query(`INSERT INTO inventory_containers(barcode,product_id,warehouse_id,initial_qty,remaining_qty,status)
      SELECT CONCAT('AUD-C',id),id,901,1,1,1 FROM sale_order_items WHERE id>=? AND id<? AND MOD(id,2)=0`, range)
    const sql = checks.find(x => x.id === 'reservation_coverage').sql
    const started = Date.now()
    const [rows] = await c.query(`SELECT q.*,COUNT(*) OVER() n FROM (${sql}) q
      WHERE product_id>=? AND product_id<? ORDER BY product_id LIMIT 100`, range)
    t.diagnostic(`实物及在途核对 6000 行用时 ${Date.now() - started} ms`)
    assert.equal(rows.length, 100)
    assert.equal(Number(rows[0].n), count / 2)
    const docSql = checks.find(check => check.id === 'reservation_document_delta')?.sql
    assert.ok(docSql)
    const [documents] = await c.query(`SELECT q.*,COUNT(*) OVER() n FROM (${docSql}) q
      WHERE id=94300 AND ref_type='sale_order' ORDER BY product_id LIMIT 100`)
    assert.equal(documents.length, 100)
    assert.equal(Number(documents[0].n), count)
    assert.ok(documents.every((row, index) => Number(row.product_id) === first + index &&
      Number(row.required_qty) === 0 && Number(row.reserved_qty) === 2 && row.reason === 'amount'))
    assert.ok(rows.every((row, i) => row.reason === 'physical_shortage' && Number(row.product_id) === first + i * 2 + 1
      && Number(row.required_qty) === 1 && Number(row.covered_qty) === 0))
  }))

  await t.test('实物、销售在途和采购退货分别核对，缓存一致也能发现 0.01 的超占', () => withFixture(c, async () => {
    await seedPurchase(c)
    await c.query(`INSERT INTO sale_orders
      (id,order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name,status) VALUES
      (94301,'AUD-S1',91,'客户',902,'分仓',1,'验收',2),(94302,'AUD-S2',91,'客户',901,'本仓',1,'验收',3)`)
    await c.query(`INSERT INTO sale_order_items(id,order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount,warehouse_id)
      VALUES(94401,94301,91,'P91','模拟商品','米',2,8,16,901),(94402,94302,91,'P91','模拟商品','米',1,8,8,901)`)
    await c.query(`INSERT INTO inventory_containers(id,barcode,product_id,warehouse_id,initial_qty,remaining_qty,status,deleted_at) VALUES
      (94501,'AUD-C1',91,901,2.5,2.5,1,NULL),(94502,'AUD-C2',91,901,9,9,1,NOW()),
      (94503,'AUD-C3',91,901,9,9,2,NULL),(94504,'AUD-C4',91,902,9,9,1,NULL)`)
    await c.query('INSERT INTO inventory_stock(product_id,warehouse_id,quantity,reserved) VALUES(91,901,2.5,4)')
    await c.query(`INSERT INTO stock_reservations(id,product_id,warehouse_id,qty,ref_type,ref_id,ref_no,status) VALUES
      (94601,91,901,2,'sale_order',94301,'AUD-S1',1),(94602,91,901,1,'sale_order',94302,'AUD-S2',1),
      (94603,91,901,1,'purchase_return',94301,'AUD-R1',1),(94604,91,901,8,'sale_order',94302,'AUD-S2',2)`)
    await c.query(`INSERT INTO inbound_tasks(id,task_no,purchase_order_id,warehouse_id,status,audit_status,deleted_at)
      VALUES (94701,'AUD-IN1',93001,901,3,0,NULL),(94702,'AUD-IN2',93001,901,5,0,NULL),(94703,'AUD-IN3',93001,901,3,0,NOW())`)
    await c.query(`INSERT INTO inbound_task_items(task_id,purchase_order_id,purchase_item_id,product_id,product_name,ordered_qty,received_qty,putaway_qty)
      VALUES (94701,93001,93101,91,'模拟商品',4,4,2.50),(94702,93001,93101,91,'模拟商品',4,4,4),(94703,93001,93101,91,'模拟商品',4,4,4)`)
    await c.query(`INSERT INTO sale_order_expected_bindings
      (id,sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id,product_id,warehouse_id,qty,released_at) VALUES
      (94801,94301,94401,93001,93101,91,901,1,NULL),(94802,94301,94401,93001,93101,91,901,0.50,NULL),
      (94803,94302,94402,93003,93103,91,901,9,NOW())`)
    const auditSql = checks.find(x => x.id === 'reservation_coverage')?.sql
    assert.ok(auditSql, '需检查预占与预计绑定的实际支撑')
    const findings = async () => {
      const [rows] = await c.query(`SELECT * FROM (${auditSql}) q WHERE product_id=91 AND warehouse_id=901 ORDER BY reason,id`)
      return rows.map(r => [r.reason, Number(r.id), Number(r.required_qty), Number(r.covered_qty)])
    }
    assert.deepEqual(await findings(), [])
    // 已收够但只上架了 2.50，余额 1.50。多承诺 0.01 不得靠其他单的预计量覆盖。
    await c.query('UPDATE sale_order_expected_bindings SET qty=0.51 WHERE id=94802')
    assert.deepEqual(await findings(), [['purchase_shortage', 93101, 1.51, 1.5]])
    await c.query('UPDATE sale_order_expected_bindings SET qty=0.50 WHERE id=94802')
    await c.query('UPDATE inventory_containers SET remaining_qty=2.49 WHERE id=94501')
    await c.query('UPDATE inventory_stock SET quantity=2.49 WHERE warehouse_id=901 AND product_id=91')
    for (const name of ['inventory_reserved_projection', 'inventory_stock_projection']) {
      const [rows] = await c.query(checks.find(x => x.id === name).sql)
      assert.equal(rows.some(r => Number(r.product_id) === 91 && Number(r.warehouse_id) === 901), false)
    }
    assert.deepEqual(await findings(), [['physical_shortage', 0, 2.5, 2.49]])
    await c.query('UPDATE inbound_task_items SET putaway_qty=2.51 WHERE task_id=94701')
    assert.deepEqual(await findings(), [['physical_shortage', 0, 2.51, 2.49], ['purchase_shortage', 93101, 1.50, 1.49]])
    await c.query('UPDATE inbound_task_items SET putaway_qty=2.50 WHERE task_id=94701')
    // 同号的采购退货和同商品的另一销售单均不可替这张销售单承接多余绑定。
    await c.query('UPDATE stock_reservations SET qty=1.49 WHERE id=94601')
    await c.query('UPDATE stock_reservations SET qty=1.51 WHERE id=94602')
    assert.deepEqual(await findings(), [['physical_shortage', 0, 2.51, 2.49], ['sale_excess', 94301, 1.5, 1.49]])
    await c.query('UPDATE sale_order_expected_bindings SET sale_order_item_id=94402 WHERE id=94802')
    assert.deepEqual(await findings(), [['invalid_binding', 94802, 0.5, 0], ['physical_shortage', 0, 3, 2.49]])
    await c.query('UPDATE sale_order_expected_bindings SET sale_order_item_id=94401,purchase_order_id=93002 WHERE id=94802')
    assert.deepEqual(await findings(), [['invalid_binding', 94802, 0.5, 0], ['physical_shortage', 0, 3, 2.49]])
    await c.query('UPDATE sale_order_expected_bindings SET purchase_order_id=93001 WHERE id=94802')
    await c.query('UPDATE purchase_orders SET status=5 WHERE id=93001')
    assert.deepEqual(await findings(), [
      ['invalid_binding', 94801, 1, 0], ['invalid_binding', 94802, 0.5, 0], ['physical_shortage', 0, 4, 2.49],
    ])
    await c.query('UPDATE sale_order_expected_bindings SET released_at=NOW() WHERE id IN (94801,94802)')
    await c.query('UPDATE stock_reservations SET status=3 WHERE id IN (94601,94602,94603)')
    assert.deepEqual(await findings(), [])
    await c.query('UPDATE stock_reservations SET status=1, qty=-0.01 WHERE id=94603')
    assert.deepEqual(await findings(), [['invalid_reservation', 94603, -0.01, 0]])
  }))
}

async function verifyKitReceivables(t, c) {
  await t.test('套单核对用实发分预算、退货和折让，区分一分差额、旧估算与依据待核', () => withFixture(c, async () => {
    const [warehouse] = await c.query("INSERT INTO inventory_warehouses(code,name) VALUES('AUD-KIT-54','合成仓')")
    const wh = warehouse.insertId
    const ids = Array.from({ length: 12 }, (_, i) => 97101 + i)
    await c.query(`INSERT INTO sale_orders
      (id,order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name,
        status,commercial_model,total_amount,discount_amount) VALUES ?`,
    [ids.map(id => [id, 'AUD-KIT-' + id, 91, '客户', wh, '合成仓', 1, '验收', 4, 'kit-v1', 100, 10])])
    await c.query(`INSERT INTO sale_order_items
      (id,order_id,product_id,product_code,product_name,unit,quantity,shipped_qty,unit_price,amount,warehouse_id) VALUES ?`,
    [ids.map(id => [id, id, 19, 'AUD-KIT', '合成品', '件', 1, 1, id === 97107 ? 80 : 100, 100, wh])])
    await c.query(`INSERT INTO warehouse_tasks
      (id,task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,task_type,status) VALUES ?`,
    [ids.map(id => [id, 'AUD-KWT-' + id, id, 'AUD-KIT-' + id, 91, '客户', wh, '合成仓', 'sale_out', 7])])
    await c.query(`INSERT INTO sale_commercial_groups
      (id,order_id,line_key,snapshot_revision,kind,warehouse_id,original_qty,target_qty,unit_price,price_source,gross_amount,metadata_json) VALUES ?`,
    [ids.map(id => [id, id, 'G' + id, 1, 'kit', wh, 1, 1, 100, 'manual', 100, '{}'])])
    await c.query(`INSERT INTO sale_dispatch_groups
      (id,order_id,task_id,group_id,quantity,confirmed_gross,confirmed_at,basis_origin,order_gross_basis,discount_basis) VALUES ?`,
    [ids.map(id => [id, id, id, id, 1, id === 97110 ? '0.01' : 100, id === 97108 ? null : '2026-01-02 12:00:00',
      id === 97105 ? null : 'real_confirmation', id === 97110 ? '0.02' : 100, id === 97110 ? '0.01' : 10])])
    const recorded = [90, 90.01, 89.99, 89.70, 90, 90, 90, 90, 90, 0.01, null, 90]
    await c.query(`INSERT INTO payment_records
      (id,type,order_id,order_no,party_id,party_name,total_amount,balance) VALUES ?`,
    [ids.flatMap((id, i) => recorded[i] == null ? [] : [[id, 2, id, 'AUD-KIT-' + id, 91, '客户', recorded[i], recorded[i]]])])
    await c.query(`INSERT INTO payment_adjustments
      (adjust_no,adjust_type,payment_record_id,party_type,party_id,amount,account_code,business_date,reason,status) VALUES
      ('K-1','discount',97104,2,91,0.10,'6603',CURDATE(),'合成',1),
      ('K-2','discount',97104,2,91,0.20,'6603',CURDATE(),'合成',1),
      ('K-3','discount',97106,2,91,0.30,'6603',CURDATE(),'冲销',2),
      ('K-4','discount',97109,2,92,0.01,'6603',CURDATE(),'错户',1)`)
    await c.query("UPDATE sale_dispatch_groups SET discount_basis=0.0010 WHERE id=97112")
    const [rows] = await c.query(checks.find(x => x.id === 'sale_receivable_projection').sql)
    const found = new Map(rows.filter(r => ids.includes(Number(r.id))).map(r => [Number(r.id), r]))
    console.log('套单只读核对', Array.from(found, ([id, r]) => [id, r.expected_amount, r.review_reason, r.projection_mismatch]))
    assert.deepEqual([...found.keys()].sort(), [97102,97103,97104,97105,97107,97108,97109,97110,97111,97112])
    for (const id of [97102,97103,97111]) {
      assert.equal(Number(found.get(id).expected_amount), 90)
      assert.equal(Number(found.get(id).projection_mismatch), 1)
      assert.equal(found.get(id).review_reason, null)
    }
    for (const [id, amount] of [[97104,89.70],[97107,90],[97110,0.01]]) {
      assert.equal(Number(found.get(id).expected_amount), amount)
      assert.equal(Number(found.get(id).projection_mismatch), 0)
      assert.equal(found.get(id).review_reason, 'legacy_estimate_only')
    }
    for (const [id, reason] of [[97105,'dispatch_basis'], [97108,'missing_dispatch'],
      [97109,'adjustment_source'], [97112,'dispatch_basis']]) {
      assert.equal(found.get(id).expected_amount, null)
      assert.equal(found.get(id).review_reason, reason)
      assert.equal(found.get(id).projection_mismatch, null)
    }
    // 分母足够大时，先做低精度十进制除法会把略大于半分的折扣抹成刚好半分。
    const projection = checks.find(x => x.id === 'sale_receivable_projection').sql
    for (const gross of ['4999999999.99', '5000000000.00']) {
      await c.query('UPDATE sale_dispatch_groups SET order_gross_basis=9999999999.99,discount_basis=0.01,confirmed_gross=? WHERE id=97110', [gross])
      const [extreme] = await c.query(projection)
      assert.equal(Number(extreme.find(r => Number(r.id) === 97110).expected_amount), 4999999999.99)
    }
    // 一张单含两个已出库任务，第二个任务丢了成交凭据，不能把可见的第一批冒充全额。
    await c.query(`INSERT INTO warehouse_tasks
      (task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,task_type,status)
      VALUES('AUD-MISS-WT',97101,'AUD-KIT-97101',91,'客户',?,'合成仓','sale_out',7)`, [wh])
    // 整单改派留下的已失效分组应忽略，但同一任务的任意有效分组未确认均须核实。
    const [group] = await c.query(`INSERT INTO sale_commercial_groups
      (order_id,line_key,snapshot_revision,kind,warehouse_id,original_qty,target_qty,unit_price,price_source,gross_amount,metadata_json)
      VALUES(97106,'EXTRA',1,'kit',?,1,1,100,'manual',100,'{}')`, [wh])
    const [extra] = await c.query(`INSERT INTO sale_dispatch_groups
      (order_id,task_id,group_id,quantity,active) VALUES(97106,97106,?,1,0)`, [group.insertId])
    const [missing] = await c.query(projection)
    assert.equal(missing.some(r => Number(r.id) === 97106), false)
    const partial = missing.find(row => Number(row.id) === 97101)
    assert.equal(partial?.review_reason, 'missing_dispatch')
    assert.equal(partial.expected_amount, null)
    assert.equal(partial.projection_mismatch, null)
    await c.query('UPDATE sale_dispatch_groups SET active=1 WHERE id=?', [extra.insertId])
    const [incomplete] = await c.query(projection)
    assert.equal(incomplete.find(r => Number(r.id) === 97106)?.review_reason, 'missing_dispatch')
  }))
}

async function verifyOrdinaryReceivables(t, c) {
  await t.test('普通单按分预算和真实实发验证应收，逐单隔离证据错误，跨页完整计数', () => withFixture(c, async () => {
    const [warehouse] = await c.query("INSERT INTO inventory_warehouses(name,code) VALUES('合成普通单仓','AUD-ORD')")
    const wh = warehouse.insertId
    const ids = Array.from({ length: 218 }, (_, i) => 98101 + i)
    // 3件×0.365，行入账1.10，折后1.09。实际发2件，应收0.73，旧估算与0.72相差不足一分。
    await c.query(`INSERT INTO sale_orders
      (id,order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name,
        status,cash_policy,total_amount,discount_amount) VALUES ?`,
    [ids.map(id => [id, 'AUD-ORD-' + id, 91, '合成', wh, '合成', 1, '验收', 3, 'cash-cents-v1', 1.1, 0.01])])
    await c.query(`INSERT INTO sale_order_items
      (id,order_id,product_id,product_code,product_name,unit,quantity,shipped_qty,unit_price,amount,warehouse_id) VALUES ?`,
    [ids.map(id => [id, id, 19, 'AUD-ORD', '合成品', '件', 3, 2, 0.365, 1.10, wh])])
    await c.query(`INSERT INTO warehouse_tasks
      (id,task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,task_type,status) VALUES ?`,
    [ids.map(id => [id, 'AUD-OWT-' + id, id, 'AUD-ORD-' + id, 91, '合成', wh, '合成', 'sale_out', 7])])
    await c.query(`INSERT INTO warehouse_task_items
      (task_id,product_id,product_code,product_name,unit,required_qty,picked_qty) VALUES ?`,
    [ids.map(id => [id, 19, 'AUD-ORD', '合成品', '件', 2, id === 98104 ? 1 : 2])])
    await c.query(`INSERT INTO sale_ordinary_return_bases
      (order_id,gross_basis,discount_basis,net_basis,basis_origin,source_snapshot) VALUES ?`,
    [ids.filter(id => id !== 98108).map(id => [id, 1.10, 0.01, 1.09, 'first_real_ship', JSON.stringify({
      version: 2, items: [id === 98115 ? null : { id, productId: id === 98109 ? 20 : 19, warehouseId: wh, quantity: '3.00',
        unitPrice: '0.365', amount: id === 98105 ? '1.11' : '1.10' }],
    })])])
    const recorded = [0.73, 0.72, 0.74, 0.73, 0.73, 0.43, 0.73, 0.73, 0.73, 0.73, 0.7301, null, 0.73, 0.73]
    await c.query(`INSERT INTO payment_records
      (id,type,order_id,order_no,party_id,party_name,total_amount,balance) VALUES ?`,
    [ids.flatMap((id, i) => {
      const amount = i < recorded.length ? recorded[i] : 0.72
      return amount == null ? [] : [[id, 2, id, 'AUD-ORD-' + id, id === 98110 ? 92 : 91, '合成', amount, amount]]
    })])
    await c.query(`INSERT INTO payment_adjustments
      (adjust_no,adjust_type,payment_record_id,party_type,party_id,amount,account_code,business_date,reason,status) VALUES
      ('O-1','discount',98106,2,91,0.10,'6603',CURDATE(),'合成',1),
      ('O-2','discount',98106,2,91,0.20,'6603',CURDATE(),'合成',1),
      ('O-3','discount',98107,2,91,0.30,'6603',CURDATE(),'冲销',2),
      ('O-4','discount',98113,2,92,0.10,'6603',CURDATE(),'错配',1),
      ('O-5','discount',98114,2,91,0.74,'6603',CURDATE(),'超额',1)`)
    const [legacy] = await c.query(checks.find(x => x.id === 'sale_receivable_projection').sql)
    assert.equal(legacy.some(r => Number(r.id) === 98102), false)
    const check = checks.find(x => x.id === 'ordinary_receivable_proof')
    assert.ok(check, '需要按原分预算复核，旧估算无法识别这一分')
    let reads = 0
    const result = await check.scan({ query(sql, args) {
      reads++
      assert.match(sql, /^\s*(SELECT|WITH)\b/i)
      assert.doesNotMatch(sql, /FOR (UPDATE|SHARE)/i)
      return c.query(sql, args)
    } })
    const found = new Map(result.samples.map(row => [Number(row.id), row]))
    console.log('普通单分批只读核对', { orders: ids.length, reads, count: result.count, samples: found.size })
    assert.equal(result.examined, ids.length)
    assert.equal(result.count, 215)
    assert.equal(found.size, 100)
    assert.ok(reads <= 16, '批量读取不能逐单查询')
    const failure = new Error('模拟二次读取中断')
    await assert.rejects(check.scan({ query(sql, args) {
      if (sql.includes('FROM payment_adjustments')) throw failure
      return c.query(sql, args)
    } }), error => error === failure, '查询失败不能伪装为某单缺少依据')
    for (const id of [98101, 98106, 98107]) assert.equal(found.has(id), false)
    for (const id of [98102, 98103, 98112]) {
      assert.equal(+found.get(id).expected_amount, 0.73)
      assert.equal(found.get(id).projection_mismatch, 1)
      assert.equal(found.get(id).review_reason, null)
    }
    for (const [id, reason] of [[98104, 'shipment_source'], [98105, 'cash_basis'], [98108, 'missing_basis'],
      [98109, 'shipment_source'], [98110, 'source_identity'], [98111, 'legacy_precision'],
      [98113, 'adjustment_source'], [98114, 'adjustment_source'], [98115, 'cash_basis']]) {
      assert.equal(found.get(id).review_reason, reason)
      assert.equal(found.get(id).projection_mismatch, null)
      assert.equal(found.get(id).expected_amount, null)
    }
  }))
}

async function verifyFrozenPayables(t, c) {
  await t.test('采购按原行核对已审上架、账款凭据及生效调整。相同总额不代表收货来源相同', () => withFixture(c, async () => {
    const money = require('../backend/src/modules/purchase/purchase.cash-money')
    const ids = Array.from({ length: 218 }, (_, i) => 99101 + i)
    const lines = id => [1, 2].map(n => ({
      id: id * 10 + n, order_id: id, product_id: n, quantity: 1, unit: '件', unit_price: 1, amount: 1,
    }))
    const bases = new Map(ids.map(id => [id, money.freezeBasis({
      id, supplier_id: 91, warehouse_id: 901, total_amount: 2,
    }, lines(id))]))
    await c.query(`INSERT INTO purchase_orders
      (id,order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,operator_id,operator_name,
       status,total_amount,cash_basis) VALUES ?`,
    [ids.map(id => [id, 'AUD-PO-' + id, id === 99105 ? 92 : 91, '合成', 901, '合成', 1, '验收', 3, 2,
      id === 99109 ? null : id === 99116 ? 'null' : JSON.stringify(bases.get(id))])])
    await c.query(`INSERT INTO purchase_order_items
      (id,order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES ?`,
    [ids.flatMap(id => lines(id).map(i => [i.id, id, i.product_id, 'QA' + i.product_id, '样品', '件', 1, 1, 1]))])
    await c.query(`INSERT INTO inbound_tasks(id,task_no,purchase_order_id,warehouse_id,status,audit_status) VALUES ?`,
      [ids.map(id => [id, 'AUD-IB-' + id, id, id === 99106 ? 902 : 901, id === 99110 ? 2 : 4, id === 99110 ? 0 : 1])])
    await c.query(`INSERT INTO inbound_task_items
      (task_id,purchase_order_id,purchase_item_id,product_id,product_name,ordered_qty,received_qty,putaway_qty) VALUES ?`,
    [ids.map(id => [id, id, id * 10 + 1, 1, '样品', 1, id === 99117 ? 2 : 1, id === 99117 ? 2 : 1])])
    await c.query(`INSERT INTO payment_records
      (id,type,order_id,order_no,party_id,party_name,total_amount,balance,cash_projection) VALUES ?`,
    [ids.filter(id => ![99110, 99111].includes(id)).map(id => {
      const quantity = id === 99117 ? 2 : 1
      const itemId = id * 10 + (id === 99104 ? 2 : 1)
      const stored = money.payableProjection(bases.get(id), [{ id: itemId, quantity }], [])
      if (id === 99114) stored.auditedReceived[0] = null
      if (id === 99115) stored.executedReturns = [{ returnId: 88, credit: '0.00', items: [{ purchaseItemId: itemId, quantity: 1 }] }]
      const amount = id === 99102 || id > 99117 ? 0.99 : id === 99103 ? 1.01 : id === 99107 ? 0.70 : quantity
      return [id, 1, id, 'AUD-PO-' + id, [99105, 99118].includes(id) ? 92 : 91, '合成', amount, amount, id === 99112 ? null : JSON.stringify(stored)]
    })])
    await c.query(`INSERT INTO payment_adjustments
      (adjust_no,adjust_type,payment_record_id,party_type,party_id,amount,account_code,business_date,reason,status) VALUES
      ('P-1','discount',99107,1,91,0.10,'6603',CURDATE(),'合成',1),
      ('P-2','discount',99107,1,91,0.20,'6603',CURDATE(),'合成',1),
      ('P-3','discount',99113,1,91,0.30,'6603',CURDATE(),'冲销',2),
      ('P-4','discount',99108,1,92,0.10,'6603',CURDATE(),'错配',1)`)
    const [legacy] = await c.query(checks.find(x => x.id === 'purchase_payable_projection').sql)
    assert.equal(legacy.some(r => Number(r.id) === 99104), false)
    const check = checks.find(x => x.id === 'purchase_payable_proof')
    assert.ok(check, '原应付总额相同，仍要核对实际收货来源')
    let reads = 0
    const result = await check.scan({ query(sql, args) {
      reads++
      assert.match(sql, /^\s*(SELECT|WITH)\b/i)
      assert.doesNotMatch(sql, /FOR (UPDATE|SHARE)/i)
      return c.query(sql, args)
    } })
    const found = new Map(result.samples.map(row => [Number(row.id), row]))
    console.log('采购单分批只读核对', { orders: result.examined, reads, count: result.count, samples: found.size })
    assert.equal(result.examined, ids.length)
    assert.equal(result.count, 213)
    assert.equal(found.size, 100)
    assert.ok(reads <= 18, '采购凭据须批量读取')
    for (const id of [99101, 99107, 99110, 99113, 99117]) assert.equal(found.has(id), false)
    for (const id of [99102, 99103, 99111]) {
      assert.equal(+found.get(id).expected_amount, 1)
      assert.equal(found.get(id).projection_mismatch, 1)
      assert.equal(found.get(id).review_reason, null)
    }
    for (const [id, reason] of [[99104, 'payment_projection'], [99105, 'cash_basis'], [99106, 'receipt_source'],
      [99108, 'adjustment_source'], [99109, 'missing_basis'], [99112, 'payment_projection'],
      [99114, 'payment_projection'], [99115, 'payment_projection'], [99116, 'cash_basis'], [99118, 'source_identity']]) {
      assert.equal(found.get(id).review_reason, reason)
      assert.equal(found.get(id).expected_amount, null)
      assert.equal(found.get(id).projection_mismatch, null)
    }
  }))
}

async function verifyShipmentEvidence(t, c) {
  await t.test('历史任务批量逐箱核对只执行两次查询，返回完整数量与前 100 个异常', t => withFixture(c, async () => {
    const count = 4000, first = 5100000, range = [first, first + count]
    await c.query(`INSERT INTO warehouse_tasks
      (id,task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,task_type,status)
      SELECT id,CONCAT('TRACE-WT',id),id,CONCAT('TRACE-SO',id),91,'合成',903,'仓','sale_out',7
        FROM JSON_TABLE(?, '$[*]' COLUMNS (id INT PATH '$')) seq`,
    [JSON.stringify(Array.from({length:count}, (_,i) => first+i))])
    await c.query(`INSERT INTO sale_order_items (id,order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount,warehouse_id)
      SELECT id,id,id,task_no,'合成','件',1,2,2,warehouse_id FROM warehouse_tasks WHERE id>=? AND id<?`, range)
    await c.query(`INSERT INTO warehouse_task_items (id,task_id,product_id,product_code,product_name,unit,required_qty,picked_qty)
      SELECT id,id,id,task_no,'合成','件',1,1 FROM warehouse_tasks WHERE id>=? AND id<?`, range)
    await c.query(`INSERT INTO scan_logs (task_id,item_id,container_id,barcode,product_id,qty,scan_mode,scan_purpose)
      SELECT id,id,id,task_no,id,1,'整件',1 FROM warehouse_tasks WHERE id>=? AND id<?`, range)
    await c.query(`INSERT INTO inventory_logs
      (product_id,warehouse_id,ref_type,ref_id,move_type,type,container_id,quantity,unit_price,before_qty,after_qty,log_source_type,log_source_ref_id)
      SELECT id,warehouse_id,'warehouse_task',id,8,2,id,1,IF(MOD(id,2)=1,2.0001,2),1,0,'sale_task',id
        FROM warehouse_tasks WHERE id>=? AND id<?`, range)
    let queries = 0
    const started = Date.now()
    const result = await checks.find(x => x.id === 'shipped_container_evidence').scan({
      query(sql, params) { queries++; assert.match(sql, /^\s*(?:SELECT|WITH)\b/); return c.query(sql,params) },
    })
    t.diagnostic('逐箱核对 4000 个任务用时 ' + (Date.now() - started) + ' ms，执行 ' + queries + ' 条 SQL')
    assert.equal(queries, 2)
    assert.equal(result.count,count/2)
    assert.equal(result.samples.length,100)
    assert.ok(result.samples.every((row,i) => row.reason === 'box_price' && Number(row.id)===first+i*2+1))
  }))

  await t.test('逐箱检查核对拣货、最终出库及原行单价，检查额外行和缺行，不跨过日志保留期', () => withFixture(c, async () => {
    const ids = [101101,101102,101103,101104,101105,101106,101107]
    const wh = 81, sku = 11
    await c.query(`INSERT INTO warehouse_tasks
      (id,task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,task_type,return_id,status)
      VALUES ?`, [ids.map((id,i) => [id,'TRACE-'+id,id,'TRACE-SO-'+id,5,'合成',wh,'合成',
      i===1 ? 'purchase_return' : i===2 ? 'sale_return_out' : 'sale_out',i===1 || i===2 ? id : null,i===4 ? 6 : i===5 ? 8 : 7])])
    await c.query('UPDATE warehouse_tasks SET deleted_at=NOW() WHERE id=101107')
    await c.query('UPDATE warehouse_tasks SET created_at=DATE_SUB(NOW(), INTERVAL 40 DAY) WHERE id=101104')
    await c.query(`INSERT INTO warehouse_task_items
      (id,task_id,product_id,product_code,product_name,unit,required_qty,picked_qty,sale_return_item_id)
      VALUES ?`, [ids.slice(0,3).map(id => [id,id,sku,'SKU','合成','个',0.3,0.3,id===101103 ? id : null])])
    await c.query(`INSERT INTO sale_order_items (id,order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount,warehouse_id)
      VALUES (101101,101101,11,'SKU','合成','个',0.3,17.1234,5.14,?)`, [wh])
    await c.query(`INSERT INTO purchase_return_items (id,return_id,product_id,product_code,product_name,unit,quantity,unit_price,amount)
      VALUES (101102,101102,11,'SKU','合成','个',0.3,0,0)`)
    await c.query(`INSERT INTO sale_return_items (id,return_id,product_id,product_code,product_name,unit,quantity,unit_price,amount)
      VALUES (101103,101103,11,'SKU','合成','个',0.3,16,4.8)`)
    const scans = ids.slice(0,3).flatMap(id => [[0.1,1],[0.2,1],[0.3,2],[0.3,3]].map(([q,purpose]) =>
      [id,id,id,'TRACE-I'+id,sku,q,'整件',purpose]))
    await c.query(`INSERT INTO scan_logs (task_id,item_id,container_id,barcode,product_id,qty,scan_mode,scan_purpose) VALUES ?`, [scans])
    await c.query(`INSERT INTO inventory_logs
      (product_id,warehouse_id,ref_type,ref_id,move_type,type,container_id,quantity,unit_price,before_qty,after_qty,log_source_type,log_source_ref_id)
      VALUES ?`, [ids.slice(0,3).map((id,i) => [sku,wh,'warehouse_task',id,8,2,id,0.3,[17.1234,0,16][i],1.3,1,'sale_task',id])])
    const auditCheck = checks.find(x => x.id === 'shipped_container_evidence')
    assert.equal(typeof auditCheck?.scan, 'function')
    const run = async () => {
      const result = await auditCheck.scan(c)
      return result.samples.filter(r => ids.includes(Number(r.id))).map(r => [Number(r.id),r.reason])
    }
    const scanTTL = process.env.SCAN_LOG_TTL_DAYS, logTTL = process.env.INVENTORY_LOG_TTL_DAYS
    try {
      process.env.SCAN_LOG_TTL_DAYS = '30'
      process.env.INVENTORY_LOG_TTL_DAYS = '180'
      const baseline = await auditCheck.scan(c)
      assert.equal(baseline.window_days,30)
      assert.ok(baseline.outside_window >= 1 && baseline.covered_tasks >= 3)
      assert.deepEqual(await run(), [])
      process.env.SCAN_LOG_TTL_DAYS = '180'
      process.env.INVENTORY_LOG_TTL_DAYS = '30'
      assert.deepEqual(await run(), [])
      // 同一箱价差万分之一，另一箱数量不符，第三箱出库前后量偏差百分之一。
      await c.query("UPDATE inventory_logs SET unit_price=17.1235 WHERE ref_type='warehouse_task' AND ref_id=101101")
      await c.query("UPDATE inventory_logs SET quantity=0.29,before_qty=1.29 WHERE ref_type='warehouse_task' AND ref_id=101102")
      await c.query("UPDATE inventory_logs SET after_qty=0.99 WHERE ref_type='warehouse_task' AND ref_id=101103")
      assert.deepEqual(await run(), [[101101,'box_price'],[101102,'box_quantity'],[101103,'log_delta']])
      await c.query("UPDATE inventory_logs SET unit_price=17.1234,warehouse_id=82 WHERE ref_type='warehouse_task' AND ref_id=101101")
      await c.query("UPDATE inventory_logs SET quantity=0.3,before_qty=1.3 WHERE ref_type='warehouse_task' AND ref_id=101102")
      await c.query("UPDATE inventory_logs SET after_qty=1 WHERE ref_type='warehouse_task' AND ref_id=101103")
      await c.query("UPDATE scan_logs SET item_id=101101 WHERE task_id=101103 AND scan_purpose=1")
      await c.query("UPDATE warehouse_task_items SET required_qty=0.31 WHERE id=101102")
      const dirty = await run()
      assert.ok(dirty.some(([id,reason]) => id===101101 && reason==='log_dimension'))
      assert.ok(dirty.some(([id,reason]) => id===101102 && reason==='pick_line'))
      assert.ok(dirty.some(([id,reason]) => id===101103 && reason==='pick_source'))
      await c.query("UPDATE warehouse_task_items SET required_qty=0.3 WHERE id=101102")
      await c.query(`INSERT INTO purchase_return_items (id,return_id,product_id,product_code,product_name,unit,quantity,unit_price,amount)
        VALUES (101108,101102,11,'SKU','合成','个',0.3,0,0)`)
      assert.ok((await run()).some(([id,reason]) => id===101102 && reason==='pick_source'))
      await c.query('UPDATE warehouse_task_items SET purchase_return_item_id=101102 WHERE id=101102')
      assert.equal((await run()).some(([id]) => id===101102),false)
      await c.query("DELETE FROM inventory_logs WHERE ref_type='warehouse_task' AND ref_id=101102")
      assert.ok((await run()).some(([id,reason]) => id===101102 && reason==='box_quantity'))
      process.env.INVENTORY_LOG_TTL_DAYS = '180'
      assert.ok((await run()).some(([id,reason]) => id===101104 && reason==='pick_line'))
    } finally {
      for (const [key,val] of [['SCAN_LOG_TTL_DAYS',scanTTL],['INVENTORY_LOG_TTL_DAYS',logTTL]]) {
        if (val === undefined) delete process.env[key]
        else process.env[key] = val
      }
    }
  }))
}

// 用当前事务上的真实引擎生成双向流水。初始为空和由整件拆出的盒均可补货。
async function verifyContainerBalances(t, c) {
  await t.test('成对流水批量核对完整计数，样本最多一百条', () => withFixture(c, async () => {
    const size = 3000, first = 6100000, invalid = 136
    const boxes = [], movements = []
    for (let i = 0; i < size; i++) {
      const source = first + 2 * i, target = source + 1
      boxes.push([source, 'I' + source, 1, 7, 0, 2, 'transfer', 'transfer', 17],
        [target, 'B' + target, 2, 0, 7, 1, 'manual', 'plastic_box_create', null])
      movements.push([source, source, source, 7], [target, source, source, i < invalid ? 6.99 : 7])
    }
    await c.query(`INSERT INTO inventory_containers
      (id,barcode,container_type,initial_qty,remaining_qty,status,source_type,source_ref_type,source_ref_id,product_id,warehouse_id)
      VALUES ?`, [boxes.map(row => [...row, 6111, 6122])])
    await c.query(`INSERT INTO inventory_logs
      (container_id,ref_id,log_source_ref_id,quantity,product_id,warehouse_id,type,move_type,ref_type,log_source_type,operator_id)
      VALUES ?`, [movements.map(row => [...row, 6111, 6122, 3, 12, 'container_split', 'container_split', 1])])
    const check = checks.find(x => x.id === 'container_quantities')
    const start = Date.now()
    let n = 0
    const result = await check.scan({ query(sql, values) {
      n++
      assert.match(sql, /^\s*(?:SELECT|WITH)\b/)
      return c.query(sql, values)
    } })
    t.diagnostic('核对 3000 个散件盒用时 ' + (Date.now() - start) + ' ms，执行 ' + n + ' 条 SQL')
    assert.equal(n, 2)
    assert.equal(result.reviewed, size)
    assert.equal(result.count, invalid)
    assert.equal(result.explained, size - invalid)
    assert.equal(result.samples.length, 100)
    assert.ok(result.samples.every((r, i) => Number(r.id) === first + i * 2 + 1))
  }))

  await t.test('合法拆合流入可超过盒初始量，按实物方向逐条核对两侧流水', () => withFixture(c, async () => {
    const ce = require('../backend/src/engine/containerEngine')
    const [p] = await c.query("INSERT INTO product_items(code,name,unit,allow_decimal_qty) VALUES('BOX-AUD','调整回归','米',1)")
    const [w] = await c.query("INSERT INTO inventory_warehouses(code,name) VALUES('BOX-AUD','拆合回归仓')")
    const productId = p.insertId, warehouseId = w.insertId
    const whole = qty => ce.createContainer(c, {
      productId, warehouseId, initialQty: qty, unit: '米', sourceType: ce.SOURCE_TYPE.TRANSFER,
      sourceRefId: productId, sourceRefType: 'transfer', containerStatus: ce.CONTAINER_STATUS.ACTIVE,
    })
    const fill = async (targetContainerId, qty) => {
      const src = await whole(qty)
      await ce.splitContainer(c, { containerId: src.containerId, qty, targetContainerId })
      return src.containerId
    }
    const { containerId: box } = await ce.createContainer(c, {
      productId, warehouseId, initialQty: 0, unit: '米', sourceType: 'manual', sourceRefType: 'plastic_box_create',
      barcodePrefix: 'B', containerType: 2, containerStatus: ce.CONTAINER_STATUS.ACTIVE,
    })
    const source = await fill(box, 10.05)
    await fill(box, 3.20)
    await ce.extractFromPlasticBoxToTask(c, { productId, warehouseId, taskId: 3001, boxContainerId: box, qty: 0.05 })
    const original = await whole(9)
    const split = await ce.splitContainer(c, { containerId: original.containerId, qty: 4.50 })
    await ce.confirmSplitContainer(c, { barcode: split.newBarcode, pdaWarehouseId: warehouseId })
    const second = split.newContainerId
    await fill(second, 6)
    const ordinary = (await whole(3)).containerId
    const negative = (await whole(7)).containerId
    const missing = (await whole(8)).containerId
    const selected = [box, second, ordinary, negative, missing]
    const observed = async () => {
      const check = checks.find(x => x.id === 'container_quantities')
      const { samples, reviewed, explained, count } = await check.scan(c)
      assert.equal(reviewed, explained + count)
      return samples.map(row => Number(row.id)).filter(id => selected.includes(id)).sort((a, b) => a - b)
    }
    await c.query('UPDATE inventory_containers SET remaining_qty=3.01 WHERE id=?', [ordinary])
    await c.query('UPDATE inventory_containers SET remaining_qty=-0.01 WHERE id=?', [negative])
    await c.query("UPDATE inventory_containers SET container_type=2,initial_qty=0,barcode='B870011',source_type='manual',source_ref_type='plastic_box_create' WHERE id=?", [missing])
    const flagged = [ordinary, negative, missing]
    const [[totals]] = await c.query('SELECT SUM(remaining_qty) qty FROM inventory_containers WHERE id IN (?,?)', [box, second])
    assert.equal(Number(totals.qty), 23.7)
    assert.deepEqual(await observed(), flagged)
    const vary = async (sql, params, expected = [box, ...flagged]) => {
      await c.query('SAVEPOINT change_one_fact')
      try {
        const [changed] = await c.query(sql, params)
        assert.equal(changed.affectedRows, 1)
        assert.deepEqual(await observed(), expected)
      } finally { await c.query('ROLLBACK TO SAVEPOINT change_one_fact') }
    }
    const sourceLine = ' WHERE ref_type=\'container_split\' AND ref_id=? AND container_id=?'
    await vary('DELETE FROM inventory_logs' + sourceLine, [source, source])
    await vary('UPDATE inventory_logs SET quantity=10.04' + sourceLine, [source, source])
    await vary('UPDATE inventory_logs SET warehouse_id=warehouse_id+1' + sourceLine, [source, source])
    await vary('UPDATE inventory_logs SET product_id=product_id+1' + sourceLine, [source, box])
    await vary('UPDATE inventory_logs SET after_qty=before_qty+1' + sourceLine, [source, box])
    await vary('UPDATE inventory_logs SET log_source_ref_id=0' + sourceLine, [source, source])
    await vary('UPDATE inventory_logs SET created_at=DATE_SUB(NOW(),INTERVAL 1 DAY)' + sourceLine, [source, box])
    await vary('UPDATE inventory_containers SET has_transfer_history=1 WHERE id=?', [box])
    await vary('UPDATE inventory_containers SET initial_qty=10.04 WHERE id=?', [source])
    await vary('UPDATE inventory_containers SET remaining_qty=13.19 WHERE id=?', [box])
    await vary('UPDATE inventory_containers SET remaining_qty=13.21 WHERE id=?', [box])
    await vary('UPDATE inventory_containers SET status=1, remaining_qty=1 WHERE id=?', [source])
    await vary('UPDATE inventory_containers SET created_at=DATE_SUB(NOW(), INTERVAL 400 DAY) WHERE id=?', [box])
    await vary('UPDATE inventory_containers SET initial_qty=4.49 WHERE id=?', [second], [second, ...flagged])
    await vary('UPDATE inventory_containers SET deleted_at=NOW() WHERE id=?', [ordinary], [negative, missing])
    await vary(`INSERT INTO inventory_logs (container_id,product_id,warehouse_id,move_type,type,ref_type,ref_id,
        log_source_type,log_source_ref_id,quantity,before_qty,after_qty)
      SELECT container_id,product_id,warehouse_id,move_type,type,ref_type,ref_id,log_source_type,log_source_ref_id,
        quantity,before_qty,after_qty FROM inventory_logs` + sourceLine, [source, box])
  }))
}
