'use strict'
/**
 * 财务闭环与轻量化开票追踪契约守卫
 * 覆盖：迁移 319、专业会计/固资/跨期补录彻底下线、资金通道闭环、HR 工资资金联动、
 * 退货退款解耦、审批防自审、轻量化指定账户发票台账与瘦身后的财务导航。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(ROOT, rel))
// 按 AGENTS.md 红线：只剔整行注释，不破坏字面量中的 `http://` 等双斜杠
const stripFullLineComments = (src) => src.replace(/^\s*\/\/.*$/gm, '')

test('1. Migration 319 consolidates active finance & invoice tracking DDL idempotently (no 320 duplicate)', () => {
  const sql = read('backend/src/database/319_finance_full_loop_closure.sql')
  for (const tbl of ['payment_adjustments', 'fin_invoice_allocations']) {
    assert.ok(new RegExp(`CREATE TABLE IF NOT EXISTS\\s+\`?${tbl}\`?`).test(sql), `Migration 319 must create table ${tbl}`)
  }
  for (const marker of [
    'require_invoice',
    'invoice_exempt',
    'business_date',
    'transfer_pair_id',
    'accrued_at',
    'paid_account_id',
    'freight_settlement_mode',
    'freight_payable_id',
    'active_unique_guard',
  ]) {
    assert.ok(sql.includes(marker), `Migration 319 must define ${marker}`)
  }
  assert.equal(exists('backend/src/database/320_invoice_tracking_workbench.sql'), false, 'Migration 320 must stay merged into 319')
})

test('2. Retired heavy accounting, fixed-assets, and cross-period backfill modules are removed cleanly', () => {
  for (const retired of [
    'backend/src/constants/voucherSource.js',
    'backend/src/modules/fixed-assets/fixed-assets.routes.js',
    'backend/src/modules/accounting/voucher-engine.js',
    'backend/src/modules/accounting/accounting.period.service.js',
    'backend/src/modules/accounting/accounting.voucher.service.js',
    'backend/src/modules/accounting/accounting.ledger.service.js',
    'backend/src/modules/accounting/accounting.tax.service.js',
    'backend/src/modules/accounting/finance-backfills.service.js',
    'backend/src/modules/accounting/finance-period.guard.js',
    'backend/src/modules/finance/expense-pay.backfill.js',
    'backend/src/modules/refunds/supplier-refunds.accounting.js',
    'backend/src/modules/refunds/supplier-refunds.backfill.js',
  ]) {
    assert.equal(exists(retired), false, `${retired} must remain retired`)
  }
  const appSrc = stripFullLineComments(read('backend/src/app.js'))
  assert.ok(!appSrc.includes('/api/fixed-assets'), 'app.js must not mount /api/fixed-assets')
  const acctRoutes = stripFullLineComments(read('backend/src/modules/accounting/accounting.routes.js'))
  assert.ok(acctRoutes.includes("'/order-tracking'") && acctRoutes.includes("'/order-exempt'") && acctRoutes.includes("'/invoices'"), 'accounting.routes must expose lightweight invoice tracking endpoints')
  assert.ok(!acctRoutes.includes('/vouchers') && !acctRoutes.includes('/periods') && !acctRoutes.includes('/backfills'), 'accounting.routes must not expose retired voucher/period/backfill routes')
})

test('3. Inbound freight never capitalized into avg_cost and posts to freight payable cleanly', () => {
  const putaway = read('backend/src/modules/inbound-tasks/inbound-tasks.putaway.js')
  assert.ok(!/avg_cost\s*\+\s*.*freight_amount/.test(putaway), 'inbound freight_amount must NEVER be capitalized into avg_cost')
  const settle = stripFullLineComments(read('backend/src/modules/inbound-tasks/inbound-tasks.settle.js'))
  assert.ok(settle.includes('syncInboundFreightPayable'), 'inbound freight linkage must keep syncInboundFreightPayable')
})

test('4. Treasury & HR payroll loops require fund accounts and write fund transactions', () => {
  const paySvc = stripFullLineComments(read('backend/src/modules/payments/payments.service.js'))
  assert.ok(paySvc.includes('PAYMENT_ACCOUNT_REQUIRED'), 'payments.service must enforce PAYMENT_ACCOUNT_REQUIRED on /pay')

  const hrRoutes = stripFullLineComments(read('backend/src/modules/hr/hr.routes.js'))
  const hrSvc = stripFullLineComments(read('backend/src/modules/hr/hr.service.js'))
  assert.ok(hrRoutes.includes('accountId') && hrRoutes.includes('/accrue'), 'hr.routes must require accountId on pay and expose /accrue')
  assert.ok(hrSvc.includes('BIZ_TYPE.PAYROLL') || hrSvc.includes('bizType: 8'), 'hr.service must write finance_account_transactions(biz_type=8) on payroll pay')

  const acctSvc = stripFullLineComments(read('backend/src/modules/finance/finance-accounts.service.js'))
  assert.ok(acctSvc.includes('createTransfer') && acctSvc.includes('createOtherTransaction'), 'finance-accounts must support internal transfer and other income/expense')
})

test('5. Returns <-> Refunds decoupled, excess credit convertible, expense status=3 withdrawable, refund maker-checker', () => {
  const srSvc = stripFullLineComments(read('backend/src/modules/returns/returns-sale.service.js'))
  const prSvc = stripFullLineComments(read('backend/src/modules/returns/returns-purchase.service.js'))
  assert.ok(srSvc.includes('allowExcessCredit: true'), 'returns-sale must decouple physical return from refund via allowExcessCredit')
  assert.ok(prSvc.includes('allowExcessCredit: true'), 'returns-purchase must decouple physical return from refund via allowExcessCredit')

  const srfSvc = stripFullLineComments(read('backend/src/modules/refunds/supplier-refunds.service.js'))
  assert.ok(srfSvc.includes('[1,2,3]') || srfSvc.includes('[1, 2, 3]'), 'supplier refunds must allow PR status IN (1, 2, 3)')

  const rfSvc = stripFullLineComments(read('backend/src/modules/refunds/refund-orders.service.js'))
  assert.ok(rfSvc.includes('assertNotSelfApproval'), 'customer refund submit must enforce maker-checker separation')

  const rules = stripFullLineComments(read('backend/src/constants/documentStatusRules.js'))
  assert.ok(/expenseClaim[\s\S]*withdraw:\s*\{\s*from:\s*\[2,\s*3\]/.test(rules), 'expenseClaim status=3 approved-unpaid must allow withdraw back to draft')
  assert.ok(/expenseClaim[\s\S]*cancel:\s*\{\s*from:\s*\[1,\s*2,\s*5\]/.test(rules), 'expenseClaim cancel must require withdraw/reject before cancelling approved claim')
})

test('6. Slimmed finance nav & designated-account order invoice tracking workbench contract', () => {
  const routes = stripFullLineComments(read('frontend/src/router/routeDefinitions.ts'))
  assert.ok(!routes.includes("group: '会计'"), 'professional accounting group must be removed from top nav')
  for (const retiredPath of ['/accounting/vouchers', '/accounting/periods', '/accounting/backfills', '/fixed-assets']) {
    assert.ok(!routes.includes(`path: '${retiredPath}'`), `retired route ${retiredPath} must be removed`)
  }
  for (const p of ['/accounting/invoices', '/hr/payroll']) {
    const idx = routes.indexOf(`path: '${p}'`)
    assert.ok(idx >= 0, `routeDefinitions.ts must register ${p}`)
    const block = routes.slice(idx, idx + 320)
    assert.ok(block.includes("group: '财务'"), `${p} must stay visible in top nav group '财务'`)
  }
  const invIdx = routes.indexOf("path: '/accounting/invoices'")
  assert.ok(routes.slice(invIdx, invIdx + 240).includes("componentKey: 'InvoiceTrackingPage'"), '/accounting/invoices must mount lightweight InvoiceTrackingPage')

  const invSvc = stripFullLineComments(read('backend/src/modules/accounting/accounting.invoice.service.js'))
  assert.ok(invSvc.includes('getOrderInvoiceTracking') && invSvc.includes('setOrderInvoiceExempt'), 'accounting.invoice.service must expose order tracking & exempt APIs')
  assert.ok(invSvc.includes('fa.require_invoice = 1'), 'order invoice tracking must filter designated invoice accounts via require_invoice = 1')
  assert.ok(invSvc.includes('assertInScope'), 'setOrderInvoiceExempt must enforce warehouse scope')
})
