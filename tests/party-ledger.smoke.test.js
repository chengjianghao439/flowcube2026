'use strict'
const { test } = require('node:test')
const { randomBytes } = require('node:crypto')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { configureTestEnvironment, validateTestEnvironment } = require('./helpers/testEnvironment')
configureTestEnvironment()
const config = validateTestEnvironment()
const mysql = require('../backend/node_modules/mysql2/promise')

test('往来明细：启用前结转与启用后逐笔变化', async t => {
  const file = path.join(__dirname, '../backend/src/database/238_party_ledger.sql')
  assert.ok(fs.existsSync(file), '需要往来明细迁移及事务记账')
  const c = await mysql.createConnection({ ...config, multipleStatements: true, dateStrings: true })
  try {
    const [[{ count }]] = await c.query("SELECT COUNT(*) count FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='party_ledger_events'")
    assert.equal(Number(count), 1, '测试库须显式完成迁移')
    const svc = require('../backend/src/modules/payments/party-ledger.service')
    await c.beginTransaction()
    const [customer] = await c.query("INSERT INTO sale_customers(code,name) VALUES(LEFT(UUID(),30),'往来回归客户')")
    const [other] = await c.query("INSERT INTO sale_customers(code,name) VALUES(LEFT(UUID(),30),'往来回归客户二')")
    const partyId = customer.insertId
    const [order] = await c.query("INSERT INTO sale_orders(order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES(LEFT(UUID(),30),?,'往来回归客户',1,'测试仓',1,'回归')", [partyId])
    const [record] = await c.query("INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,balance) VALUES(2,?,'LEDGER-SALE','往来回归客户',1000,1000)", [order.insertId])
    const recordId = record.insertId
    const query = extra => svc.findLedger({ type: 2, partyId, ...extra }, c)
    await t.test('关联客户 ID 精确归属，其他客户不可见', async () => {
      const data = await query()
      assert.equal(data.summary.closingBalance, 1000)
      assert.equal((await svc.findLedger({ type: 2, partyId: other.insertId }, c)).pagination.total, 0)
    })
    await t.test('汇款含预收，随后核销不重复减少余额', async () => {
      const [receipt] = await c.query("INSERT INTO payment_receipts(receipt_no,type,party_id,party_name,amount,balance,payment_date) VALUES(LEFT(UUID(),30),2,?,'往来回归客户',1200,1200,CURDATE())", [partyId])
      assert.equal((await query()).summary.closingBalance, -200)
      await c.query('UPDATE payment_records SET paid_amount=1000,balance=0 WHERE id=?', [recordId])
      await c.query('INSERT INTO payment_entries(record_id,receipt_id,amount,payment_date) VALUES(?,?,1000,CURDATE())', [recordId, receipt.insertId])
      await c.query('UPDATE payment_receipts SET settled_amount=1000,balance=200 WHERE id=?', [receipt.insertId])
      assert.equal((await query()).summary.closingBalance, -200)
      assert.equal((await query()).pagination.total, 2)
    })
    await t.test('退款增加往来余额，退货减少账款，各记一次', async () => {
      await c.query('UPDATE payment_records SET paid_amount=800,balance=200 WHERE id=?', [recordId])
      await c.query('INSERT INTO payment_entries(record_id,amount,payment_date) VALUES(?,-200,CURDATE())', [recordId])
      await c.query('UPDATE payment_records SET total_amount=800,balance=0 WHERE id=?', [recordId])
      const data = await query()
      assert.equal(data.summary.closingBalance, -200)
      assert.deepEqual(data.list.map(r => r.balanceAfter), [1000, -200, 0, -200])
    })
    await t.test('翻页保持同一事件边界，并返回完整期初/本期合计', async () => {
      const first = await query({ pageSize: 2 })
      await c.query('UPDATE payment_records SET total_amount=850,balance=50 WHERE id=?', [recordId])
      const second = await query({ pageSize: 2, page: 2, snapshotId: first.snapshotId })
      assert.equal(second.pagination.total, 4)
      assert.equal(second.summary.closingBalance, -200)
      assert.equal(second.list[0].balanceAfter, 0)
      assert.equal((await query()).summary.closingBalance, -150)
    })
    await t.test('单据更名不改变既有流水归属；无金额变化不记账', async () => {
      await c.query("UPDATE sale_customers SET name='往来回归更名' WHERE id=?", [partyId])
      await c.query('UPDATE payment_records SET confirm_status=1 WHERE id=?', [recordId])
      assert.equal((await query()).pagination.total, 5)
      assert.equal((await query()).party.name, '往来回归更名')
    })
    await t.test('更名旧单以稳定 ID 收款，同名单位不得混核', async () => {
      const { resolveReceiptParty } = require('../backend/src/modules/payments/party-identity')
      const resolved = await resolveReceiptParty(c, { type: 2, partyName: '往来回归客户', allocations: [{ recordId, amount: 1 }] })
      assert.equal(resolved, partyId)
      await assert.rejects(resolveReceiptParty(c, { type: 2, partyId: other.insertId, partyName: '往来回归客户', allocations: [{ recordId, amount: 1 }] }), /往来单位/)
    })
    await t.test('旧客户端新收付款拒绝唯一已删往来，按原账核销仍沿用原归属', async () => {
      const { resolveReceiptParty } = require('../backend/src/modules/payments/party-identity')
      await c.query('SAVEPOINT name_only_receipts')
      try {
        for (const [type, table] of [[1, 'supply_suppliers'], [2, 'sale_customers']]) {
          const [[{ partyName }]] = await c.query('SELECT UUID() AS partyName')
          const [created] = await c.query(`INSERT INTO ${table}(code,name,is_active) VALUES(LEFT(UUID(),30),?,0)`, [partyName])
          const input = { type, partyName }
          assert.equal(await resolveReceiptParty(c, input), created.insertId)
          await c.query(`UPDATE ${table} SET deleted_at=NOW() WHERE id=?`, [created.insertId])
          await assert.rejects(resolveReceiptParty(c, input), /已删除.*核对/)
          await c.query(`INSERT INTO ${table}(code,name) VALUES(LEFT(UUID(),30),?)`, [partyName])
          assert.equal(await resolveReceiptParty(c, input), null)
        }
        await c.query('UPDATE sale_customers SET deleted_at=NOW() WHERE id=?', [partyId])
        assert.equal(await resolveReceiptParty(c, {
          type: 2, partyName: '往来回归客户', allocations: [{ recordId, amount: 1 }],
        }), partyId)
      } finally {
        await c.query('ROLLBACK TO SAVEPOINT name_only_receipts')
      }
    })
    await t.test('小满 03 改名历史单只归原客户，另一编号即使名称相同也不纳入', async () => {
      const statements = require('../backend/src/modules/payments/reconciliation-statements.service')
      const { SETTLEMENT_TYPE } = require('../backend/src/constants/settlementType')
      await c.query('SAVEPOINT before_candidates')
      try {
        await c.query('UPDATE payment_records SET settlement_type=? WHERE id=?', [SETTLEMENT_TYPE.MONTHLY, recordId])
        const lookup = id => statements.listCandidates({type:2,partyId:id,partyName:'往来回归更名'},c)
        assert.ok((await lookup(partyId)).some(r=>r.id===recordId && r.partyId===partyId))
        assert.ok(!(await lookup(other.insertId)).some(r=>r.id===recordId))
        assert.ok(!(await statements.listCandidates({type:1,partyId}, c)).some(r=>r.id===recordId))
      } finally {
        await c.query('ROLLBACK TO SAVEPOINT before_candidates')
      }
    })
    await t.test('事务回滚同时撤销明细', async () => {
      await c.query('SAVEPOINT ledger_check')
      await c.query('UPDATE payment_records SET total_amount=900 WHERE id=?', [recordId])
      assert.equal((await query()).summary.closingBalance, -100)
      await c.query('ROLLBACK TO SAVEPOINT ledger_check')
      assert.equal((await query()).summary.closingBalance, -150)
    })
    await t.test('未归属汇款不能按同名猜归属，也不能核销已知单位账款', async () => {
      const { assertAllocationParty } = require('../backend/src/modules/payments/party-identity')
      const before = (await query()).summary.closingBalance
      const [receipt] = await c.query("INSERT INTO payment_receipts(receipt_no,type,party_name,amount,balance,payment_date) VALUES(LEFT(UUID(),30),2,'往来回归更名',10,10,CURDATE())")
      const [[event]] = await c.query('SELECT party_id FROM party_ledger_events WHERE receipt_id=?', [receipt.insertId])
      assert.equal(event.party_id,null)
      assert.equal((await query()).summary.closingBalance,before)
      await assert.rejects(assertAllocationParty(c,recordId,{type:2,party_id:null}),/归属/)
      await assertAllocationParty(c,recordId,{type:2,party_id:partyId})
      const [manual] = await c.query("INSERT INTO payment_records(type,order_no,party_name,total_amount,balance) VALUES(2,'MANUAL','往来回归更名',10,10)")
      await assertAllocationParty(c,manual.insertId,{type:2,party_id:null})
      await assert.rejects(assertAllocationParty(c,manual.insertId,{type:2,party_id:partyId}),/归属/)
    })
    await t.test('往来归属按原单与账款双向核对，收付两侧不接受相互冲突的编号', async () => {
      const { assertAllocationParty, resolveReceiptParty, recordParties } = require('../backend/src/modules/payments/party-identity')
      await c.query('SAVEPOINT owner_conflicts')
      try {
        const [supplier] = await c.query("INSERT INTO supply_suppliers(code,name) VALUES(LEFT(UUID(),30),'往来回归供应商')")
        const [another] = await c.query("INSERT INTO supply_suppliers(code,name) VALUES(LEFT(UUID(),30),'另一供应商')")
        const [purchase] = await c.query("INSERT INTO purchase_orders(order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES(LEFT(UUID(),30),?,'往来回归供应商',1,'测试仓',1,'回归')", [supplier.insertId])
        const [payable] = await c.query("INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,balance) VALUES(1,?,'LEDGER-PO','往来回归供应商',5,5)", [purchase.insertId])
        for (const [type, id, source, conflict] of [
          [1, payable.insertId, supplier.insertId, another.insertId], [2, recordId, partyId, other.insertId],
        ]) {
          const allocations = [{ recordId: id, amount: 1 }]
          assert.deepEqual(await recordParties(c, [id, -1, id], type), [source, null, source])
          await c.query('UPDATE payment_records SET party_id=? WHERE id=?', [source, id])
          await assertAllocationParty(c, id, { type, party_id: source })
          await c.query('UPDATE payment_records SET party_id=? WHERE id=?', [conflict, id])
          const error = { statusCode: 409, code: 'PAYMENT_PARTY_CONFLICT' }
          await assert.rejects(assertAllocationParty(c, id, { type, party_id: conflict }), error)
          await assert.rejects(resolveReceiptParty(c, { type, allocations }), error)
          await assert.rejects(recordParties(c, [id], type), error)
        }
      } finally { await c.query('ROLLBACK TO SAVEPOINT owner_conflicts') }
    })
    await t.test('日期和单位参数不能绕过查询边界', async () => {
      await assert.rejects(query({ partyId: -1 }), /参数/)
      await assert.rejects(query({ startDate: '2026-02-30' }), /日期/)
      await assert.rejects(query({ startDate: '2026-09-02', endDate: '2026-09-01' }), /日期/)
    })
  } finally { await c.rollback(); await c.end() }
})

