'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const ROOT = path.resolve(__dirname, '..')
const AppError = require('../backend/src/utils/AppError')
const {
  buildSaleReturn,
  assertSaleReturnPeriodCurrent,
  hashSpec,
  toDateStr,
  round2,
} = require('../backend/src/modules/accounting/voucher-engine')
const { addressParts } = require('../backend/src/modules/logistics/logistics.direct')
const { getCustomerCreditUsed } = require('../backend/src/utils/creditExposure')

function loadCjsModule(relPath, mocks = {}) {
  const filename = path.join(ROOT, relPath)
  const localRequire = createRequire(filename)
  const mod = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: mod,
    exports: mod.exports,
    console,
    Date,
    Buffer,
    process,
    require(id) {
      if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id]
      return localRequire(id)
    },
  }, { filename })
  return mod.exports
}

test('销售闭环-1: buildSaleReturn 使用 COALESCE(sr.executed_at, sr.updated_at) 并过滤无原单退货', async () => {
  const executedSqls = []
  const conn = {
    async query(sql) {
      executedSqls.push(sql)
      if (sql.includes('FROM sale_commercial_refund_receipts')) return [[]]
      if (sql.includes('FROM sale_ordinary_return_receipts') || sql.includes('sale_ordinary_return_bases')) return [[]]
      if (sql.includes('COALESCE(sr.executed_at, sr.updated_at) AS vdate')) {
        return [[
          { id: 11, sale_order_id: 101, return_no: 'SR20261205001', customer_id: 5, customer_name: '甲客户', vdate: '2026-12-05 10:00:00', arAmount: 300, cogsBack: 180 },
          { id: 12, sale_order_id: null, return_no: 'SR20261205002', customer_id: 5, customer_name: '甲客户', vdate: '2026-12-05 11:00:00', arAmount: 100, cogsBack: 60 },
        ]]
      }
      if (sql.includes('SELECT COUNT(*) AS missing FROM sale_return_items')) return [[{ missing: 0 }]]
      return [[]]
    },
  }
  const specs = await buildSaleReturn(conn)
  assert.equal(specs.length, 1, '无原销售单的退货不生成自动冲减凭证')
  assert.equal(specs[0].sourceId, 11)
  assert.equal(toDateStr(specs[0].voucherDate), '2026-12-05')
  assert.ok(
    executedSqls.some(s => s.includes('COALESCE(sr.executed_at, sr.updated_at) AS vdate')),
    'buildSaleReturn 必须使用 COALESCE(sr.executed_at, sr.updated_at) 锁定凭证期间',
  )
})

test('销售闭环-2: assertSaleReturnPeriodCurrent 拒绝未生成或陈旧的当期销售退货凭证，放行已生成最新凭证', async () => {
  const baseRow = {
    id: 21, sale_order_id: 201, return_no: 'SR20261205021',
    customer_id: 7, customer_name: '乙客户', vdate: '2026-12-05 12:00:00',
    arAmount: 500, cogsBack: 300,
  }
  const makeConn = (bookedRows) => ({
    async query(sql) {
      if (sql.includes('FROM sale_commercial_refund_receipts')) return [[]]
      if (sql.includes('FROM sale_ordinary_return_receipts') || sql.includes('sale_ordinary_return_bases')) return [[]]
      if (sql.includes('COALESCE(sr.executed_at, sr.updated_at) AS vdate')) return [[baseRow]]
      if (sql.includes('SELECT COUNT(*) AS missing FROM sale_return_items')) return [[{ missing: 0 }]]
      if (sql.includes('FROM acct_vouchers')) return [bookedRows]
      return [[]]
    },
  })

  await assert.rejects(
    () => assertSaleReturnPeriodCurrent(makeConn([]), '202612', 1),
    err => err.statusCode === 409 && err.code === 'ACCT_BUSINESS_VOUCHER_REQUIRED',
  )

  await assert.rejects(
    () => assertSaleReturnPeriodCurrent(makeConn([{ id: 9, source_id: 21, period: '202612', status: 1, source_hash: 'stale-hash' }]), '202612', 1),
    err => err.statusCode === 409 && err.code === 'ACCT_BUSINESS_VOUCHER_REQUIRED',
  )

  const [spec] = await buildSaleReturn(makeConn([]))
  const validHash = hashSpec(
    toDateStr(spec.voucherDate),
    spec.legs.map(l => ({ ...l, amount: round2(l.amount) })).filter(l => l.amount > 0),
  )
  await assertSaleReturnPeriodCurrent(
    makeConn([{ id: 9, source_id: 21, period: '202612', status: 1, source_hash: validHash }]),
    '202612',
    1,
  )
})

