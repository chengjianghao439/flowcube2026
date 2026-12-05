'use strict'
/**
 * 财务全链路闭环整改契约守卫（Phase 1–3）
 * 覆盖：迁移 319、试算平衡不重算 6602、多账套定位 A 隔离、待认证进项税 222104、
 * 资金绕过通道封堵、退货退款解耦、结账顺序与防跳期反结账、HR/固资准则合规、
 * 发票跨月/多单/认证日期及 8 个核心会计导航入口曝光。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
// 按 AGENTS.md 红线：只剔整行注释，不破坏字面量中的 `http://` 等双斜杠
const stripFullLineComments = (src) => src.replace(/^\s*\/\/.*$/gm, '')

test('1. Migration 319 defines all 7 preset accounts and 4 new finance tables idempotently', () => {
  const sql = read('backend/src/database/319_finance_full_loop_closure.sql')
  for (const code of ['222103', '222104', '6603', '6301', '6701', '6711', '1221']) {
    assert.ok(sql.includes(`'${code}'`), `Migration 319 must seed account ${code}`)
  }
  for (const tbl of ['payment_adjustments', 'fin_invoice_allocations', 'acct_opening_balances', 'acct_consolidation_eliminations']) {
    assert.ok(new RegExp(`CREATE TABLE IF NOT EXISTS\\s+\`?${tbl}\`?`).test(sql), `Migration 319 must create table ${tbl}`)
  }
  const vs = stripFullLineComments(read('backend/src/constants/voucherSource.js'))
  for (const key of ['MANUAL_RECEIVABLE', 'INPUT_VAT_CERTIFY', 'INVOICE_TAX_ADJUST', 'FUND_TRANSFER', 'FUND_OTHER', 'PAYMENT_ADJUSTMENT', 'VAT_TRANSFER', 'PENDING_PROPERTY_CLOSE']) {
    assert.ok(vs.includes(key), `voucherSource.js must declare ${key}`)
  }
})

test('2. Trial balance accumulates rawById (no 6602 double-counting) and getAccountLedger expands children', () => {
  const src = stripFullLineComments(read('backend/src/modules/accounting/accounting.ledger.service.js'))
  assert.ok(src.includes('rawById'), 'getTrialBalance must use rawById for totals to avoid parent+child double-counting')
  assert.ok(src.includes('hasChildren'), 'getAccountLedger must expand child accounts via hasChildren')
  assert.ok(/fa\.company_id\s*=\s*\?/.test(src), 'getCashFlow must isolate cash flow by finance_accounts.company_id')
})

test('3. Multi-company Option A: operating sources locked to companyId === 1 (subsidiaries never clone company 1)', () => {
  const engine = stripFullLineComments(read('backend/src/modules/accounting/voucher-engine.js'))
  const comp = stripFullLineComments(read('backend/src/modules/accounting/accounting.period-completeness.js'))
  assert.ok(engine.includes('OPERATING_FUND_COMPANY_ID'), 'voucher-engine must gate operating builders to OPERATING_FUND_COMPANY_ID')
  assert.ok(engine.includes('cid === OPERATING_FUND_COMPANY_ID') || engine.includes('isOperatingCompany'), 'voucher-engine must check operating company before running operating builders')
  assert.ok(comp.includes('OPERATING_FUND_COMPANY_ID') || comp.includes('cid === 1'), 'period completeness must gate operating checks to company 1')
})

test('4. Tax-exclusive 1405 + 222104 pending input VAT + INPUT_VAT_CERTIFY + freight never in avg_cost', () => {
  const engine = stripFullLineComments(read('backend/src/modules/accounting/voucher-engine.js'))
  assert.ok(engine.includes("'222104'"), 'voucher-engine must post pending input VAT to 222104')
  assert.ok(engine.includes('buildInputVatCertify'), 'voucher-engine must build INPUT_VAT_CERTIFY vouchers')
  assert.ok(engine.includes('buildInvoiceTaxAdjust'), 'voucher-engine must build cross-month INVOICE_TAX_ADJUST vouchers')
  const putaway = read('backend/src/modules/inbound-tasks/inbound-tasks.putaway.js')
  assert.ok(!/avg_cost\s*\+\s*.*freight_amount/.test(putaway), 'inbound freight_amount must NEVER be capitalized into avg_cost')
  const settle = stripFullLineComments(read('backend/src/modules/inbound-tasks/inbound-tasks.settle.js'))
  assert.ok(settle.includes('syncInboundFreightPayable') && settle.includes("'6601'"), 'inbound freight linkage must post to expense account 6601')
})

test('5. Treasury bypasses closed: payments/HR/fixed-assets require fund accounts & period guards', () => {
  const payRoutes = stripFullLineComments(read('backend/src/modules/payments/payments.routes.js'))
  const paySvc = stripFullLineComments(read('backend/src/modules/payments/payments.service.js'))
  assert.ok(paySvc.includes('PAYMENT_ACCOUNT_REQUIRED'), 'payments.service must enforce PAYMENT_ACCOUNT_REQUIRED on /pay')
  assert.ok(payRoutes.includes('credit-account-options'), 'payments.routes must expose credit-account-options for manual AR')
  assert.ok(paySvc.includes('credit_account_code'), 'payments.service must persist credit_account_code on manual AR')

  const hrRoutes = stripFullLineComments(read('backend/src/modules/hr/hr.routes.js'))
  const hrSvc = stripFullLineComments(read('backend/src/modules/hr/hr.service.js'))
  assert.ok(hrRoutes.includes('accountId') && hrRoutes.includes('/accrue'), 'hr.routes must require accountId on pay and expose /accrue')
  assert.ok(hrSvc.includes('BIZ_TYPE.PAYROLL') || hrSvc.includes('bizType: 8'), 'hr.service must write finance_account_transactions(biz_type=8) on payroll pay')

  const faSvc = stripFullLineComments(read('backend/src/modules/fixed-assets/fixed-assets.service.js'))
  assert.ok(faSvc.includes("DATE_FORMAT(acquire_date, '%Y%m') < ?") || faSvc.includes("DATE_FORMAT(acquire_date,'%Y%m') < ?"), 'fixed-assets depreciation must start next month (China GAAP)')
  assert.ok(faSvc.includes('BIZ_TYPE.FIXED_ASSET') || faSvc.includes('bizType: 9'), 'fixed-assets must write fund transactions(biz_type=9) on cash acquire/dispose')

  const acctSvc = stripFullLineComments(read('backend/src/modules/finance/finance-accounts.service.js'))
  assert.ok(acctSvc.includes('assertFinancePeriodOpen'), 'finance-accounts.adjust must enforce period open guard')
  assert.ok(acctSvc.includes('createTransfer') && acctSvc.includes('createOtherTransaction'), 'finance-accounts must support internal transfer and other income/expense')
})

test('6. Returns <-> Refunds decoupled, excess credit convertible, expense status=3 withdrawable, refund maker-checker', () => {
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

test('7. Period close gates & sequential reopen + slimmed finance nav (accounting hidden, invoices & payroll kept)', () => {
  const periodSvc = stripFullLineComments(read('backend/src/modules/accounting/accounting.period.service.js'))
  for (const code of ['ACCT_EARLIER_PERIOD_OPEN', 'ACCT_LATER_PERIOD_CLOSED', 'ACCT_PENDING_BACKFILL_EXISTS', 'ACCT_ASSET_DEPRECIATION_REQUIRED']) {
    assert.ok(periodSvc.includes(code), `accounting.period.service must enforce ${code}`)
  }
  assert.ok(periodSvc.includes('getPreCloseChecklist') && periodSvc.includes('closePendingProperty') && periodSvc.includes('transferVatToUnpaid'))

  const routes = stripFullLineComments(read('frontend/src/router/routeDefinitions.ts'))
  assert.ok(!routes.includes("group: '会计'"), 'professional accounting group must stay hidden from top nav')
  for (const p of ['/accounting/invoices', '/hr/payroll']) {
    const idx = routes.indexOf(`path: '${p}'`)
    assert.ok(idx >= 0, `routeDefinitions.ts must register ${p}`)
    const block = routes.slice(idx, idx + 320)
    assert.ok(block.includes("group: '财务'"), `${p} must stay visible in top nav group '财务'`)
  }
  const invIdx = routes.indexOf("path: '/accounting/invoices'")
  assert.ok(routes.slice(invIdx, invIdx + 240).includes("componentKey: 'InvoiceTrackingPage'"), '/accounting/invoices must mount lightweight InvoiceTrackingPage')
})

test('8. Migration 320 & designated-account order invoice tracking workbench contract', () => {
  const sql = read('backend/src/database/320_invoice_tracking_workbench.sql')
  assert.ok(sql.includes('require_invoice') && sql.includes('finance_accounts'), 'Migration 320 must add finance_accounts.require_invoice')
  assert.ok(sql.includes('purchase_orders') && sql.includes('sale_orders') && sql.includes('invoice_exempt'), 'Migration 320 must add invoice_exempt to purchase_orders & sale_orders')

  const invSvc = stripFullLineComments(read('backend/src/modules/accounting/accounting.invoice.service.js'))
  assert.ok(invSvc.includes('getOrderInvoiceTracking') && invSvc.includes('setOrderInvoiceExempt'), 'accounting.invoice.service must expose order tracking & exempt APIs')
  assert.ok(invSvc.includes('fa.require_invoice = 1'), 'order invoice tracking must filter designated invoice accounts via require_invoice = 1')
  assert.ok(invSvc.includes('assertInScope'), 'setOrderInvoiceExempt must enforce warehouse scope')
})
