'use strict'
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-secret-key-for-procurement-guards-32chars'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const { SOURCE_TYPES, DIR } = require('../backend/src/constants/voucherSource')
const { buildPurchaseReturn, assertPurchaseReturnPeriodCurrent, hashSpec, toDateStr, round2 } = require('../backend/src/modules/accounting/voucher-engine')
const { buildCrossPeriodPurchaseSpecs } = require('../backend/src/modules/accounting/voucher-purchase-periods')
const { getExpectedStock, lockExpectedPurchaseOrders } = require('../backend/src/utils/expectedStock')
const { assertReturnPaymentHeadroom } = require('../backend/src/modules/returns/returns.helpers')
const { PERMISSIONS } = require('../backend/src/constants/permissions')

test('P0-2: buildPurchaseReturn 仅纳入有原采购单的退货，过滤无源退货且使用 COALESCE(executed_at, updated_at)', async () => {
  const queries = []
  const conn = {
    async query(sql) {
      queries.push(sql)
      return [[
        { id: 10, return_no: 'PR001', purchase_order_id: 5, supplier_id: 2, supplier_name: '甲供应商', total_amount: '120.00', vdate: '2026-12-03' },
      ]]
    },
  }
  const specs = await buildPurchaseReturn(conn)
  assert.match(queries[0], /purchase_order_id IS NOT NULL/)
  assert.match(queries[0], /COALESCE\(pr\.executed_at,\s*pr\.updated_at\)/)
  assert.equal(specs.length, 1)
  assert.equal(specs[0].sourceType, SOURCE_TYPES.PURCHASE_RETURN)
  assert.equal(specs[0].legs[0].code, '2202')
  assert.equal(specs[0].legs[1].code, '1405')
})

test('P0-2: assertPurchaseReturnPeriodCurrent 拒绝未生成或陈旧的当期采购退货凭证，放行已生成最新凭证', async () => {
  const row = { id: 11, return_no: 'PR011', purchase_order_id: 6, supplier_id: 3, supplier_name: '乙供应商', total_amount: '88.50', vdate: '2026-12-04' }
  const expectedLegs = [
    { code: '2202', direction: DIR.DEBIT, amount: 88.5, auxType: 1, auxId: 3, auxName: '乙供应商', summary: '冲减应付' },
    { code: '1405', direction: DIR.CREDIT, amount: 88.5, summary: '退货出库' },
  ]
  const validHash = hashSpec(toDateStr(row.vdate), expectedLegs.map(l => ({ ...l, amount: round2(l.amount) })))

  // 1) 未生成凭证 → 409 ACCT_BUSINESS_VOUCHER_REQUIRED
  const missingConn = {
    async query(sql) {
      if (sql.includes('FROM purchase_returns')) return [[row]]
      if (sql.includes('FROM fin_invoice_allocations')) return [[]]
      if (sql.includes('FROM fin_invoices')) return [[]]
      if (sql.includes('FROM acct_vouchers')) return [[]]
      throw new Error('Unexpected SQL: ' + sql)
    },
  }
  await assert.rejects(
    () => assertPurchaseReturnPeriodCurrent(missingConn, '202612', 1),
    err => err && err.statusCode === 409 && err.code === 'ACCT_BUSINESS_VOUCHER_REQUIRED',
  )

  // 2) 陈旧 hash → 409 ACCT_BUSINESS_VOUCHER_REQUIRED
  const staleConn = {
    async query(sql) {
      if (sql.includes('FROM purchase_returns')) return [[row]]
      if (sql.includes('FROM fin_invoice_allocations')) return [[]]
      if (sql.includes('FROM fin_invoices')) return [[]]
      if (sql.includes('FROM acct_vouchers')) return [[{ id: 1, source_id: 11, period: '202612', status: 1, source_hash: 'stale' }]]
      throw new Error('Unexpected SQL: ' + sql)
    },
  }
  await assert.rejects(
    () => assertPurchaseReturnPeriodCurrent(staleConn, '202612', 1),
    err => err && err.statusCode === 409 && err.code === 'ACCT_BUSINESS_VOUCHER_REQUIRED',
  )

  // 3) 最新匹配凭证 → 放行
  const okConn = {
    async query(sql) {
      if (sql.includes('FROM purchase_returns')) return [[row]]
      if (sql.includes('FROM fin_invoice_allocations')) return [[]]
      if (sql.includes('FROM fin_invoices')) return [[]]
      if (sql.includes('FROM acct_vouchers')) return [[{ id: 1, source_id: 11, period: '202612', status: 1, source_hash: validHash }]]
      throw new Error('Unexpected SQL: ' + sql)
    },
  }
  await assertPurchaseReturnPeriodCurrent(okConn, '202612', 1)
})