test('销售闭环-3: assertInvoiceQuota 拒绝已取消订单和已全额退货归零账款单开票，保留未出库预开票身份', async () => {
  const { assertInvoiceQuota } = loadCjsModule('backend/src/modules/accounting/accounting.invoice.service.js', {
    '../../config/db': { pool: {} },
    '../../utils/logger': { info() {}, warn() {}, error() {} },
    './accounting.period-lock': { lockAccountingCompany: async () => {} },
  })

  const cancelledConn = {
    async query(sql) {
      if (sql.includes('FROM sale_orders')) return [[{ id: 10, order_no: 'SL-CAN', status: 5, party_name: '丙客户' }]]
      return [[]]
    },
  }
  await assert.rejects(
    () => assertInvoiceQuota({ invoiceType: 2, sourceNo: 'SL-CAN', partyName: '丙客户', amountWithTax: 100 }, null, cancelledConn),
    err => err.statusCode === 400 && err.code === 'INVOICE_ORDER_CANCELLED',
  )

  const zeroedConn = {
    async query(sql) {
      if (sql.includes('FROM sale_orders')) return [[{ id: 11, order_no: 'SL-RET', status: 4, party_name: '丙客户' }]]
      if (sql.includes('FROM payment_records')) return [[{ total_amount: 0 }]]
      if (sql.includes('FROM fin_invoices')) return [[{ issuedSum: 0 }]]
      return [[]]
    },
  }
  await assert.rejects(
    () => assertInvoiceQuota({ invoiceType: 2, sourceNo: 'SL-RET', partyName: '丙客户', amountWithTax: 100 }, null, zeroedConn),
    err => err.statusCode === 400 && err.code === 'INVOICE_OVER_QUOTA',
  )

  const unshippedConn = {
    async query(sql) {
      if (sql.includes('FROM sale_orders')) return [[{ id: 12, order_no: 'SL-NEW', status: 2, party_name: '丙客户' }]]
      if (sql.includes('FROM payment_records')) return [[]]
      return [[]]
    },
  }
  const advance = await assertInvoiceQuota({ invoiceType: 2, sourceNo: 'SL-NEW', partyName: '丙客户', amountWithTax: 100 }, null, unshippedConn)
  assert.equal(advance.sourceId, 12)
  assert.equal(advance.quotaChecked, false)
})

test('销售闭环-4: getCustomerCreditUsed 通过 LEFT JOIN + COALESCE(so.customer_id, pr.party_id) 纳入无单手工应收', async () => {
  const sqls = []
  const conn = {
    async query(sql) {
      sqls.push(sql)
      return [[{ used: 250, used_open: 250 }]]
    },
  }
  const used = await getCustomerCreditUsed(conn, 88)
  assert.equal(used, 500)
  assert.ok(sqls[0].includes('LEFT JOIN sale_orders'), '未清应收查询必须使用 LEFT JOIN 以纳入 order_id IS NULL 手工应收')
  assert.ok(sqls[0].includes('COALESCE(so.customer_id, pr.party_id)'), '未清应收查询必须回退 pr.party_id')
})

