'use strict'
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-secret-key-for-procurement-guards-32chars'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const { getExpectedStock, lockExpectedPurchaseOrders } = require('../backend/src/utils/expectedStock')
const { assertReturnPaymentHeadroom } = require('../backend/src/modules/returns/returns.helpers')
const { PERMISSIONS } = require('../backend/src/constants/permissions')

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
      if (id.endsWith('/statusTransition')) return { lockStatusRow: async () => ({ id: 9, task_no: 'IT9', status: 4, audit_status: 1, warehouse_id: 1, closed_reason: null, void_requested_at: '2026-12-10 10:00:00' }), compareAndSetStatus: async () => {} }
      if (id.endsWith('/warehouseScope')) return { assertInScope: () => {} }
      if (id.endsWith('/documentStatusRules')) return { assertStatusAction: () => ({ from: [2, 3, 4], to: 1 }) }
      if (id.endsWith('/inbound-tasks.helpers')) return { appendInboundEvent: async () => {}, assertPurchaseOrdersOpen: async () => {} }
      if (id.endsWith('/inbound-tasks.short-receipt')) return { assertShortReceiptCanReopen: async () => {} }
      return new Proxy({}, { get: () => async () => {} })
    },
  }, { filename: file })

  await assert.rejects(
    () => mod.exports.voidReceipt(9, { userId: 1, realName: 'admin' }, [1], { pdaWarehouseId: 1 }),
    err => err && err.statusCode === 409 && err.code === 'INBOUND_TASK_HAS_PURCHASE_RETURNS',
  )
})

test('P0-4: 采购单提交时拦截含 0 元单价明细（400 PURCHASE_ZERO_PRICE_NOT_ALLOWED）', async () => {
  const file = path.resolve(__dirname, '../backend/src/modules/purchase/purchase.service.js')
  const conn = {
    async query(sql) {
      if (sql.includes('FROM purchase_order_items i')) {
        assert.match(sql, /SELECT i\.product_name, i\.unit_price, i\.unit, p\.unit AS current_unit/)
        assert.match(sql, /LEFT JOIN product_items p ON p\.id=i\.product_id[\s\S]*WHERE i\.order_id = \?[\s\S]*FOR SHARE$/)
        return [[{ product_name: '零价测试商品', unit_price: '0.0000', unit: '件', current_unit: '件' }]]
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
      if (id === './purchase.unit-guard') return require('../backend/src/modules/purchase/purchase.unit-guard')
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