test('P0-3: expectedStock 默认仅纳入已批准采购单(status=2)，采购预测传 includePendingApproval=true 才纳入待审批(5)', async () => {
  const seenSql = []
  const conn = {
    async query(sql) {
      seenSql.push(sql)
      return [[]]
    },
  }
  await lockExpectedPurchaseOrders(conn, [{ productId: 1, warehouseId: 1 }])
  await getExpectedStock(conn, [{ productId: 1, warehouseId: 1 }])
  assert.match(seenSql[0], /po\.status = 2/)
  assert.match(seenSql[1], /po\.status = 2/)

  await getExpectedStock(conn, [{ productId: 1, warehouseId: 1 }], { includePendingApproval: true })
  assert.match(seenSql[2], /po\.status IN \(2,5\)/)
})

test('P0-1: 撤回收货检测到依赖本批实收的采购退货单时返回 409 INBOUND_TASK_HAS_PURCHASE_RETURNS', async () => {
  const file = path.resolve(__dirname, '../backend/src/modules/inbound-tasks/inbound-tasks.void.js')
  const conn = {
    async query(sql) {
      if (sql.includes('SET TRANSACTION ISOLATION')) return [[]]
      if (sql.includes('JOIN payment_records pr')) return [[]]
      if (sql.includes('FROM inbound_task_items') && sql.includes('GROUP BY purchase_order_id')) {
        return [[{ purchase_order_id: 10, purchase_item_id: 100, product_id: 50, received_qty: 10 }]]
      }
      if (sql.includes('FROM purchase_returns pr')) {
        return [[{ return_id: 7, return_no: 'PR20261204001', purchase_order_id: 10, purchase_item_id: 100, product_id: 50, quantity: 6 }]]
      }
      if (sql.includes('other_received_qty')) {
        return [[{ purchase_order_id: 10, purchase_item_id: 100, product_id: 50, other_received_qty: 2 }]]
      }
      throw new Error('Unexpected SQL after return guard: ' + sql)
    },
    async beginTransaction() {},
    async rollback() {},
    async commit() {},
    release() {},
  }
  const mod = { exports: {} }
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod,
    require(id) {
      if (id.endsWith('/db')) return { pool: { getConnection: async () => conn } }
      if (id.endsWith('/AppError')) return AppError
      if (id.endsWith('/statusTransition')) return { lockStatusRow: async () => ({ id: 9, task_no: 'IT9', status: 4, audit_status: 1, warehouse_id: 1, closed_reason: null }), compareAndSetStatus: async () => {} }
      if (id.endsWith('/warehouseScope')) return { assertInScope: () => {} }
      if (id.endsWith('/documentStatusRules')) return { assertStatusAction: () => ({ from: [2, 3, 4], to: 1 }) }
      if (id.endsWith('/inbound-tasks.helpers')) return { appendInboundEvent: async () => {}, assertPurchaseOrdersOpen: async () => {} }
      if (id.endsWith('/inbound-tasks.short-receipt')) return { assertShortReceiptCanReopen: async () => {} }
      return new Proxy({}, { get: () => async () => {} })
    },
  }, { filename: file })

  await assert.rejects(
    () => mod.exports.voidReceipt(9, { userId: 1, realName: 'admin' }, null),
    err => err && err.statusCode === 409 && err.code === 'INBOUND_TASK_HAS_PURCHASE_RETURNS',
  )
})

