'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { configureTestEnvironment, validateTestEnvironment } = require('./helpers/testEnvironment')
configureTestEnvironment()
validateTestEnvironment()
const { pool } = require('../backend/src/config/db')
const payments = require('../backend/src/modules/payments/payments.service')
const statements = require('../backend/src/modules/payments/reconciliation-statements.service')
const receipts = require('../backend/src/modules/payments/payment-receipts.service')
const { interleave } = require('./helpers/interleaved-read')
const exportsService = require('../backend/src/modules/export/export.service')

test('按单登记未结清查询：历史未付、部分付款、结清切换及导出口径一致', async t => {
  const name = `DEFAULT-${randomUUID().slice(0,8)}`
  const ids = []
  const receiptIds = []
  const statementIds = []
  try {
    for (const type of [1,2]) {
      for (const [suffix,status,paid,balance,settlement,date] of [
        ['OLD',1,0,100,1,'2025-01-01'], ['PART',2,30,70,1,'2025-02-01'],
        ['PAID',3,100,0,1,'2025-03-01'], ['ZERO',1,0,0,1,'2025-04-01'],
        ['MONTH',1,0,100,2,'2025-05-01'],
      ]) {
        const [r] = await pool.query('INSERT INTO payment_records(type,order_no,party_name,total_amount,paid_amount,balance,status,settlement_type,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
          [type,`${name}-${type}-${suffix}`,name,paid+balance,paid,balance,status,settlement,date])
        ids.push(r.insertId)
      }
      await t.test(`${type===1?'应付':'应收'}默认未结清涵盖旧单和部分付款，排除结清、零余额、月结`, async () => {
        const q = { type,partyName:name,status:'unsettled',settlementTypes:'1,3,4' }
        const data = await payments.findAll(q)
        assert.deepEqual(data.list.map(r=>r.orderNo.split('-').at(-1)),['PART','OLD'])
        assert.equal(data.summary.balance,170)
        assert.equal(data.pagination.total,2)
        const exported = await exportsService.getPaymentsExportPayload(q)
        assert.equal(exported.rows.length,2)
      })
      await t.test(`${type===1?'应付':'应收'}可显式查看结清或全部；导出同样遵守单号与日期筛选`, async () => {
        const q = {type,partyName:name,settlementTypes:'1,3,4'}
        assert.equal((await payments.findAll({...q,status:3})).pagination.total,1)
        assert.equal((await payments.findAll(q)).pagination.total,4)
        const selected = {...q,orderNo:`${name}-${type}-PART`,startDate:'2025-02-01',endDate:'2025-02-01'}
        assert.equal((await exportsService.getPaymentsExportPayload(selected)).rows.length,1)
      })
    }
    for (const type of [1, 2]) await t.test(`只读来源 DTO ${type}: 原单身份、NULL 来源及四位金额保持`, async () => {
      const orderId = 900000000000 + Math.floor(Math.random() * 1000000000)
      const records = []
      for (const sourceId of [orderId, null]) {
        const [result] = await pool.query('INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,paid_amount,balance,status,settlement_type) VALUES(?,?,?,?,?,?,?,?,?)',
          [type,sourceId,`${name}-${type}-${sourceId ? 'SRC' : 'MAN'}`,name,'100.1234','30.0123','70.1111',2,1])
        ids.push(result.insertId); records.push(result.insertId)
      }
      const [r] = await pool.query('INSERT INTO payment_receipts(receipt_no,type,party_name,amount,settled_amount,balance,payment_date) VALUES(?,?,?,?,?,?,?)',
        [`${name}-${type}-R`,type,name,'80.1234','20.0123','60.1111','2026-10-03'])
      receiptIds.push(r.insertId)
      await pool.query('INSERT INTO payment_entries(record_id,receipt_id,amount,payment_date) VALUES ?', [records.map((id,index) => [id,r.insertId,index ? '10.0062' : '10.0061','2026-10-03'])])
      const [st] = await pool.query('INSERT INTO reconciliation_statements(statement_no,type,party_name,total_amount,settled_amount,balance) VALUES(?,?,?,?,?,?)',
        [`${name}-${type}-S`,type,name,0,0,0])
      statementIds.push(st.insertId)
      await pool.query('INSERT INTO reconciliation_statement_items(statement_id,record_id,order_no,total_amount) VALUES ?', [records.map(id => [st.insertId,id,`${name}-${id}`,100.1234])])
      const receipt = await require('../backend/src/modules/payments/payment-receipts.service').findById(r.insertId)
      const statement = await require('../backend/src/modules/payments/reconciliation-statements.service').findById(st.insertId)
      const list = (await payments.findAll({type,partyName:name})).list.filter(x => records.includes(x.id))
      assert.equal(list.find(x => x.id === records[0]).orderId, orderId)
      assert.equal(list.find(x => x.id === records[1]).orderId, null)
      assert.deepEqual(receipt.settlements.map(x => [x.orderId,x.type]), [[orderId,type],[null,type]])
      assert.deepEqual(records.map(id => { const item = statement.items.find(x => x.recordId === id); return [item.orderId,item.type] }), [[orderId,type],[null,type]])
      assert.equal(receipt.amount,80.1234); assert.equal(receipt.settledAmount,20.0123); assert.equal(receipt.balance,60.1111)
      assert.equal(statement.totalAmount,200.2468); assert.equal(statement.settledAmount,60.0246); assert.equal(statement.balance,140.2222); assert.equal(statement.balance.toFixed(4),'140.2222')
      assert.equal(receipt.settlements[0].orderBalance,70.1111)
    })
    await t.test('同名同编号的供应商与客户必须按方向筛选，编号不合法时列表和导出都拒绝', async () => {
      const partyId = 811000000 + Math.floor(Math.random() * 1000000)
      await pool.query('UPDATE payment_receipts SET party_id=? WHERE id IN (?)', [partyId,receiptIds])
      for (const type of [1,2]) {
        const q = { type, partyId: String(partyId), partyName: name }
        const result = await receipts.findAll(q)
        assert.equal(result.pagination.total, 1)
        assert.equal(result.list[0].type, type)
        assert.equal((await exportsService.getPaymentReceiptsExportPayload(q)).rows.length, 1)
      }
      assert.equal((await receipts.findAll({ partyName: name, partyId: '' })).pagination.total, 2)
      const isRejected = e => e.statusCode === 400 && /往来单位|方向|编号/.test(e.message)
      for (const [service, method] of [
        [receipts, 'getPaymentReceiptsExportPayload'], [payments, 'getPaymentsExportPayload'], [statements, 'getStatementsExportPayload'],
      ]) {
        const malformed = [
          { partyId }, { partyId: 0, type: 1 }, { type: 1, partyId: -1 }, { type: 2, partyId: 'invalid' },
          { type: 1, partyId: [String(partyId)] }, { type: 2, partyId: '1e2' }, { type: '2', partyId: '9007199254740992' },
          { type: ['2'], partyId }, { type: '3', partyId }, { type: '0' }, { type: true }, { type: '  ' },
        ]
        if (service === statements) malformed.push({ customerId: [partyId] }, { recordId: '1.5' })
        for (const input of malformed) {
          const q = { partyName: name, ...input }
          await assert.rejects(service.findAll(q), isRejected, method + ' 列表 ' + JSON.stringify(input))
          await assert.rejects(exportsService[method](q), isRejected, method + ' 导出 ' + JSON.stringify(input))
        }
      }
    })
    await pool.query('UPDATE payment_records SET confirm_status=IF(order_no=?,0,1) WHERE id IN (?)', [`${name}-1-PART`, ids])
    for (const [method, key, titles, directions, amountHeaders] of [
      ['getPaymentsExportPayload', 'orderNo', ['应收应付账款', '应付账款', '应收账款'], ['应付', '应收'], ['已收付金额', '已付金额', '已收金额']],
      ['getPaymentReceiptsExportPayload', 'receiptNo', ['收付款单', '付款单', '收款单'], ['付款', '收款'], ['收付金额', '付款金额', '收款金额']],
      ['getStatementsExportPayload', 'statementNo', ['往来对账单', '供应商对账单', '客户对账单'], ['供应商', '客户']],
    ]) {
      await t.test(`${titles[0]} 同名往来单位按每行原始类型区分，单方向沿用原表`, async () => {
        for (const type of [undefined, '', '1', '2']) {
          const side = Number(type || 0)
          const result = await exportsService[method]({ partyName: name, type })
          assert.equal(result.sheetName, titles[side])
          assert.ok(result.filename.startsWith(titles[side]))
          const headers = result.columns.map(col => col.header)
          assert.equal(headers[1], ['往来单位', '供应商', '客户'][side])
          assert.equal(headers.length, side ? 10 : 11)
          assert.equal(headers.indexOf('方向'), side ? -1 : 10)
          if (amountHeaders) assert.ok(headers.includes(amountHeaders[side]))
          const count = key === 'orderNo' ? 7 : 1
          assert.equal(result.rows.length, side ? count : count * 2)
          const actualDirections = new Set()
          for (const row of result.rows) {
            const origin = Number(row[key].slice(name.length + 1, name.length + 2))
            assert.ok(origin === 1 || origin === 2)
            actualDirections.add(origin)
            if (!side) assert.equal(row.direction, directions[origin - 1])
            if (key === 'receiptNo') assert.equal(row.amount, 80.1234)
            if (key === 'statementNo') assert.equal(row.totalAmount, 200.2468)
            if (key === 'orderNo') {
              const expected = row.orderNo.endsWith('-PART') ? '待确认' : '已确认'
              assert.equal(row.confirmText, origin === 1 ? expected : '')
            }
          }
          assert.deepEqual(actualDirections, new Set(side ? [side] : [1, 2]))
        }
        const empty = await exportsService[method]({ partyName: `${name}-empty` })
        assert.equal(empty.sheetName, titles[0])
        assert.equal(empty.columns.at(-1).header, '方向')
        assert.deepEqual(empty.rows, [])
      })
    }
    const receiptPage = /FROM payment_receipts r[\s\S]*ORDER BY r\.created_at DESC, r\.id DESC LIMIT/
    const recordPage = /FROM payment_records pr[\s\S]*ORDER BY pr\.created_at DESC, pr\.id DESC LIMIT/
    for (const [label, service, gate, expected] of [
      ['账款', payments, recordPage, { totalAmount: 12.34, paidAmount: 0, balance: 12.34 }],
      ['收款单', receipts, receiptPage, { amount: 12.34, settledAmount: 0, balance: 12.34 }],
      ['收款单追溯', null, /FROM payment_receipts r[\s\S]*WHERE r\.id=\?/],
    ]) {
      await t.test(`${label}：取回第一页或单头后新发生核销，行、合计与明细不跨时点`, async () => {
        const party = `S-${randomUUID().slice(0, 8)}`
        const [record] = await pool.query(
          'INSERT INTO payment_records(type,order_no,party_name,total_amount,paid_amount,balance,status,settlement_type) VALUES(2,?,?,12.34,0,12.34,1,1)',
          [party, party],
        )
        ids.push(record.insertId)
        const [slip] = await pool.query(
          'INSERT INTO payment_receipts(receipt_no,type,party_name,amount,settled_amount,balance,status,payment_date) VALUES(?,2,?,12.34,0,12.34,1,?)',
          [party, party, '2026-10-03'],
        )
        receiptIds.push(slip.insertId)
        const write = async () => {
          const writer = await pool.getConnection()
          try {
            await writer.beginTransaction()
            await writer.query('UPDATE payment_receipts SET settled_amount=amount,balance=0,status=3 WHERE id=?', [slip.insertId])
            await writer.query('UPDATE payment_records SET paid_amount=total_amount,balance=0,status=3 WHERE id=?', [record.insertId])
            await writer.query('INSERT INTO payment_entries(record_id,receipt_id,amount,payment_date) VALUES(?,?,12.34,?)', [record.insertId, slip.insertId, '2026-10-03'])
            await writer.commit()
          } catch (e) {
            await writer.rollback()
            throw e
          } finally { writer.release() }
        }
        if (service) {
          const filters = { type: 2, partyName: party, status: 1, pageSize: 1 }
          const beyond = await service.findAll({ ...filters, page: 2 })
          assert.deepEqual(beyond.list, [])
          assert.equal(beyond.pagination.total, 1)
          assert.deepEqual(beyond.summary, expected)
          const read = () => service.findAll(filters)
          const page = await interleave(gate, read, write)
          assert.deepEqual(page.list.map(x => x.balance), [12.34])
          assert.equal(page.pagination.total, 1)
          assert.deepEqual(page.summary, expected)
          const next = await read()
          assert.equal(next.pagination.total, 0)
          assert.deepEqual(next.list, [])
          assert.deepEqual(Object.values(next.summary), [0, 0, 0])
        } else {
          const read = () => receipts.findById(slip.insertId, { trace: true })
          const detail = await interleave(gate, read, write)
          assert.equal(detail.balance, 12.34)
          assert.deepEqual(detail.settlements, [])
          const next = await read()
          assert.equal(next.balance, 0)
          assert.deepEqual(next.settlements.map(x => [x.recordId, x.amount, x.orderBalance]), [[record.insertId, 12.34, 0]])
        }
      })
    }
    await t.test('按单账款最大合法结束日不应加一天溢出而清空列表', async () => {
      const q = { type: 2, partyName: name }
      const page = await payments.findAll(q)
      assert.equal(page.pagination.total, 7)
      assert.deepEqual(await payments.findAll({ ...q, endDate: '9999-12-31' }), page)
    })
    await t.test('收付款单导出超过一页时最后一笔与第一页同一时点，刷新可见最新核销', async () => {
      const label = `RS-${randomUUID().slice(0,8)}`
      const rows = Array.from({ length: 501 }, (_, i) => [`${label}-${i}`, 2, label, 100, 0, 100, 1, '2025-07-01'])
      await pool.query('INSERT INTO payment_receipts(receipt_no,type,party_name,amount,settled_amount,balance,status,payment_date) VALUES ?', [rows])
      const [inserted] = await pool.query('SELECT id,receipt_no FROM payment_receipts WHERE party_name=? ORDER BY id', [label])
      receiptIds.push(...inserted.map(x => x.id))
      const read = () => exportsService.getPaymentReceiptsExportPayload({ partyName: label, type: 2 })
      const file = await interleave(receiptPage, read, () => pool.query(
        'UPDATE payment_receipts SET settled_amount=28.89,balance=71.11,status=2 WHERE id=?', [inserted[0].id],
      ))
      assert.equal(file.rows.length, 501)
      assert.deepEqual(file.rows.map(x => x.receiptNo), inserted.map(x => x.receipt_no).reverse())
      assert.equal(file.rows.at(-1).balance, 100)
      assert.equal((await read()).rows.at(-1).balance, 71.11)
    })
    for (const view of ['普通列表', '已确认筛选', '详情', '最大结束日']) {
      await t.test(`月结对账单：${view}按同一时点核对单头和有效明细`, async () => {
        const party = `ST-${randomUUID().slice(0,8)}`
        const create = async suffix => {
          const no = party + suffix
          const [record] = await pool.query(
            'INSERT INTO payment_records(type,order_no,party_name,total_amount,paid_amount,balance,status,settlement_type) VALUES(2,?,?,12.3456,0,12.3456,1,2)',
            [no, party],
          )
          ids.push(record.insertId)
          const [statement] = await pool.query(
            'INSERT INTO reconciliation_statements(statement_no,type,party_name,total_amount,settled_amount,balance,status) VALUES(?,2,?,12.3456,0,12.3456,2)',
            [no, party],
          )
          statementIds.push(statement.insertId)
          await pool.query(
            'INSERT INTO reconciliation_statement_items(statement_id,record_id,order_no,total_amount) VALUES(?,?,?,12.3456)',
            [statement.insertId, record.insertId, no],
          )
          return { record: record.insertId, statement: statement.insertId }
        }
        const original = await create('-1')
        const returned = () => pool.query(
          `UPDATE reconciliation_statements s JOIN reconciliation_statement_items i ON i.statement_id=s.id
             JOIN payment_records r ON r.id=i.record_id
              SET s.total_amount=0,s.balance=0,s.status=3,r.total_amount=0,r.balance=0,r.status=3
            WHERE s.id=?`, [original.statement],
        )
        if (view === '详情') {
          const read = () => statements.findById(original.statement)
          const first = await interleave(/FROM reconciliation_statements WHERE id=\?/, read, returned)
          assert.deepEqual([first.status, first.balance, first.items[0].balance], [2, 12.3456, 12.3456])
          const after = await read()
          assert.deepEqual([after.status, after.balance, after.items[0].balance], [3, 0, 0])
          return
        }
        const filters = { type: 2, partyName: party, pageSize: 1 }
        if (view === '最大结束日') {
          const page = await statements.findAll(filters)
          assert.equal(page.pagination.total, 1)
          assert.deepEqual(await statements.findAll({ ...filters, endDate: '9999-12-31' }), page)
          return
        }
        const live = view === '已确认筛选'
        if (live) filters.status = 2
        const beyond = await statements.findAll({ ...filters, page: 2 })
        assert.deepEqual(beyond.list, [])
        assert.equal(beyond.pagination.total, 1)
        const read = () => statements.findAll(filters)
        const first = await interleave(/FROM reconciliation_statements s\b/, read, live ? returned : () => create('-2'))
        assert.deepEqual(first.list.map(x => [x.id, x.status, x.balance]), [[original.statement, 2, 12.3456]])
        assert.equal(first.pagination.total, 1)
        const next = await read()
        assert.equal(next.pagination.total, live ? 0 : 2)
        assert.equal(next.list.length, live ? 0 : 1)
        if (live) {
          const cleared = await statements.findAll({ ...filters, status: 3, recordId: original.record })
          assert.deepEqual(cleared.list.map(x => [x.status, x.itemCount, x.balance]), [[3, 1, 0]])
          assert.equal(cleared.pagination.total, 1)
        }
      })
    }
    await t.test('账款及对账导出分页均使用开始时的成员及余额', async () => {
      const reports = require('../backend/src/modules/reports/reports.service')
      const label = `SNAP-${randomUUID().slice(0,8)}`
      const rows = Array.from({ length: 502 }, (_, i) => [1, `${label}-${i}`,
        i === 501 ? '候补行' : label, 100, 0, 100, 1, 2, '2025-07-01'])
      const [result] = await pool.query(
        'INSERT INTO payment_records(type,order_no,party_name,total_amount,paid_amount,balance,status,settlement_type,created_at) VALUES ?', [rows],
      )
      assert.equal(result.affectedRows, 502)
      const [inserted] = await pool.query('SELECT id,order_no FROM payment_records WHERE order_no LIKE ? ORDER BY id', [`${label}-%`])
      ids.push(...inserted.map(r => r.id))
      const original = inserted[0].id, substitute = inserted[501].id, revalued = inserted[1].id

      for (const [service, method, exportMethod] of [
        [payments, 'findAll', 'getPaymentsExportPayload'],
        [reports, 'reconciliationReport', 'getReconciliationExportPayload'],
      ]) {
        const find = service[method]
        const writer = await pool.getConnection()
        service[method] = async (...args) => {
          const page = await find(...args)
          if (args[0].page === 1) {
            await writer.beginTransaction()
            await writer.query('UPDATE payment_records SET party_name=? WHERE id=?', ['已移出范围', original])
            await writer.query('UPDATE payment_records SET party_name=? WHERE id=?', [label, substitute])
            await writer.query('UPDATE payment_records SET paid_amount=65,balance=35 WHERE id=?', [revalued])
            await writer.commit()
          }
          return page
        }
        try {
          const exported = await exportsService[exportMethod]({ type: 1, partyName: label })
          assert.equal(exported.rows.length, 501)
          assert.deepEqual(exported.rows.map(row => row.orderNo), inserted.slice(0, 501).map(row => row.order_no).reverse())
          assert.equal(exported.rows.find(row => row.orderNo === inserted[1].order_no).balance, 100)
        } finally {
          service[method] = find
          try {
            await writer.rollback()
            await writer.query('UPDATE payment_records SET party_name=? WHERE id=?', [label, original])
            await writer.query('UPDATE payment_records SET party_name=? WHERE id=?', ['候补行', substitute])
            await writer.query('UPDATE payment_records SET paid_amount=0,balance=100 WHERE id=?', [revalued])
          } finally { writer.release() }
        }
      }
    })
  } finally {
    if (receiptIds.length) await pool.query('DELETE FROM payment_entries WHERE receipt_id IN (?)',[receiptIds])
    if (statementIds.length) {
      await pool.query('DELETE FROM reconciliation_statement_items WHERE statement_id IN (?)',[statementIds])
      await pool.query('DELETE FROM reconciliation_statements WHERE id IN (?)',[statementIds])
    }
    if (receiptIds.length) await pool.query('DELETE FROM payment_receipts WHERE id IN (?)',[receiptIds])
    if (ids.length) {
      await pool.query('DELETE FROM party_ledger_events WHERE record_id IN (?)',[ids])
      await pool.query('DELETE FROM payment_records WHERE id IN (?)',[ids])
    }
    await pool.end()
  }
})