test('销售闭环-5: 客户绩效接口在无 SALE_ORDER_VIEW 权限时剥离全部金额字段', async () => {
  const ctrl = loadCjsModule('backend/src/modules/customers/customers.controller.js', {
    './customers.service': {
      async getPerformance() {
        return {
          customerId: 1,
          customerName: '测试客户',
          creditLimit: 50000,
          orderCount: 3,
          completedCount: 2,
          partialCloseCount: 1,
          totalOrderAmount: 12345.67,
          returnCount: 1,
          returnRate: 33.3,
          returnAmount: 1000,
          unpaidReceivableAmount: 4500,
          overdueReceivableCount: 0,
          collectionRate: 63.5,
          recentOrders: [{ id: 10, orderNo: 'SL001', orderDate: '2026-12-01', status: 4, closedReason: null, netAmount: 5000 }],
        }
      },
    },
    '../../middleware/auth': { hasPermission: () => false },
    '../../utils/response': { successResponse: (_res, data) => data },
  })
  const result = await ctrl.performance({ params: { id: '1' }, user: { warehouseIds: null, roleId: 3, permissions: [] } }, {}, err => { throw err })
  assert.equal(result.orderCount, 3)
  assert.equal(result.totalOrderAmount, null)
  assert.equal(result.returnAmount, null)
  assert.equal(result.unpaidReceivableAmount, null)
  assert.equal(result.recentOrders[0].netAmount, null)
})

test('销售闭环-6: addressParts 支持无省字地址与东莞/中山等不设区地级市', () => {
  assert.deepEqual(addressParts('广东深圳市南山区科技园88号'), {
    province: '广东', city: '深圳市', county: '南山区', address: '科技园88号',
  })
  assert.deepEqual(addressParts('广东省东莞市长安镇振安东路18号'), {
    province: '广东省', city: '东莞市', county: '', address: '长安镇振安东路18号',
  })
  assert.deepEqual(addressParts('北京市朝阳区建国路1号'), {
    province: '北京', city: '北京市', county: '朝阳区', address: '建国路1号',
  })
})

test('销售闭环-7: 退款单强制必选资金账户且校验在途退款额度；PDA出库超额隐藏授信金额；波次取消仅解散波次', () => {
  const refundRoutesSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/refunds/refund-orders.routes.js'), 'utf8')
  assert.match(refundRoutesSrc, /accountId:\s*z\.number\(\)\.int\(\)\.positive\([^)]+\),/)
  assert.doesNotMatch(refundRoutesSrc, /accountId:.*\.optional\(\)/)

  const refundSvcSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/refunds/refund-orders.service.js'), 'utf8')
  assert.match(refundSvcSrc, /REFUND_ACCOUNT_REQUIRED/)
  assert.match(refundSvcSrc, /status IN \(1, 2\) AND deleted_at IS NULL/)

  const shipSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.ship.js'), 'utf8')
  assert.match(shipSrc, /hideCreditAmounts/)

  const waveSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/picking-waves/picking-waves.service.js'), 'utf8')
  const cancelBody = waveSrc.slice(waveSrc.indexOf('async function cancel('))
  assert.doesNotMatch(cancelBody, /cancelWarehouseTask\(/, '波次取消只解散波次，不得对 sale_out 任务直接调 cancelWarehouseTask')

  const directCreateSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/logistics/logistics.direct-create.js'), 'utf8')
  assert.match(directCreateSrc, /Number\(old\.status\)\s*===\s*5/)

  const logisticsSvcSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/logistics/logistics.service.js'), 'utf8')
  assert.match(logisticsSvcSrc, /confirmExternalCancel/)

  const periodSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/accounting/accounting.period.service.js'), 'utf8')
  assert.match(periodSrc, /assertSaleReturnPeriodCurrent\(conn, p, companyId\)/)

  const mig317 = fs.readFileSync(path.join(ROOT, 'backend/src/database/317_sale_loop_closure.sql'), 'utf8')
  assert.match(mig317, /sale_returns/)
  assert.match(mig317, /executed_at/)
  assert.match(mig317, /trg_party_ledger_record_insert/)
  assert.match(mig317, /ELSE NEW\.party_id/)
})
