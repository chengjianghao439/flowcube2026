'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

process.env.JWT_SECRET ||= 'test-only-secret-not-used-for-auth-0123456789'
const { pool } = require('../backend/src/config/db')
const invoices = require('../backend/src/modules/accounting/accounting.invoice.service')
const freight = require('../backend/src/modules/logistics/logistics.freight')

test('同一账套重复无代码进项发票在写入前被拒绝', async t => {
  const trace = []
  const conn = {
    beginTransaction: async () => { trace.push('begin') },
    rollback: async () => { trace.push('rollback') },
    commit: async () => { trace.push('commit') },
    release: () => {},
    async query(sql, args) {
      if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') {
        trace.push('next transaction only')
        return [[]]
      }
      if (sql.includes('FROM acct_companies')) {
        trace.push('company lock')
        assert.equal(args[0], 2)
        return [[{ id: 2 }]]
      }
      if (sql.includes('FROM fin_invoices')) {
        trace.push('duplicate lookup')
        assert.equal(args[0], 2)
        return [[{ id: 9 }]]
      }
      trace.push('write')
      return [{ insertId: 10 }]
    },
  }
  t.mock.method(pool, 'getConnection', async () => conn)
  await assert.rejects(invoices.createInvoice({
    invoiceType: 1, invoiceNo: 'QA-001', invoiceCode: ' ', partyName: '合成供应商',
    amountNoTax: 10, taxRate: 0.1, taxAmount: 1, amountWithTax: 11, invoiceDate: '2026-11-12',
  }, null, 2), { code: 'INVOICE_DUP' })
  assert.deepEqual(trace, ['next transaction only', 'begin', 'company lock', 'duplicate lookup', 'rollback'])
})

test('无代码销项查询限定账套、方向、票号、日期和客户，在账套锁后且不泄露原票', async t => {
  const events = []
  const conn = {
    beginTransaction: async () => events.push('begin'),
    rollback: async () => events.push('rollback'),
    release: () => events.push('release'),
    async query(sql, args) {
      if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') return [[]]
      if (sql.includes('FROM acct_companies')) {
        assert.match(sql, /FOR UPDATE/)
        assert.deepEqual(args, [8])
        events.push('lock')
        return [[{ id: 8 }]]
      }
      assert.match(sql, /SELECT id FROM fin_invoices/)
      assert.match(sql, /company_id = \? AND invoice_type = \? AND invoice_no = \? AND invoice_date = \?/)
      assert.match(sql, /invoice_code IS NULL OR TRIM\(invoice_code\) = ''/)
      assert.match(sql, /deleted_at IS NULL AND id <> \?/)
      assert.deepEqual(args, [8, 2, 'OUT-1', '2026-12-18', 0, 'TAX8', 'TAX8', '合成销项'])
      events.push('check')
      return [[{ id: 98652 }]]
    },
  }
  t.mock.method(pool, 'getConnection', async () => conn)
  await assert.rejects(invoices.createInvoice({
    invoiceType: 2, invoiceNo: ' OUT-1 ', invoiceCode: ' ', partyName: ' 合成销项 ', partyTaxNo: ' TAX8 ',
    amountNoTax: 100, taxRate: 0.13, taxAmount: 13, amountWithTax: 113, invoiceDate: '2026-12-18',
  }, null, 8), e => {
    assert.equal(e.code, 'INVOICE_DUP')
    assert.match(e.message, /客户.*销项/)
    assert.doesNotMatch(e.message, /98652|TAX8|合成销项/)
    return true
  })
  assert.deepEqual(events, ['begin', 'lock', 'check', 'rollback', 'release'])
})

test('没有同承运商寄付证据的账单不得创建应付', async t => {
  const writes = []
  const conn = {
    beginTransaction: async () => {},
    rollback: async () => {},
    release: () => {},
    async query(sql) {
      if (sql.includes('FROM carriers')) return [[{ id: 1, name: '合成承运商' }]]
      if (sql.includes('FROM logistics_freight_settlements')) return [[]]
      if (sql.includes('FROM logistics_freight_bills')) {
        // LEFT JOIN returns an unmatched bill; an eligibility filter must keep it out.
        return sql.includes('w.freight_type = 1') && !sql.includes('OR b.waybill_id IS NULL')
          ? [[]] : [[{ id: 3, actual_freight: '5.00', waybill_id: null }]]
      }
      writes.push(sql)
      throw Error('生成运费时执行了非预期写入')
    },
  }
  t.mock.method(pool, 'getConnection', async () => conn)
  await assert.rejects(freight.generateSettlement({ carrierId: 1, billPeriod: '2026-11' }), { code: 'FREIGHT_NO_ELIGIBLE_BILLS' })
  assert.deepEqual(writes, [])
})

test('运费账单录入拒绝半分', async t => {
  const deny = async () => { throw Error('不应访问数据库') }
  t.mock.method(pool, 'query', deny)
  t.mock.method(pool, 'getConnection', deny)
  await assert.rejects(freight.createFreightBill({ carrierId: 1, trackingNo: 'T', actualFreight: 0.005 }), { code: 'CASH_PRECISION_INVALID' })
})

test('工资发放拒绝非法日期且不得推进工资单', async t => {
  const hr = require('../backend/src/modules/hr/hr.service')
  const queries = []
  const conn = {
    beginTransaction: async () => {},
    release() {},
    rollback: async () => {},
    query: async sql => {
      queries.push(sql)
      throw Error('意外访问工资单')
    },
  }
  t.mock.method(pool, 'getConnection', async () => conn)
  await assert.rejects(hr.payPayroll(1, { paidDate: '2026-02-31', accountId: 1 }, {}), e => e.statusCode === 400)
  assert.ok(queries.every(sql => !sql.includes('hr_payrolls')))
})