test('P0-4: 采购单提交时拦截含 0 元单价明细（400 PURCHASE_ZERO_PRICE_NOT_ALLOWED）', async () => {
  const file = path.resolve(__dirname, '../backend/src/modules/purchase/purchase.service.js')
  const conn = {
    async query(sql) {
      if (sql.includes('SELECT product_name, unit_price FROM purchase_order_items')) {
        return [[{ product_name: '零价测试商品', unit_price: '0.0000' }]]
      }
      throw new Error('Unexpected SQL after zero-price guard: ' + sql)
    },
    async beginTransaction() {},
    async rollback() {},
    async commit() {},
    release() {},
  }
  const mod = { exports: {} }
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod,
    require(id) {
      if (id.endsWith('/db')) return { pool: { getConnection: async () => conn } }
      if (id.endsWith('/AppError')) return AppError
      if (id.endsWith('/statusTransition')) return { lockStatusRow: async () => ({ id: 3, status: 1, warehouse_id: 1, total_amount: 0, operator_id: 1 }), compareAndSetStatus: async () => {} }
      if (id.endsWith('/warehouseScope')) return { assertInScope: () => {}, scopeFilter: () => ({ sql: '', params: [] }) }
      if (id.endsWith('/documentStatusRules')) return { assertStatusAction: () => ({ from: [1], to: 2 }) }
      if (id.endsWith('/purchaseOrderStatus')) return { PURCHASE_STATUS_NAME: { 1: '草稿' } }
      return new Proxy({}, { get: () => async () => {} })
    },
  }, { filename: file })

  await assert.rejects(
    () => mod.exports.confirm(3, { userId: 1 }, null),
    err => err && err.statusCode === 400 && err.code === 'PURCHASE_ZERO_PRICE_NOT_ALLOWED',
  )
})

test('P0-7: inbound-tasks.controller 对 PDA 与无采购查看权限用户剥离单价（PDA 同时剥离运费金额）', async () => {
  const file = path.resolve(__dirname, '../backend/src/modules/inbound-tasks/inbound-tasks.controller.js')
  const taskPayload = {
    id: 1, taskNo: 'IT1', freightType: 2, freightAmount: 80,
    items: [{ id: 1, productId: 10, unitPrice: 12.5 }],
  }
  const mod = { exports: {} }
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod,
    require(id) {
      if (id === './inbound-tasks.service') return { findById: async () => JSON.parse(JSON.stringify(taskPayload)) }
      if (id === '../../utils/response') return { successResponse: (_res, data) => data }
      if (id === '../../utils/requestKey') return { extractRequestKey: () => null }
      if (id === '../../utils/operator') return { getOperatorFromRequest: () => ({}) }
      if (id === '../../middleware/auth') return { hasPermission: (req, code) => req.user?.roleId === 1 || (req.user?.permissions || []).includes(code) }
      if (id === '../../constants/permissions') return { PERMISSIONS }
      throw new Error('Unexpected require: ' + id)
    },
  }, { filename: file })

  // 1) PDA 请求（即使超管）：单价和运费金额均剥离
  const pdaData = await mod.exports.detail(
    { params: { id: '1' }, user: { roleId: 1 }, pda: { warehouseId: 1 }, get: () => 'pda' },
    {},
    e => { throw e },
  )
  assert.equal(pdaData.items[0].unitPrice, null)
  assert.equal(pdaData.freightAmount, null)

  // 2) 无 PURCHASE_ORDER_VIEW 权限的 ERP 仓管：单价剥离，运费保留
  const whData = await mod.exports.detail(
    { params: { id: '1' }, user: { roleId: 2, permissions: [PERMISSIONS.INBOUND_ORDER_VIEW] }, get: () => '' },
    {},
    e => { throw e },
  )
  assert.equal(whData.items[0].unitPrice, null)
  assert.equal(whData.freightAmount, 80)

  // 3) 有 PURCHASE_ORDER_VIEW 权限的采购员：完整保留
  const buyerData = await mod.exports.detail(
    { params: { id: '1' }, user: { roleId: 3, permissions: [PERMISSIONS.INBOUND_ORDER_VIEW, PERMISSIONS.PURCHASE_ORDER_VIEW] }, get: () => '' },
    {},
    e => { throw e },
  )
  assert.equal(buyerData.items[0].unitPrice, 12.5)
})