test('独立临时库：真实历史结转、迁移重放、两连接迟提交与期间余额', async t => {
  const database = `flowcube_ledger${randomBytes(12).toString('hex')}_test`
  validateTestEnvironment({ ...process.env, DB_NAME: database })
  const admin = await mysql.createConnection({ ...config, multipleStatements: true, dateStrings: true })
  let c, other, created = false
  t.after(async () => {
    try {
      if (created) await admin.query('DROP DATABASE ??', [database])
    } finally { await admin.end() }
  })
  try {
    await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci', [database])
    created = true
    c = await mysql.createConnection({ ...config, database, multipleStatements: true, dateStrings: true })
    const tables = ['sale_customers','supply_suppliers','sale_orders','purchase_orders','payment_records','payment_receipts','payment_entries']
    for (const table of tables) await c.query(`CREATE TABLE \`${table}\` LIKE \`${config.database}\`.\`${table}\``)
    await c.query("INSERT INTO sale_customers(id,code,name) VALUES(1,'C1','结转客户')")
    await c.query("INSERT INTO sale_orders(id,order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES(1,'S1',1,'结转客户',1,'仓',1,'测试')")
    await c.query("INSERT INTO payment_records(id,type,order_id,order_no,party_name,total_amount,paid_amount,balance) VALUES(1,2,1,'S1','结转客户',1000,600,400)")
    await c.query("INSERT INTO payment_receipts(id,receipt_no,type,party_name,amount,settled_amount,balance,payment_date) VALUES(1,'R1',2,'结转客户',800,600,200,'2026-08-01')")
    await c.query("INSERT INTO payment_entries(record_id,receipt_id,amount,payment_date) VALUES(1,1,600,'2026-08-01')")
    const migrate = async () => {
      for (const file of ['238_party_ledger.sql','239_party_ledger_receipt_identity.sql','240_party_ledger_explicit_identity.sql']) await c.query(fs.readFileSync(path.join(__dirname,'../backend/src/database',file),'utf8'))
    }
    await migrate()
    const svc = require('../backend/src/modules/payments/party-ledger.service')
    const query = extra => svc.findLedger({ type:2,partyId:1,...extra },c)
    await t.test('已有账款400与未核销200分别结转，净欠款200', async () => {
      const data = await query()
      assert.equal(data.summary.closingBalance,200)
      assert.deepEqual(data.list.map(r => [r.eventType,r.increase,r.decrease]), [['OPENING_RECORD',400,0],['OPENING_ADVANCE',0,200]])
      assert.equal(data.list[0].occurredAt,data.historyStartedAt)
    })
    await t.test('重复执行迁移不重复入账或更改记账时间', async () => {
      const before = await query()
      await migrate()
      assert.deepEqual(await query(),before)
    })
    await t.test('同名复用只能按指定 ID 或原单归属，不按新名字误配', async () => {
      await c.query("UPDATE sale_customers SET name='客户更名' WHERE id=1")
      await c.query("INSERT INTO sale_customers(id,code,name) VALUES(2,'C2','结转客户')")
      const identity = require('../backend/src/modules/payments/party-identity')
      assert.equal(await identity.resolveReceiptParty(c,{type:2,partyName:'结转客户'}),null)
      assert.equal(await identity.resolveReceiptParty(c,{type:2,partyName:'结转客户',allocations:[{recordId:1,amount:1}]}),1)
      assert.equal(await identity.resolveReceiptParty(c,{type:2,partyId:2,partyName:'结转客户'}),2)
    })
    await t.test('迟提交较小 ID 必须中止分批读取，包括区间外的期初变化', async () => {
      other = await mysql.createConnection({ ...config,database,dateStrings:true })
      await other.beginTransaction()
      await other.query("INSERT INTO party_ledger_events(type,party_id,party_name,document_no,event_type,delta,occurred_at) VALUES(2,1,'客户更名','LATE','CHARGE',50,'2026-08-01')")
      await c.query("INSERT INTO party_ledger_events(type,party_id,party_name,document_no,event_type,delta,occurred_at) VALUES(2,1,'客户更名','EARLY','CHARGE',10,'2026-09-10')")
      const first = await query({pageSize:1,startDate:'2026-09-01'})
      await other.commit()
      await assert.rejects(query({page:2,pageSize:1,startDate:'2026-09-01',snapshotId:first.snapshotId,snapshotCount:first.snapshotCount}), /发生变化/)
    })
    await t.test('跨日汇总包括区间前期初，日期尾日完整纳入', async () => {
      await c.query("UPDATE party_ledger_events SET occurred_at='2026-09-08 12:00:00' WHERE event_type LIKE 'OPENING_%'")
      const data = await query({startDate:'2026-09-10',endDate:'2026-09-10'})
      assert.equal(data.summary.openingBalance,250)
      assert.equal(data.summary.increase,10)
      assert.equal(data.summary.closingBalance,260)
      assert.equal(data.list[0].balanceAfter,260)
    })
    await t.test('供应商同样涵盖采购、付款、冲减，不能混入客户账', async () => {
      await c.query("INSERT INTO supply_suppliers(id,code,name) VALUES(1,'V1','测试供应商')")
      await c.query("INSERT INTO purchase_orders(id,order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES(1,'P1',1,'测试供应商',1,'仓',1,'测试')")
      await c.query("INSERT INTO payment_records(id,type,order_id,order_no,party_name,total_amount,balance) VALUES(2,1,1,'P1','测试供应商',300,300)")
      await c.query("INSERT INTO payment_receipts(receipt_no,type,party_id,party_name,amount,balance,payment_date) VALUES('V-R1',1,1,'测试供应商',100,100,CURDATE())")
      await c.query('UPDATE payment_records SET total_amount=250 WHERE id=2')
      const data = await svc.findLedger({type:1,partyId:1},c)
      assert.equal(data.summary.closingBalance,150)
      assert.deepEqual(data.list.map(r=>r.balanceAfter),[300,200,150])
    })
  } finally {
    try {
      if (other) await other.rollback()
    } finally {
      await Promise.all([other?.end(), c?.end()])
    }
  }
})