test('P1-4: assertReturnPaymentHeadroom 区分未上架结算不足(newTotal<0)与已超付需退款', async () => {
  const conn = {
    async query() {
      return [[{ total_amount: '300.00', paid_amount: '0.00', balance: '300.00' }]]
    },
  }
  await assert.rejects(
    () => assertReturnPaymentHeadroom(conn, { recordType: 1, orderId: 1, amount: 500, purchaseReturnId: 9 }),
    err => err && err.statusCode === 409 && err.code === 'PURCHASE_RETURN_EXCEEDS_SETTLED_PAYABLE',
  )
})

test('P1-2: buildCrossPeriodPurchaseSpecs 将跨月分批上架拆分为独立期间凭证，单月单保持不变', async () => {
  const conn = {
    async query() {
      return [[
        // PO 1：1 月第 1 批上架 50×10=500，2 月第 2 批上架 30×10=300
        { poId: 1, order_no: 'PO001', base_date: '2026-01-20', supplier_id: 2, supplier_name: '甲', cash_basis: null, task_id: 1, settled_at: '2026-01-20', item_id: 11, qty: '50.00', unit_price: '10.0000' },
        { poId: 1, order_no: 'PO001', base_date: '2026-01-20', supplier_id: 2, supplier_name: '甲', cash_basis: null, task_id: 2, settled_at: '2026-02-05', item_id: 11, qty: '30.00', unit_price: '10.0000' },
        // PO 2：单月入库，不拆分
        { poId: 2, order_no: 'PO002', base_date: '2026-02-10', supplier_id: 2, supplier_name: '甲', cash_basis: null, task_id: 3, settled_at: '2026-02-12', item_id: 12, qty: '10.00', unit_price: '20.0000' },
      ]]
    },
  }
  const res = await buildCrossPeriodPurchaseSpecs(conn, new Map())
  assert.equal(res.splitPoIds.has(1), true)
  assert.equal(res.splitPoIds.has(2), false)
  assert.equal(res.baseOverrides.get(1), 500)
  assert.equal(res.extraSpecs.length, 1)
  assert.equal(res.extraSpecs[0].sourceId, 1)
  assert.equal(res.extraSpecs[0].sourcePeriod, '202602')
  assert.equal(res.extraSpecs[0].voucherDate, '2026-02-05')
  assert.equal(res.extraSpecs[0].legs.find(l => l.code === '2202').amount, 300)
})