// 直接调用服务，覆盖真实事务、幂等回执、资金流水及已迁移的全部往来触发器。
test('手工账款、转预收预付和退回余额在同一往来账中闭合', async t => {
  const { pool } = require('../backend/src/config/db')
  t.after(() => pool.end())
  const payments = require('../backend/src/modules/payments/payments.service')
  const receipts = require('../backend/src/modules/payments/payment-receipts.service')
  const statements = require('../backend/src/modules/payments/reconciliation-statements.service')
  const { findLedger } = require('../backend/src/modules/payments/party-ledger.service')
  const operator = { operatorId: 1, operatorName: '往来回归' }
  const paymentDate = '2025-12-31'
  const businessDate = '2026-01-01'

  async function fixture(t, type, reusedName = null) {
    const code = 'LED' + randomBytes(8).toString('hex')
    const table = type === 2 ? 'sale_customers' : 'supply_suppliers'
    const partyName = reusedName || '往来回归' + code
    const [party] = await pool.query('INSERT INTO ?? (code,name) VALUES (?,?)', [table, code, partyName])
    const partyId = party.insertId
    const keys = []
    const key = () => {
      const value = code + '-' + keys.length
      keys.push(value)
      return value
    }
    let accountId
    t.after(async () => {
      if (keys.length) await pool.query('DELETE FROM operation_requests WHERE request_key IN (?) AND user_id=?', [keys, operator.operatorId])
      await pool.query('DELETE i FROM reconciliation_statement_items i JOIN reconciliation_statements s ON s.id=i.statement_id WHERE s.type=? AND s.party_name=?', [type, partyName])
      await pool.query('DELETE FROM reconciliation_statements WHERE type=? AND party_name=?', [type, partyName])
      await pool.query('DELETE FROM party_ledger_events WHERE type=? AND (party_name=? OR party_id=?)', [type, partyName, partyId])
      await pool.query('DELETE FROM payment_record_events WHERE order_no=?', [code])
      await pool.query('DELETE FROM payment_adjustments WHERE party_type=? AND party_id=?', [type, partyId])
      await pool.query('DELETE e FROM payment_entries e JOIN payment_records r ON r.id=e.record_id WHERE r.order_no=?', [code])
      await pool.query('DELETE FROM payment_receipts WHERE type=? AND party_id=?', [type, partyId])
      await pool.query('DELETE FROM payment_records WHERE order_no=?', [code])
      if (accountId) {
        await pool.query('DELETE FROM finance_account_transactions WHERE account_id=?', [accountId])
        await pool.query('DELETE FROM finance_accounts WHERE id=?', [accountId])
      }
      await pool.query('DELETE FROM ?? WHERE id=?', [table, partyId])
    })
    const [account] = await pool.query(
      'INSERT INTO finance_accounts (company_id, code, name, type, opening_balance, current_balance, is_active) VALUES (1,?,?,1,500,500,1)',
      [code, partyName],
    )
    accountId = account.insertId
    const identity = { type, partyId, partyName }
    const ledger = () => findLedger({ type, partyId })
    const funds = async () => {
      const [[row]] = await pool.query(
        'SELECT current_balance, (SELECT COUNT(*) FROM finance_account_transactions WHERE account_id=?) n FROM finance_accounts WHERE id=?',
        [accountId, accountId],
      )
      return [Number(row.current_balance), Number(row.n)]
    }
    const manual = (extra = {}) => payments.createManual({ ...identity, settlementType: 1, orderNo: code, totalAmount: 100.11, ...extra }, operator, key())
    const advance = () => receipts.create({ ...identity, accountId, paymentDate, amount: 100.11 }, operator, key())
    return { ...identity, accountId, key, ledger, funds, manual, advance, code }
  }

  for (const type of [1, 2]) {
    const label = type === 2 ? '客户' : '供应商'
    await t.test(label + '更名前后已有两份历史建账回执时提示核对，不写第三笔', async t => {
      const { partyId, partyName, key, code, ledger } = await fixture(t, type)
      const { creationFingerprint } = require('../backend/src/utils/operationRequest')
      const payload = { type, partyId, partyName, orderNo: code, totalAmount: 20, settlementType: 1 }
      const requestKey = key()
      const table = type === 2 ? 'sale_customers' : 'supply_suppliers'
      // 还原旧版本按两次入账时不同的主档名分别保存成功回执的情形。
      for (const name of [partyName, partyName + '乙']) {
        await pool.query('UPDATE ?? SET name=? WHERE id=?', [table, name, partyId])
        const separateKey = key()
        await payments.createManual(payload, operator, separateKey)
        const old = creationFingerprint({ ...payload, partyName: name, businessDate: null })
        const [changed] = await pool.query(
          'UPDATE operation_requests SET request_key=?, action=? WHERE request_key=? AND user_id=? AND status=1',
          [requestKey, `payment.record.create.${old}`, separateKey, operator.operatorId],
        )
        assert.equal(changed.affectedRows, 1)
      }
      await pool.query('UPDATE ?? SET name=? WHERE id=?', [table, partyName + '丙', partyId])
      await assert.rejects(payments.createManual(payload, operator, requestKey), { statusCode: 409, code: 'PAYMENT_CREATION_AMBIGUOUS' })
      assert.equal((await ledger()).summary.closingBalance, 40)
      const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM operation_requests WHERE request_key=? AND user_id=?', [requestKey, operator.operatorId])
      assert.equal(Number(n), 2)
    })

    for (const legacy of [false, true]) {
      await t.test(label + (legacy ? '旧名称指纹' : '当前指纹') + '手工建账在主档更名后并发重放不再建账', async t => {
        const { partyId, partyName, key, code, ledger, funds } = await fixture(t, type)
        const requestKey = key()
        // 原请求中的显示名也可能早已过时。记账时以主档为准，重试不依赖这两个可变名称。
        const payload = { type, partyId, partyName: '旧客户端名称', orderNo: code, totalAmount: 20, settlementType: 1, remark: '首次' }
        const send = extra => payments.createManual({ ...payload, ...extra }, operator, requestKey)
        const first = await send()
        if (legacy) {
          const { creationFingerprint } = require('../backend/src/utils/operationRequest')
          const old = creationFingerprint({ ...payload, partyName, businessDate: null })
          const [changed] = await pool.query(
            'UPDATE operation_requests SET action=? WHERE request_key=? AND user_id=? AND status=1',
            [`payment.record.create.${old}`, requestKey, operator.operatorId],
          )
          assert.equal(changed.affectedRows, 1)
        }
        const table = type === 2 ? 'sale_customers' : 'supply_suppliers'
        await pool.query('UPDATE ?? SET name=? WHERE id=?', [table, partyName + '新', partyId])
        const replays = await Promise.all([send(), send({ partyName: partyName + '新' }), send()])
        assert.deepEqual(replays, [first, first, first])
        const [[counts]] = await pool.query(
          `SELECT (SELECT COUNT(*) FROM payment_records WHERE order_no=?) records_n,
                  (SELECT COUNT(*) FROM payment_record_events WHERE order_no=? AND event_type='PAYMENT_RECORD_CREATED') events_n,
                  (SELECT COUNT(*) FROM operation_requests WHERE request_key=? AND user_id=?) requests_n`,
          [code, code, requestKey, operator.operatorId],
        )
        assert.deepEqual([Number(counts.records_n), Number(counts.events_n), Number(counts.requests_n)], [1, 1, 1])
        assert.equal((await ledger()).summary.closingBalance, 20)
        const other = await send({ remark: '独立内容' })
        assert.notEqual(other.id, first.id)
        assert.deepEqual(await send(), first)
        assert.deepEqual(await send({ remark: '独立内容' }), other)
        assert.equal((await ledger()).summary.closingBalance, 40)
        assert.deepEqual(await funds(), [500, 0])
      })
    }
    await t.test(label + '手工账款作废保留原始事件、反向记账且不能重复作废', async t => {
      const { manual, ledger, funds } = await fixture(t, type)
      const { id } = await manual()
      assert.equal((await ledger()).summary.closingBalance, 100.11)
      await payments.voidManualRecord(id, operator)
      await assert.rejects(payments.voidManualRecord(id, operator), { statusCode: 404 })
      const data = await ledger()
      assert.equal(data.summary.closingBalance, 0)
      assert.deepEqual(data.list.map(r => [r.eventName, r.recordId, r.balanceAfter]), [['账款入账', id, 100.11], ['手工账款作废', id, 0]])
      assert.deepEqual(await funds(), [500, 0])
    })

    for (const action of ['登记', '汇款分配', '调账', '溢款转入', '撤销分配']) {
      await t.test(label + action + '遇到原账款余额多一分时不覆盖旧账、不产生负本金', async t => {
        const { manual, partyId, partyName, accountId, funds, ledger, key, advance } = await fixture(t, type)
        const { id } = await manual()
        const reqKey = key()
        const pay = requestKey => payments.recordPayment(id, { amount: 100.11, accountId, paymentDate }, operator, requestKey)
        let submit
        if (action === '登记') submit = () => pay(reqKey)
        if (action === '汇款分配') submit = () => receipts.create({
          type, partyId, partyName, accountId, paymentDate, amount: 100.12, allocations: [{ recordId: id, amount: 100.12 }],
        }, operator, reqKey)
        if (action === '调账') submit = () => payments.createAdjustment(id, {
          amount: 100.12, reason: '超余额', businessDate,
        }, operator, reqKey)
        if (action === '溢款转入') {
          await pay(key())
          // 退货后实际多付 1.00，符合规则的余额应为零。
          await pool.query('UPDATE payment_records SET total_amount=99.11 WHERE id=?', [id])
          submit = () => payments.convertExcessToAdvance(id, { businessDate }, operator, reqKey)
        }
        if (action === '撤销分配') {
          const receipt = await advance()
          await receipts.settle(receipt.id, { allocations: [{ recordId: id, amount: 10 }] }, operator, key())
          const [[entry]] = await pool.query('SELECT id FROM payment_entries WHERE record_id=?', [id])
          submit = () => receipts.unallocate(receipt.id, { entryId: entry.id }, operator)
        }
        await pool.query('UPDATE payment_records SET balance=balance+0.01 WHERE id=?', [id])
        const state = async () => ({
          funds: await funds(), ledger: (await ledger()).summary,
          record: (await pool.query('SELECT total_amount,paid_amount,balance,status FROM payment_records WHERE id=?', [id]))[0],
          entries: (await pool.query('SELECT id FROM payment_entries WHERE record_id=? ORDER BY id', [id]))[0],
          receipts: (await pool.query('SELECT id,balance FROM payment_receipts WHERE party_id=? AND type=? ORDER BY id', [partyId, type]))[0],
          requests: (await pool.query('SELECT id FROM operation_requests WHERE request_key=? AND status=1', [reqKey]))[0],
        })
        const before = await state()
        await assert.rejects(submit(), { statusCode: 409, code: 'PAYMENT_BALANCE_REVIEW_REQUIRED' })
        assert.deepEqual(await state(), before)
        await pool.query('UPDATE payment_records SET balance=balance-0.01 WHERE id=?', [id])
        if (action === '汇款分配' || action === '调账') {
          await assert.rejects(submit(), { statusCode: 400 })
        } else if (action === '撤销分配') {
          assert.equal((await submit()).receiptBalance, 100.11)
        } else {
          const accepted = await submit()
          assert.deepEqual(await submit(), accepted)
          if (action === '溢款转入') assert.equal(accepted.amount, 1)
        }
      })
    }

    for (const action of ['退款', '核销', '反核销']) {
      await t.test(label + action + '拒绝单头自洽但已核销额与真实分录不等，核对后原键可继续', async t => {
        const { advance, accountId, ledger, key, funds, manual } = await fixture(t, type)
        const { id: recordId } = await manual()
        const { id } = await advance()
        const settle = (amount, requestKey) => receipts.settle(id, { allocations: [{ recordId, amount }] }, operator, requestKey)
        const oldKey = key()
        const prior = await settle(40.01, oldKey)
        const [[entry]] = await pool.query('SELECT id FROM payment_entries WHERE receipt_id=?', [id])
        const set = amount => pool.query('UPDATE payment_receipts SET settled_amount=?,balance=amount-? WHERE id=?', [amount, amount, id])
        await set(action === '反核销' ? 60.01 : 20.01)
        const snapshot = async () => ({
          ledger: (await ledger()).summary, funds: await funds(),
          receipt: (await pool.query('SELECT settled_amount,balance,status FROM payment_receipts WHERE id=?', [id]))[0],
          record: (await pool.query('SELECT paid_amount,balance,status FROM payment_records WHERE id=?', [recordId]))[0],
          entries: (await pool.query('SELECT id,amount FROM payment_entries WHERE receipt_id=? ORDER BY id', [id]))[0],
        })
        const before = await snapshot()
        assert.deepEqual(await settle(40.01, oldKey), prior)
        const requestKey = key()
        const submit = () => action === '反核销' ? receipts.unallocate(id, { entryId: entry.id }, operator)
          : action === '核销' ? settle(10, requestKey)
            : receipts.refundAdvance(id, { amount: 80.10, accountId, refundDate: businessDate }, operator, requestKey)
        await assert.rejects(submit(), { statusCode: 409, code: 'RECEIPT_SETTLEMENT_REVIEW_REQUIRED' })
        assert.deepEqual(await snapshot(), before)
        await set(40.01)
        if (action === '退款') {
          await assert.rejects(submit(), { code: 'RECEIPT_REFUND_EXCEED_BALANCE' })
          const valid = () => receipts.refundAdvance(id, { amount: 60.10, accountId, refundDate: businessDate }, operator, requestKey)
          assert.equal((await valid()).balance, 0)
          assert.equal((await valid()).balance, 0)
        } else {
          const result = await submit()
          if (action === '核销') assert.deepEqual(await submit(), result)
        }
        const after = await snapshot()
        assert.equal(Number(after.receipt[0].balance), action === '退款' ? 0 : action === '反核销' ? 100.11 : 50.10)
        assert.equal(after.funds[1], action === '退款' ? 2 : 1)
      })
    }

    for (const source of ['单位编号', '收付方向', '历史冲回', '其他账款核销']) {
      await t.test(label + '反核销核对' + source + '，不得多释放可退款额度', async t => {
        const { advance, manual, accountId, key, partyId, funds } = await fixture(t, type)
        const { id: recordId } = await manual()
        const { id } = await advance()
        await receipts.settle(id, { allocations: [{ recordId, amount: 40.01 }] }, operator, key())
        const [[entry]] = await pool.query('SELECT id FROM payment_entries WHERE receipt_id=?', [id])
        if (source === '单位编号') await pool.query('UPDATE payment_records SET party_id=? WHERE id=?', [partyId+1,recordId])
        if (source === '收付方向') await pool.query('UPDATE payment_records SET type=? WHERE id=?', [3-type,recordId])
        const reversed = source === '历史冲回' || source === '其他账款核销'
        if (reversed) {
          // 历史冲回了10元，又独立登记了10元。原账款已付不变。退回30元预收/预付不能支撑再次撤回40.01元。
          await receipts.refundAdvance(id, { amount: 30, accountId, refundDate: businessDate }, operator, key())
          await pool.query(`INSERT INTO payment_entries(record_id,receipt_id,amount,payment_date)
            VALUES(?,?,-10,?),(?,NULL,10,?)`, [recordId,id,paymentDate,recordId,paymentDate])
          await pool.query('UPDATE payment_receipts SET settled_amount=60.01,balance=40.10 WHERE id=?', [id])
          if (source === '其他账款核销') {
            const other = await manual()
            await receipts.settle(id, { allocations: [{ recordId: other.id, amount: 15.01 }] }, operator, key())
          }
        }
        const inspect = async () => ({
          receipt: (await pool.query('SELECT settled_amount,balance,status FROM payment_receipts WHERE id=?', [id]))[0],
          record: (await pool.query('SELECT paid_amount,balance,status FROM payment_records WHERE id=?', [recordId]))[0],
          entries: (await pool.query('SELECT id,amount FROM payment_entries WHERE receipt_id=? ORDER BY id', [id]))[0],
          funds: await funds(),
        })
        const before = await inspect()
        const undo = () => receipts.unallocate(id, { entryId: entry.id }, operator)
        await assert.rejects(undo(), { statusCode: 409,
          code: reversed ? 'RECEIPT_REVERSAL_EXCEEDS_NET' : 'RECEIPT_ENTRY_MISMATCH' })
        assert.deepEqual(await inspect(), before)
        if (reversed) {
          const amount = source === '历史冲回' ? 40.10 : 25.09
          assert.equal((await receipts.refundAdvance(id, { amount, accountId, refundDate: businessDate }, operator, key())).balance, 0)
        } else {
          await pool.query('UPDATE payment_records SET type=?,party_id=? WHERE id=?', [type, partyId, recordId])
          assert.equal((await undo()).receiptBalance, 100.11)
          await assert.rejects(undo(), { statusCode: 404 })
        }
      })
    }

    await t.test(label + '定位后分录移至另一账款，反核销不能沿旧快照减账并删除新归属明细', async t => {
      const { interleave } = require('./helpers/interleaved-read')
      const { advance, manual, key } = await fixture(t, type)
      const { id: recordId } = await manual()
      const { id: otherId } = await manual()
      const { id } = await advance()
      await receipts.settle(id, { allocations: [{ recordId, amount: 10.01 }, { recordId: otherId, amount: 10.01 }] }, operator, key())
      const [[entry]] = await pool.query('SELECT id FROM payment_entries WHERE receipt_id=? AND record_id=?', [id, recordId])
      const undo = () => receipts.unallocate(id, { entryId: entry.id }, operator)
      const result = await interleave(
        /SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = \? ORDER BY statement_id/i,
        () => undo().then(() => null, e => e),
        () => pool.query('UPDATE payment_entries SET record_id=? WHERE id=?', [otherId, entry.id]),
      )
      assert.equal(result?.code, 'RECEIPT_ENTRY_MISMATCH')
      const [[kept]] = await pool.query('SELECT record_id FROM payment_entries WHERE id=?', [entry.id])
      assert.equal(Number(kept.record_id), otherId)
      const [records] = await pool.query('SELECT paid_amount FROM payment_records WHERE id IN (?,?)', [recordId,otherId])
      assert.deepEqual(records.map(row => Number(row.paid_amount)), [10.01,10.01])
      await pool.query('UPDATE payment_entries SET record_id=? WHERE id=?', [recordId, entry.id])
      assert.equal((await undo()).receiptBalance, 90.10)
    })

    await t.test(label + '反向分录按净额核实，分以下尾数即使互相抵消也不能释放余款', async t => {
      const { advance, accountId, key, funds, manual } = await fixture(t, type)
      const { id: recordId } = await manual()
      const { id } = await advance()
      await receipts.settle(id, { allocations: [{ recordId, amount: 40.01 }] }, operator, key())
      const [insert] = await pool.query(`INSERT INTO payment_entries(record_id, receipt_id, amount, payment_date)
        VALUES(?,?,2.0034,?),(?,?,-2.0034,?)`, [recordId,id,paymentDate,recordId,id,paymentDate])
      const requestKey = key()
      const refund = () => receipts.refundAdvance(id, { amount: 60.10, accountId, refundDate: businessDate }, operator, requestKey)
      const before = await funds()
      await assert.rejects(refund(), { statusCode: 409, code: 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED' })
      assert.deepEqual(await funds(), before)
      await pool.query('UPDATE payment_entries SET amount=SIGN(amount)*2 WHERE receipt_id=? AND id>=?', [id, insert.insertId])
      assert.equal((await refund()).balance, 0)
      assert.equal((await refund()).balance, 0)
      assert.equal((await funds())[1], 2)
    })

    await t.test(label + '退回往来凭据相差一分时不能继续出入账，旧回执不受影响', async t => {
      const { advance, accountId, funds, key, manual } = await fixture(t, type)
      const { id: recordId } = await manual()
      const { id } = await advance()
      const refund = (amount, k) => receipts.refundAdvance(id, { amount, accountId, refundDate: businessDate }, operator, k)
      const priorKey = key()
      const prior = await refund(20.01, priorKey)
      const allocate = k => receipts.settle(id, { allocations: [{ recordId, amount: 30.10 }] }, operator, k)
      await allocate(key())
      const [[entry]] = await pool.query('SELECT id FROM payment_entries WHERE receipt_id=?', [id])
      const undo = () => receipts.unallocate(id, { entryId: entry.id }, operator)
      const set = delta => pool.query(`UPDATE party_ledger_events SET delta=? WHERE receipt_id=?
        AND event_type IN ('CUSTOMER_ADVANCE_REFUND','SUPPLIER_ADVANCE_REFUND')`, [delta, id])
      await set(20)
      assert.deepEqual(await refund(20.01, priorKey), prior)
      const before = await funds()
      const retry = key()
      for (const run of [() => refund(50, retry), () => allocate(key()), undo]) {
        await assert.rejects(run(), { statusCode: 409, code: 'RECEIPT_SETTLEMENT_REVIEW_REQUIRED' })
        assert.deepEqual(await funds(), before)
      }
      await set(20.01)
      assert.equal((await refund(50, retry)).balance, 0)
      await undo()
      assert.equal((await allocate(key())).balance, 0)
      assert.equal((await funds())[1], 3)
    })

    for (const action of ['退款', '核销', '反核销']) {
      await t.test(label + action + '拒绝原单余额多一分，不按错误余额动账或覆盖差异', async t => {
        const { advance, accountId, ledger, key, funds, manual } = await fixture(t, type)
        const { id: recordId } = await manual()
        const { id } = await advance()
        const allocate = (amount, reqKey) => receipts.settle(id, { allocations: [{ recordId, amount }] }, operator, reqKey)
        const reverse = action === '反核销'
        if (reverse) await allocate(4.02, key())
        const reqKey = key()
        const [entries] = await pool.query('SELECT id FROM payment_entries WHERE receipt_id=?', [id])
        const submit = () => {
          if (reverse) return receipts.unallocate(id, { entryId: entries[0].id }, operator)
          if (action === '核销') return allocate(4.02, reqKey)
          return receipts.refundAdvance(id, { amount: 100.12, accountId, refundDate: businessDate }, operator, reqKey)
        }
        await pool.query('UPDATE payment_receipts SET balance=balance+0.01 WHERE id=?', [id])
        const state = async () => ({
          funds: await funds(), ledger: (await ledger()).summary,
          receipt: (await pool.query('SELECT amount,settled_amount,balance,status FROM payment_receipts WHERE id=?', [id]))[0],
          record: (await pool.query('SELECT paid_amount,balance,status FROM payment_records WHERE id=?', [recordId]))[0],
          entries: (await pool.query('SELECT id FROM payment_entries WHERE receipt_id=?', [id]))[0],
          receipts: (await pool.query('SELECT id FROM operation_requests WHERE request_key=? AND status=1', [reqKey]))[0],
        })
        const before = await state()
        await assert.rejects(submit(), { statusCode: 409, code: 'RECEIPT_BALANCE_REVIEW_REQUIRED' })
        assert.deepEqual(await state(), before)
        await pool.query('UPDATE payment_receipts SET balance=balance-0.01 WHERE id=?', [id])
        if (action === '退款') {
          await assert.rejects(submit(), { code: 'RECEIPT_REFUND_EXCEED_BALANCE' })
          const refund = () => receipts.refundAdvance(id, { amount: 100.11, accountId, refundDate: businessDate }, operator, reqKey)
          assert.equal((await refund()).balance, 0)
          assert.equal((await refund()).balance, 0)
          assert.deepEqual(await funds(), [500, 2])
        } else if (reverse) {
          assert.equal((await submit()).receiptBalance, 100.11)
          assert.equal((await state()).entries.length, 0)
        } else {
          assert.equal((await submit()).balance, 96.09)
          assert.equal((await submit()).balance, 96.09)
          assert.equal((await state()).entries.length, 1)
        }
      })
    }

    await t.test(label + '核销和退款并发争用最后一分，只有一方成功，按余款继续不超本金', async t => {
      const { advance, accountId, key, funds, manual } = await fixture(t, type)
      const { id: recordId } = await manual()
      const { id } = await advance()
      const settleKey = key(), refundKey = key()
      const allocate = amount => receipts.settle(id, { allocations: [{ recordId, amount }] }, operator, settleKey)
      const refund = amount => receipts.refundAdvance(id, { amount, accountId, refundDate: businessDate }, operator, refundKey)
      const result = await Promise.allSettled([allocate(60.11), refund(40.01)])
      const [failed] = result.filter(row => row.status === 'rejected')
      assert.equal(result.filter(row => row.status === 'fulfilled').length, 1)
      assert.equal(failed.reason.statusCode, 400)
      const allocated = result[0].status === 'fulfilled'
      if (allocated) {
        assert.equal((await allocate(60.11)).balance, 40)
        assert.equal((await refund(40)).balance, 0)
      } else {
        assert.equal((await refund(40.01)).balance, 60.1)
        assert.equal((await allocate(60.10)).balance, 0)
      }
      const [[receipt]] = await pool.query('SELECT settled_amount,balance,status FROM payment_receipts WHERE id=?', [id])
      const [[record]] = await pool.query('SELECT paid_amount,balance FROM payment_records WHERE id=?', [recordId])
      assert.deepEqual([Number(receipt.settled_amount), Number(receipt.balance), Number(receipt.status)], [100.11, 0, 3])
      assert.deepEqual([Number(record.paid_amount), Number(record.balance)], allocated ? [60.11, 40] : [60.10, 40.01])
      assert.deepEqual(await funds(), type === 2 ? [allocated ? 560.11 : 560.1, 2] : [allocated ? 439.89 : 439.9, 2])
    })

    await t.test(label + '预收预付退款并发重放只入账一次，超额拒绝，退完余额归零', async t => {
      const { advance, accountId, ledger, key, funds } = await fixture(t, type)
      const receipt = await advance()
      assert.equal((await ledger()).summary.closingBalance, -100.11)
      const refund = (amount, requestKey) => receipts.refundAdvance(receipt.id, { amount, accountId, refundDate: businessDate }, operator, requestKey)
      const sharedKey = key()
      const [first, replay] = await Promise.all([refund(40.01, sharedKey), refund(40.01, sharedKey)])
      assert.deepEqual(first, replay)
      assert.equal(first.balance, 60.1)
      for (const change of [{ amount: 40.02 }, { accountId: accountId + 1 }, { refundDate: '2020-08-15' }, { remark: '不同用途' }]) {
        await assert.rejects(receipts.refundAdvance(receipt.id, { amount: 40.01, accountId, refundDate: businessDate, ...change }, operator, sharedKey),
          { statusCode: 409, code: 'REQUEST_BODY_CONFLICT' })
      }
      assert.deepEqual(await refund(40.01, sharedKey), first)
      const [legacy] = await pool.query(
        'UPDATE operation_requests SET request_fingerprint=NULL WHERE request_key=? AND user_id=? AND action=? AND request_fingerprint IS NOT NULL',
        [sharedKey, operator.operatorId, 'payment.receipt.refund.' + receipt.id],
      )
      assert.equal(legacy.affectedRows, 1)
      assert.deepEqual(await refund(40.01, sharedKey), first)
      await assert.rejects(refund(40.02, sharedKey), { statusCode: 409, code: 'REQUEST_BODY_CONFLICT' })
      await assert.rejects(refund(60.11, key()), { code: 'RECEIPT_REFUND_EXCEED_BALANCE' })
      assert.deepEqual(await funds(), [type === 2 ? 560.1 : 439.9, 2])
      const data = await ledger()
      assert.equal(data.summary.closingBalance, -60.1)
      assert.equal(data.list.length, 2)
      assert.equal(data.list[1].businessDate, businessDate)
      assert.equal(data.list[1].receiptId, receipt.id)
      assert.equal(data.list[1].increase, 40.01)
      assert.equal(data.list[1].eventName, type === 2 ? '退回客户预收款' : '收回供应商预付款')
      assert.equal((await refund(60.1, key())).balance, 0)
      assert.equal((await ledger()).summary.closingBalance, 0)
      assert.deepEqual(await funds(), [500, 3])
    })

    for (const action of ['登记', '调账', '转预收付', '原单调账归属']) {
      await t.test(label + action + '按原单编号核实往来身份，拒绝冲突并保留成功回执', async t => {
        const { code, accountId, partyName, partyId, key, funds } = await fixture(t, type)
        const other = await fixture(t, type)
        const [order] = await pool.query(type === 2
          ? "INSERT INTO sale_orders(order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES(?,?,?,1,'测试仓',1,'回归')"
          : "INSERT INTO purchase_orders(order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES(?,?,?,1,'测试仓',1,'回归')",
        [code, partyId, partyName])
        t.after(() => pool.query(type === 2 ? 'DELETE FROM sale_orders WHERE id=?' : 'DELETE FROM purchase_orders WHERE id=?', [order.insertId]))
        const convert = action === '转预收付'
        const [r] = await pool.query(
          'INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,paid_amount,balance,status,confirm_status,settlement_type) VALUES(?,?,?,?,100,?,?,?,?,1)',
          [type, order.insertId, code, partyName, convert ? 104.02 : 0, convert ? 0 : 100, convert ? 3 : 1, 1])
        const id = r.insertId
        const requestKey = key()
        const submit = () => {
          if (convert) return payments.convertExcessToAdvance(id, { businessDate }, operator, requestKey)
          if (action === '登记') return payments.recordPayment(id, { amount: 4.02, accountId, paymentDate }, operator, requestKey)
          return payments.createAdjustment(id, { amount: 4.02, businessDate, reason: '账款归属测试' }, operator, requestKey)
        }
        const setParty = owner => pool.query('UPDATE payment_records SET party_id=? WHERE id=?', [owner, id])
        const before = await funds()
        if (action !== '原单调账归属') {
          await setParty(other.partyId)
          await assert.rejects(submit(), { statusCode: 409, code: 'PAYMENT_PARTY_CONFLICT' })
          const [[state]] = await pool.query(
            `SELECT total_amount, paid_amount, balance,
            (SELECT COUNT(*) FROM payment_entries WHERE record_id=r.id) entries_count,
            (SELECT COUNT(*) FROM payment_adjustments WHERE payment_record_id=r.id) adjustments_count
            FROM payment_records r WHERE r.id=?`, [id])
          assert.deepEqual(Object.values(state).map(Number), [100, convert ? 104.02 : 0, convert ? 0 : 100, 0, 0])
          assert.deepEqual(await funds(), before)
          await setParty(null)
        }
        const result = await submit()
        await setParty(other.partyId)
        assert.deepEqual(await submit(), result)
        await setParty(null)
        if (action === '登记') {
          assert.deepEqual(await funds(), [type === 2 ? 504.02 : 495.98, 1])
        } else {
          const [rows] = convert
            ? await pool.query('SELECT party_id FROM payment_receipts WHERE id=?', [result.receiptId])
            : await pool.query('SELECT party_id FROM payment_adjustments WHERE payment_record_id=?', [id])
          assert.deepEqual(rows.map(row => Number(row.party_id)), [partyId])
          assert.deepEqual(await funds(), before)
        }
      })
    }

    await t.test(label + '多收多付转预收预付使用传入业务日期，不重复增减现金或往来余额', async t => {
      const { manual, accountId, ledger, key, funds } = await fixture(t, type)
      const { id } = await manual()
      await payments.recordPayment(id, { amount: 100.11, paymentDate, accountId }, operator, key())
      await assert.rejects(payments.voidManualRecord(id, operator), { statusCode: 409 })
      // 已执行退货将原单净额降为 60.10 的账款夹具，仅验证后续结算。
      await pool.query('UPDATE payment_records SET total_amount=60.10 WHERE id=?', [id])
      const before = await funds()
      const sharedKey = key()
      const convert = () => payments.convertExcessToAdvance(id, { businessDate }, operator, sharedKey)
      const result = await convert()
      assert.deepEqual(await convert(), result)
      assert.equal(result.amount, 40.01)
      for (const change of [{ amount: 40.01 }, { amount: 10.01 }, { businessDate: '2026-01-02' }, { remark: '另一说明' }]) {
        await assert.rejects(payments.convertExcessToAdvance(id, { businessDate, ...change }, operator, sharedKey),
          { statusCode: 409, code: 'REQUEST_BODY_CONFLICT' })
      }
      assert.deepEqual(await payments.convertExcessToAdvance(id, { convertDate: businessDate }, operator, sharedKey), result)
      const [legacy] = await pool.query(
        'UPDATE operation_requests SET request_fingerprint=NULL WHERE request_key=? AND user_id=? AND action=? AND request_fingerprint IS NOT NULL',
        [sharedKey, operator.operatorId, 'payment.record.convertExcess.' + id],
      )
      assert.equal(legacy.affectedRows, 1)
      assert.deepEqual(await convert(), result)
      await assert.rejects(payments.convertExcessToAdvance(id, { amount: 5, businessDate }, operator, sharedKey), { code: 'REQUEST_BODY_CONFLICT' })
      assert.equal((await ledger()).summary.closingBalance, -40.01)
      assert.deepEqual(await funds(), before)
      const [rows] = await pool.query(
        "SELECT DATE_FORMAT(e.payment_date,'%Y-%m-%d') entryDate, DATE_FORMAT(r.payment_date,'%Y-%m-%d') receiptDate FROM payment_entries e JOIN payment_receipts r ON r.id=? WHERE e.record_id=? AND e.method='excess_to_advance'",
        [result.receiptId, id],
      )
      assert.deepEqual(rows.map(r => [r.entryDate, r.receiptDate]), [[businessDate, businessDate]])
    })
  }

  await t.test('历史本金与已核销额带同一非分尾数，余额恰好整分仍不可退回', async t => {
    const { advance, accountId, key, funds } = await fixture(t, 2)
    const { id } = await advance()
    await pool.query('UPDATE payment_receipts SET amount=100.1134,settled_amount=0.0034 WHERE id=?', [id])
    await assert.rejects(receipts.refundAdvance(id, { amount: 0.01, accountId, refundDate: businessDate }, operator, key()),
      { code: 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED', statusCode: 409 })
    assert.deepEqual(await funds(), [600.11, 1])
  })

  await t.test('历史账款总额与已付额相减为整分也不能直接转预付', async t => {
    const { manual, key, funds } = await fixture(t, 1)
    const { id } = await manual()
    await pool.query('UPDATE payment_records SET total_amount=99.1134,paid_amount=100.1134,balance=0,status=3 WHERE id=?', [id])
    await assert.rejects(payments.convertExcessToAdvance(id, { businessDate }, operator, key()),
      { code: 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED', statusCode: 409 })
    assert.deepEqual(await funds(), [500, 0])
  })

  await t.test('原账款含非分尾数不能用整分折让掩盖', async t => {
    const { manual, key } = await fixture(t, 2)
    const { id } = await manual()
    await pool.query('UPDATE payment_records SET total_amount=100.1134,paid_amount=0.0034 WHERE id=?', [id])
    await assert.rejects(payments.createAdjustment(id, { amount: 0.01, reason: '折让' }, operator, key()),
      { code: 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED', statusCode: 409 })
    const [[row]] = await pool.query('SELECT total_amount,paid_amount FROM payment_records WHERE id=?', [id])
    assert.deepEqual([row.total_amount, row.paid_amount], ['100.1134', '0.0034'])
  })

  await t.test('资金校验失败时汇款、明细及回执一起回滚，修复夹具后原键可重试', async t => {
    const { advance, accountId, key, ledger } = await fixture(t, 2)
    const { id } = await advance()
    const sharedKey = key()
    const refund = () => receipts.refundAdvance(id, { amount: 0.01, accountId, refundDate: businessDate }, operator, sharedKey)
    await pool.query('UPDATE finance_accounts SET current_balance=600.1134 WHERE id=?', [accountId])
    await assert.rejects(refund(), { code: 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED' })
    const [[receipt]] = await pool.query('SELECT balance,settled_amount FROM payment_receipts WHERE id=?', [id])
    assert.deepEqual([Number(receipt.balance), Number(receipt.settled_amount)], [100.11, 0])
    assert.equal((await ledger()).summary.closingBalance, -100.11)
    await pool.query('UPDATE finance_accounts SET current_balance=600.11 WHERE id=?', [accountId])
    assert.equal((await refund()).balance, 100.1)
    assert.equal((await ledger()).summary.closingBalance, -100.1)
  })

  async function withInboundFreight(t, mode, verify) {
    const { settlePurchaseOnAudit } = require('../backend/src/modules/inbound-tasks/inbound-tasks.settle')
    const party = await fixture(t, 1)
    // 单独核验收货单头结算，未放入商品明细，不会生成采购应付或操作库存。
    const [task] = await pool.query(
      `INSERT INTO inbound_tasks (task_no,purchase_order_id,warehouse_id,supplier_name,freight_amount,freight_settlement_mode,audit_status)
         VALUES (?,0,1,?,0.30,?,1)`, [party.code, party.partyName, mode],
    )
    const settle = async () => {
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        await settlePurchaseOnAudit(conn, task.insertId)
        await conn.commit()
      } catch (error) {
        await conn.rollback()
        throw error
      } finally { conn.release() }
    }
    const orderNo = 'FRT-' + party.code
    const read = async () => {
      const [rows] = await pool.query(
        'SELECT id, total_amount, paid_amount, balance, status, confirm_status FROM payment_records WHERE type=1 AND order_no=?',
        [orderNo],
      )
      assert.equal(rows.length, 1)
      return rows[0]
    }
    try {
      await settle()
      await verify({ ...party, settle, read, taskId: task.insertId, id: (await read()).id })
    } finally {
      await pool.query('DELETE FROM inbound_tasks WHERE id=?', [task.insertId])
      await pool.query('DELETE FROM payment_record_events WHERE order_no=?', [orderNo])
      for (const table of ['payment_entries', 'payment_adjustments', 'party_ledger_events']) {
        const column = table === 'payment_adjustments' ? 'payment_record_id' : 'record_id'
        await pool.query('DELETE d FROM ?? d JOIN payment_records p ON p.id=d.?? WHERE p.type=1 AND p.order_no=?', [table, column, orderNo])
      }
      await pool.query('DELETE FROM payment_records WHERE type=1 AND order_no=?', [orderNo])
    }
  }

  for (const mode of ['carrier_pool', 'supplier_ap']) {
    await t.test(mode + '入库运费应付重算保留折让、付款和未经变更的确认', t =>
      withInboundFreight(t, mode, async ({ settle, read, taskId, id, key, accountId, funds }) => {
        await payments.createAdjustment(id, { amount: 0.01, reason: '折让' }, operator, key())
        await payments.confirmRecord(id, operator)
        await payments.recordPayment(id, { amount: 0.1, accountId, paymentDate }, operator, key())
        const before = await read(), cash = await funds()
        await settle()
        assert.deepEqual(await read(), before)
        await pool.query('UPDATE inbound_tasks SET freight_amount=0.50 WHERE id=?', [taskId])
        await settle()
        const after = await read()
        assert.equal(Number(after.total_amount), 0.49)
        assert.equal(Number(after.paid_amount), 0.10)
        assert.equal(Number(after.balance), 0.39)
        assert.equal(Number(after.confirm_status), 0)
        await settle()
        assert.deepEqual(await read(), after)
        await pool.query('UPDATE inbound_tasks SET freight_amount=0.10 WHERE id=?', [taskId])
        await assert.rejects(settle(), { statusCode: 409, code: 'FREIGHT_TOTAL_BELOW_PAID' })
        assert.deepEqual(await read(), after)
        assert.deepEqual(await funds(), cash)
      }))
  }

  await t.test('入库运费引用其他手工账款时拒绝覆盖真实应付', t =>
    withInboundFreight(t, 'supplier_ap', async ({ settle, manual, taskId }) => {
      const wrong = await manual()
      await pool.query('UPDATE inbound_tasks SET freight_payable_id=? WHERE id=?', [wrong.id, taskId])
      await assert.rejects(settle(), { statusCode: 409, code: 'FREIGHT_PAYABLE_SOURCE_MISMATCH' })
      const [[row]] = await pool.query('SELECT total_amount, balance FROM payment_records WHERE id=?', [wrong.id])
      assert.deepEqual([Number(row.total_amount), Number(row.balance)], [100.11, 100.11])
    }))

  await t.test('原入库运费已付、余额包含非分历史值时不舍入', t =>
    withInboundFreight(t, 'carrier_pool', async ({ settle, read, id }) => {
      await pool.query('UPDATE payment_records SET paid_amount=0.1001, balance=0.1999 WHERE id=?', [id])
      const before = await read()
      await assert.rejects(settle(), { statusCode: 409, code: 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED' })
      assert.deepEqual(await read(), before)
    }))

  await t.test('采购入库运费即使没有采购单 ID 也不能按手工账款删除', async t => {
    const { manual, ledger } = await fixture(t, 1)
    const { id } = await manual()
    const [task] = await pool.query(
      "INSERT INTO inbound_tasks (task_no, purchase_order_id, warehouse_id, freight_payable_id, freight_settlement_mode) VALUES (LEFT(UUID(),30),0,1,?,'supplier_ap')", [id],
    )
    try {
      await assert.rejects(payments.voidManualRecord(id, operator), { statusCode: 409 })
      assert.equal((await ledger()).summary.closingBalance, 100.11)
    } finally { await pool.query('DELETE FROM inbound_tasks WHERE id=?', [task.insertId]) }
  })

  for (const type of [1, 2]) await t.test('账款调整按原单与金额、科目、类型、日期、原因回放，方向 ' + type, async t => {
    const { manual, key, ledger } = await fixture(t, type)
    const { id } = await manual()
    const requestKey = key()
    const body = { amount: 0.12, adjustType: 'discount', accountCode: '6603', businessDate, reason: '本笔折让' }
    const submit = change => payments.createAdjustment(id, { ...body, ...change }, operator, requestKey)
    const [original, other] = await Promise.all([submit(), submit()])
    assert.deepEqual(other, original)
    const entries = await ledger()
    for (const change of [
      { amount: 0.11 }, { adjustType: 'rounding' }, { accountCode: '6701' }, { businessDate: '2026-01-02' }, { reason: '另一笔折让' },
    ]) {
      await assert.rejects(submit(change), { statusCode: 409, code: 'REQUEST_BODY_CONFLICT' })
    }
    assert.deepEqual(await submit({ businessDate: null, happenedAt: businessDate }), original)
    assert.deepEqual(await ledger(), entries)
    const [[record]] = await pool.query('SELECT total_amount, balance FROM payment_records WHERE id=?', [id])
    assert.deepEqual([Number(record.total_amount), Number(record.balance)], [99.99, 99.99])
    const [[counts]] = await pool.query('SELECT COUNT(*) AS n FROM payment_adjustments WHERE payment_record_id=?', [id])
    assert.equal(counts.n, 1)
  })

  await t.test('调整原因达到接口上限时保留全文', async t => {
    const { manual, key } = await fixture(t, 2)
    const { id } = await manual()
    const reason = '折让'.repeat(150)
    const adjustment = await payments.createAdjustment(id, { amount: 0.01, businessDate, reason }, operator, key())
    const [[row]] = await pool.query('SELECT reason FROM payment_adjustments WHERE id=?', [adjustment.id])
    assert.equal(row.reason, reason)
  })

  await t.test('调整生效后不可删除原手工账款', async t => {
    const { manual, ledger, key } = await fixture(t, 2)
    const { id } = await manual()
    await payments.createAdjustment(id, { amount: 0.01, businessDate, reason: '折让' }, operator, key())
    await assert.rejects(payments.voidManualRecord(id, operator), { statusCode: 409 })
    assert.equal((await ledger()).summary.closingBalance, 100.1)
  })

  await t.test('二十笔账款合并核销只读两次账款表，同一笔内的多次分配逐笔累计', async t => {
    const { manual, advance, key, funds } = await fixture(t, 2)
    const ids = []
    for (let i = 0; i < 20; i++) ids.push((await manual()).id)
    const receipt = await advance()
    const before = await funds()
    const allocations = [ids[0], ...ids.slice().reverse()].map(recordId => ({ recordId, amount: 1.01 }))
    const reads = []
    const acquire = pool.getConnection.bind(pool)
    const hook = t.mock.method(pool, 'getConnection', async () => {
      const conn = await acquire()
      const query = conn.query.bind(conn)
      t.mock.method(conn, 'query', (sql, params) => {
        if (/\b(?:from|join)\s+payment_records\b/i.test(sql)) reads.push(sql)
        return query(sql, params)
      })
      return conn
    }, { times: 1 })
    let result
    try { result = await receipts.settle(receipt.id, { allocations }, operator, key()) }
    finally { hook.mock.restore() }
    assert.equal(result.applied.length, 21)
    assert.equal(result.settledAmount, 21.21)
    assert.equal(result.balance, 78.90)
    assert.deepEqual(await funds(), before)
    const [paid] = await pool.query('SELECT paid_amount,balance FROM payment_records WHERE id IN (?) ORDER BY id', [ids])
    assert.deepEqual(paid.map(r => Number(r.paid_amount)), [2.02, ...Array(19).fill(1.01)])
    assert.equal(Number(paid[0].balance), 98.09)
    assert.equal(reads.length, 2, '批量锁定和批量归属查询合计两次，实际 ' + reads.length)
    assert.match(reads[0], /FORCE INDEX \(PRIMARY\).*ORDER BY id FOR UPDATE/)
    assert.match(reads[1], /LEFT JOIN sale_orders/)

    // 总汇款可用余额另有 100.11，只有原账款剩余 98.09 这一条件不满足。
    const extra = await advance()
    const cashBefore = await funds()
    const over = [{ recordId: ids[0], amount: 98.09 }, { recordId: ids[0], amount: 0.01 }]
    await assert.rejects(receipts.settle(extra.id, { allocations: over }, operator, key()), /已结清/)
    const [[original]] = await pool.query('SELECT balance FROM payment_records WHERE id=?', [ids[0]])
    const [[unallocated]] = await pool.query('SELECT balance FROM payment_receipts WHERE id=?', [extra.id])
    const [entries] = await pool.query('SELECT id FROM payment_entries WHERE receipt_id=?', [extra.id])
    assert.equal(Number(original.balance), 98.09)
    assert.equal(Number(unallocated.balance), 100.11)
    assert.equal(entries.length, 0)
    assert.deepEqual(await funds(), cashBefore)
  })

  const { interleave } = require('./helpers/interleaved-read')
  for (const [action, type] of [['调账', 2], ['移单后调账', 1], ['转预收', 2], ['反核销', 1]]) {
    await t.test(action + '等待账款锁期间月结关系改变，回滚后能重试并重算正确单头', async t => {
      const { manual, accountId, partyName, partyId, advance, ledger, funds, key, code } = await fixture(t, type)
      const convert = action === '转预收'
      const reverse = action === '反核销'
      const { id } = await manual({ settlementType: convert || reverse ? 1 : 2 })
      const create = recordIds => statements.create({ type, partyName, partyId, recordIds }, operator)
      const old = action === '移单后调账' ? await create([id]) : null
      const members = [id]
      const requestKey = key()
      let submit = () => payments.createAdjustment(id, { amount: 0.01, reason: '折让', businessDate }, operator, requestKey)
      if (convert) {
        await payments.recordPayment(id, { amount: 100.11, paymentDate, accountId }, operator, key())
        // 构造有退货溢收的历史月结账款，另有未收款，使本次转换会改变单头的已核销额。
        await pool.query('UPDATE payment_records SET settlement_type=2,total_amount=60.10 WHERE id=?', [id])
        members.push((await manual({ settlementType: 2 })).id)
        submit = () => payments.convertExcessToAdvance(id, { businessDate }, operator, requestKey)
      } else if (reverse) {
        const receipt = await advance()
        await receipts.settle(receipt.id, { allocations: [{ recordId: id, amount: 20.12 }] }, operator, key())
        const [[entry]] = await pool.query('SELECT id FROM payment_entries WHERE record_id=? AND receipt_id=?', [id, receipt.id])
        // 历史直核分录尚在，现账款已归入月结范围。
        await pool.query('UPDATE payment_records SET settlement_type=2 WHERE id=?', [id])
        submit = () => receipts.unallocate(receipt.id, { entryId: entry.id }, operator)
      }
      const state = async () => {
        const [[facts]] = await pool.query(
          `SELECT total_amount, paid_amount, balance,
            (SELECT COUNT(*) FROM payment_entries WHERE record_id=?) AS entries,
            (SELECT COUNT(*) FROM payment_record_events WHERE order_no=?) AS events,
            (SELECT COUNT(*) FROM payment_adjustments WHERE payment_record_id=?) AS adjustments,
            (SELECT COUNT(*) FROM payment_receipts WHERE type=? AND party_id=?) AS receipts,
            (SELECT COUNT(*) FROM operation_requests WHERE request_key=?) AS operations
           FROM payment_records WHERE id=?`, [id, code, id, type, partyId, requestKey, id],
        )
        return { facts, funds: await funds(), summary: (await ledger()).summary }
      }
      const before = await state()
      let target
      const outcome = await interleave(
        /SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = \? ORDER BY statement_id/i,
        () => submit().then(() => null, e => e),
        async () => {
          if (old) await statements.removeItem(old.id, id)
          target = await create(members)
        },
      )
      async function projection(statementId) {
        const [[row]] = await pool.query(
          `SELECT s.total_amount, s.settled_amount, s.balance, COALESCE(SUM(r.total_amount),0) AS actual,
                  LEAST(COALESCE(SUM(r.paid_amount),0), COALESCE(SUM(r.total_amount),0)) AS actual_paid
             FROM reconciliation_statements s LEFT JOIN reconciliation_statement_items i ON i.statement_id=s.id
             LEFT JOIN payment_records r ON r.id=i.record_id WHERE s.id=? GROUP BY s.id`, [statementId],
        )
        assert.equal(Number(row.total_amount), Number(row.actual))
        assert.equal(Number(row.settled_amount), Number(row.actual_paid))
        return [row.total_amount, row.settled_amount, row.balance].map(Number)
      }
      await projection(target.id)
      assert.equal(outcome?.code, 'PAYMENT_STATEMENT_CHANGED', outcome?.message)
      assert.equal(outcome.statusCode, 409)
      assert.deepEqual(await state(), before)
      const result = await submit()
      if (reverse) assert.equal(result.receiptBalance, 100.11)
      else assert.deepEqual(await submit(), result)
      assert.deepEqual(await funds(), before.funds)
      if (old) assert.deepEqual(await projection(old.id), [0, 0, 0])
      assert.deepEqual(await projection(target.id), convert ? [160.21, 60.1, 100.11] : reverse ? [100.11, 0, 100.11] : [100.10, 0, 100.10])
    })
  }

  await t.test('调账遇到原草稿已删除，保留软删单历史金额并允许重新核对', async t => {
    const { manual, partyId, partyName, key } = await fixture(t, 2)
    const { id } = await manual({ settlementType: 2 })
    const draft = await statements.create({ type: 2, partyName, partyId, recordIds: [id] }, operator)
    const requestKey = key()
    const submit = () => payments.createAdjustment(id, { amount: 0.02, reason: '折让', businessDate }, operator, requestKey)
    const conflict = await interleave(
      /SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = \?/i,
      () => submit().then(() => null, error => error),
      () => statements.removeStatement(draft.id),
    )
    assert.equal(conflict?.code, 'PAYMENT_STATEMENT_CHANGED')
    assert.equal((await submit()).amount, 0.02)
    const [[row]] = await pool.query('SELECT total_amount, balance FROM reconciliation_statements WHERE id=? AND deleted_at IS NOT NULL', [draft.id])
    assert.deepEqual([row.total_amount, row.balance].map(Number), [100.11, 100.11])
  })

  async function monthlyPair(t) {
    const original = await fixture(t, 2)
    const first = await original.manual({ settlementType: 2 })
    await pool.query("UPDATE sale_customers SET name=CONCAT(name,'已改名') WHERE id=?", [original.partyId])
    const other = await fixture(t, 2, original.partyName)
    const second = await other.manual({ settlementType: 2 })
    const create = (recordIds, partyId) => statements.create({ type: 2, partyName: original.partyName, partyId, recordIds }, operator)
    return { original, other, first, second, create }
  }

  for (const append of [false, true]) {
    await t.test('月结' + (append ? '追加' : '建单') + '在归属读取后发生冲减，按加锁时的实际金额汇总', async t => {
      const party = await fixture(t, 2)
      const monthly = () => party.manual({ settlementType: 2 })
      const create = recordId => statements.create({ type: 2, partyName: party.partyName, recordIds: [recordId] }, operator)
      const draft = append ? await create((await monthly()).id) : null
      const incoming = await monthly()
      const writer = await pool.getConnection()
      const acquire = pool.getConnection.bind(pool)
      let changed = false
      // 仅控制交错点。账款变更和两边的读写、隔离与提交均由不同的真实 MySQL 连接完成。
      const hook = t.mock.method(pool, 'getConnection', async () => {
        const owner = await acquire()
        const query = owner.query.bind(owner)
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        t.mock.method(owner, 'query', async (sql, args) => {
          if (!changed && /FROM payment_records WHERE id=\? FOR UPDATE/i.test(sql) && Number(args[0]) === incoming.id) {
            const [result] = await writer.query(
              'UPDATE payment_records SET total_amount=80.1234,balance=80.1234 WHERE id=?', [incoming.id],
            )
            assert.equal(result.affectedRows, 1)
            changed = true
          }
          return query(sql, args)
        })
        return owner
      }, { times: 1 })
      let result
      try {
        result = append ? await statements.addItems(draft.id, [incoming.id]) : await create(incoming.id)
      } finally {
        hook.mock.restore()
        writer.release()
      }
      assert.equal(changed, true)
      const [[row]] = await pool.query(
        'SELECT s.total_amount,s.balance,i.total_amount AS added FROM reconciliation_statements s JOIN reconciliation_statement_items i ON s.id=i.statement_id WHERE s.id=? AND i.record_id=?',
        [result.id, incoming.id],
      )
      const total = append ? 180.2334 : 80.1234
      assert.equal(Number(row.added), 80.1234)
      assert.equal(Number(row.total_amount), total)
      assert.equal(Number(row.balance), total)
      if (append) assert.equal(result.total, total)
    })
  }

  await t.test('月结建单以账款单位 ID 为准，拒绝同名不同单位及显式 ID 冲突', async t => {
    const { original, first, second, create } = await monthlyPair(t)
    await assert.rejects(create([first.id, second.id]), { statusCode: 409 })
    await assert.rejects(create([second.id], original.partyId), { statusCode: 409 })
    const statement = await create([first.id])
    assert.equal((await statements.findById(statement.id)).partyId, original.partyId)
  })

  await t.test('月结追加不能借同名更换单位，失败后原单金额不动', async t => {
    const { original, first, second, create } = await monthlyPair(t)
    const statement = await create([first.id], original.partyId)
    await assert.rejects(statements.addItems(statement.id, [second.id]), { statusCode: 409 })
    const data = await statements.findById(statement.id)
    assert.equal(data.partyId, original.partyId)
    assert.equal(data.balance, 100.11)
  })

  await t.test('同名月结草稿的抬头与成员归属冲突时不能确认，旧单无编号但归属明确时可确认', async t => {
    const { original, other, first, create } = await monthlyPair(t)
    const { id } = await create([first.id], original.partyId)
    await pool.query('UPDATE reconciliation_statements SET party_id=? WHERE id=?', [other.partyId, id])
    await assert.rejects(statements.confirm(id, operator), { statusCode: 409, code: 'STATEMENT_PARTY_MISMATCH' })
    const [[header]] = await pool.query('SELECT status,confirmed_at FROM reconciliation_statements WHERE id=?', [id])
    assert.equal(header.status, 1)
    assert.equal(header.confirmed_at, null)
    await pool.query('UPDATE reconciliation_statements SET party_id=NULL WHERE id=?', [id])
    assert.equal((await statements.confirm(id, operator)).status, 2)
    assert.equal((await statements.findById(id)).partyId, null)
  })

  for (const fault of ['抬头错配', '未分配成员错配', '未分配成员未归属', '未分配成员方向错误']) {
    await t.test('月结指定部分核销也校验整单，拒绝' + fault, async t => {
      const original = await fixture(t, 2)
      const first = await original.manual({ settlementType: 2 })
      const second = await original.manual({ settlementType: 2 })
      const other = await fixture(t, 2)
      const { id } = await statements.create({ type: 2, partyId: original.partyId, partyName: original.partyName,
        recordIds: [first.id, second.id] }, operator)
      await statements.confirm(id, operator)
      const receipt = await original.advance()
      const before = await original.funds()
      const key = original.key()
      const settle = () => receipts.settle(receipt.id, { allocations: [
        { statementId: id, amount: 5.67, itemAllocations: [{ recordId: first.id, amount: 5.67 }] },
      ] }, operator, key)
      if (fault === '抬头错配') {
        await pool.query('UPDATE reconciliation_statements SET party_id=? WHERE id=?', [other.partyId, id])
      } else {
        await pool.query('UPDATE payment_records SET party_id=?,type=? WHERE id=?', [
          fault === '未分配成员未归属' ? null : other.partyId, fault === '未分配成员方向错误' ? 1 : 2, second.id,
        ])
      }
      try {
        await assert.rejects(settle(), { statusCode: 409, code: 'STATEMENT_PARTY_MISMATCH' })
        assert.equal((await statements.findById(id)).balance, 200.22)
        const [entries] = await pool.query('SELECT id FROM payment_entries WHERE receipt_id=?', [receipt.id])
        assert.equal(entries.length, 0)
        assert.deepEqual(await original.funds(), before)
      } finally {
        await pool.query('UPDATE reconciliation_statements SET party_id=NULL WHERE id=?', [id])
        await pool.query('UPDATE payment_records SET party_id=?,type=2 WHERE id=?', [original.partyId, second.id])
      }
      assert.equal((await settle()).balance, 94.44)
      assert.equal((await settle()).balance, 94.44)
      assert.equal((await statements.findById(id)).balance, 194.55)
      assert.deepEqual(await original.funds(), before)
    })
  }

  await t.test('月结未归属组不能按同名主档自动挂靠，仍可单独建单', async t => {
    const supplier = await fixture(t, 1)
    const { id } = await supplier.manual({ settlementType: 2, partyId: null })
    const payload = { type: 1, partyName: supplier.partyName, recordIds: [id] }
    await assert.rejects(statements.create({ ...payload, partyId: supplier.partyId }, operator), { statusCode: 409 })
    const statement = await statements.create(payload, operator)
    assert.equal((await statements.findById(statement.id)).partyId, null)
    const known = await supplier.manual({ settlementType: 2 })
    await assert.rejects(statements.addItems(statement.id, [known.id]), { statusCode: 409 })
    const unknown = await supplier.manual({ settlementType: 2, partyId: null })
    await statements.addItems(statement.id, [unknown.id])
    assert.equal((await statements.findById(statement.id)).balance, 200.22)
  })

  await t.test('原抬头无单位编号的旧草稿仍能按明细真实归属追加', async t => {
    const { first, second, create } = await monthlyPair(t)
    const statement = await create([first.id])
    await pool.query('UPDATE reconciliation_statements SET party_id=NULL WHERE id=?', [statement.id])
    await assert.rejects(statements.addItems(statement.id, [second.id]), { statusCode: 409 })
    const [entry] = await pool.query(
      'INSERT INTO payment_records(type,order_no,party_id,party_name,total_amount,balance,settlement_type) SELECT type,order_no,party_id,party_name,0.01,0.01,2 FROM payment_records WHERE id=?',
      [first.id],
    )
    await statements.addItems(statement.id, [entry.insertId])
    const detail = await statements.findById(statement.id)
    assert.equal(detail.partyId, null)
    assert.equal(detail.balance, 100.12)
  })
})