test('P1-2 结账完整性: 跨月分批采购双期间根凭证在 assertPeriodComplete 中正常通过，缺失次月期间凭证则拒绝结账', async () => {
  const voucherEngine = require('../backend/src/modules/accounting/voucher-engine')
  const { assertPeriodComplete } = require('../backend/src/modules/accounting/accounting.period-completeness')
  const { applyCrossPeriodPurchaseSpecs } = require('../backend/src/modules/accounting/voucher-purchase-periods')
  const m2Legs = [
    { code: '1405', direction: 1, amount: 300, summary: '采购分批入库' },
    { code: '2202', direction: 2, amount: 300, auxType: 1, auxId: 2, auxName: '甲', summary: '应付账款' },
  ]
  const m2Hash = voucherEngine.hashSpec('2026-02-05', m2Legs)
  const crossPeriod = {
    splitPoIds: new Set([1]),
    baseOverrides: new Map([[1, 500]]),
    extraSpecs: [{
      sourceType: 'purchase_settle', sourceId: 1, sourcePeriod: '202602', sourceNo: 'PO001',
      voucherDate: '2026-02-05', summary: '采购分批入库结算应付 PO001 (202602)', legs: m2Legs,
    }],
  }
  const makeConn = (includeMonth2Voucher) => ({
    async query(sql) {
      if (sql.includes('FROM finance_account_transactions')) return [[]]
      if (sql.includes('FROM payment_records')) {
        return [[{ id: 50, order_id: 1, created_at: '2026-01-20', debit_account_code: null, source_order_id: 1, is_freight: 0 }]]
      }
      if (sql.includes('FROM acct_voucher_entries')) {
        return [includeMonth2Voucher ? [
          { voucher_id: 102, account_id: 14, code: '1405', direction: 1, amount: '300.00', auxType: 0, auxId: null, auxName: null },
          { voucher_id: 102, account_id: 22, code: '2202', direction: 2, amount: '300.00', auxType: 1, auxId: 2, auxName: '甲' },
        ] : []]
      }
      if (sql.includes('FROM acct_vouchers')) {
        const rows = [
          { id: 101, company_id: 1, source_type: 'purchase_settle', source_id: 1, source_period: '', source_root_id: null, reversed_id: null, is_reversal: 0, status: 2, period: '202601', voucher_date: '2026-01-20', source_hash: 'h1', total_debit: '500.00', total_credit: '500.00' },
        ]
        if (includeMonth2Voucher) {
          rows.push({ id: 102, company_id: 1, source_type: 'purchase_settle', source_id: 1, source_period: '202602', source_root_id: null, reversed_id: null, is_reversal: 0, status: 1, period: '202602', voucher_date: '2026-02-05', source_hash: m2Hash, total_debit: '300.00', total_credit: '300.00' })
        }
        return [rows]
      }
      return [[]]
    },
  })
  const engineStub = {
    toDateStr: voucherEngine.toDateStr,
    round2: voucherEngine.round2,
    hashSpec: voucherEngine.hashSpec,
    loadTaxMaps: async () => ({ taxByPO: new Map(), taxBySO: new Map() }),
    loadAccountMap: async () => new Map([['1405', { id: 14 }], ['2202', { id: 22 }]]),
    buildFundVouchers: async () => [],
    buildUnbilledPayable: async () => [],
    buildPurchaseSettle: async () => [{
      sourceType: 'purchase_settle', sourceId: 1, sourceNo: 'PO001', voucherDate: '2026-01-20',
      legs: [{ code: '1405', direction: 1, amount: 800 }, { code: '2202', direction: 2, amount: 800, auxType: 1, auxId: 2, auxName: '甲' }],
    }],
    buildCrossPeriodPurchaseSpecs: async () => crossPeriod,
    applyCrossPeriodPurchaseSpecs,
  }

  // 1) 双期间根凭证均已生成：202602 结账通过，不误报「来源根凭证不唯一」
  await assertPeriodComplete(makeConn(true), '202602', 1, engineStub)

  // 2) 次月跨期凭证尚未生成：202602 结账被明确拦截
  await assert.rejects(
    () => assertPeriodComplete(makeConn(false), '202602', 1, engineStub),
    err => err && err.statusCode === 409 && err.code === 'ACCT_BUSINESS_VOUCHER_REQUIRED',
  )
})

test('供应商绩效接口: 无 PURCHASE_ORDER_VIEW 权限时服务端剥离采购与退货金额字段', async () => {
  const file = path.resolve(__dirname, '../backend/src/modules/suppliers/suppliers.controller.js')
  const sample = () => ({
    supplierId: 1, supplierName: '甲', orderCount: 2, totalOrderAmount: 1200,
    returnCount: 1, returnAmount: 100, onTimeRate: 100,
    recentOrders: [{ id: 1, orderNo: 'PO1', totalAmount: 800 }],
  })
  const mod = { exports: {} }
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod,
    require(id) {
      if (id === './suppliers.service') return { getPerformance: async () => sample() }
      if (id === '../../utils/response') return { successResponse: (_res, data) => data }
      if (id === '../../middleware/auth') return { hasPermission: (req, code) => req.user?.roleId === 1 || (req.user?.permissions || []).includes(code) }
      if (id === '../../constants/permissions') return { PERMISSIONS }
      throw new Error('Unexpected require: ' + id)
    },
  }, { filename: file })

  const restricted = await mod.exports.performance(
    { params: { id: '1' }, user: { roleId: 2, permissions: [PERMISSIONS.SUPPLIER_VIEW] } },
    {},
    e => { throw e },
  )
  assert.equal(restricted.totalOrderAmount, null)
  assert.equal(restricted.returnAmount, null)
  assert.equal(restricted.recentOrders[0].totalAmount, null)
  assert.equal(restricted.orderCount, 2)
  assert.equal(restricted.onTimeRate, 100)

  const allowed = await mod.exports.performance(
    { params: { id: '1' }, user: { roleId: 3, permissions: [PERMISSIONS.SUPPLIER_VIEW, PERMISSIONS.PURCHASE_ORDER_VIEW] } },
    {},
    e => { throw e },
  )
  assert.equal(allowed.totalOrderAmount, 1200)
  assert.equal(allowed.returnAmount, 100)
  assert.equal(allowed.recentOrders[0].totalAmount, 800)
})
