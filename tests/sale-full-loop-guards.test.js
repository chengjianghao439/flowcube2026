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

test('销售闭环-5: 客户绩效接口真实DTO字段齐全且无权时剥离金额与比率', async () => {
  const warehouseScope = loadCjsModule('backend/src/utils/warehouseScope.js', { '../config/db': {} })
  const saleDocumentScope = loadCjsModule('backend/src/utils/saleDocumentScope.js', { './warehouseScope': warehouseScope })
  const custSvc = loadCjsModule('backend/src/modules/customers/customers.service.js', {
    '../../config/db': {
      pool: {
        async query(sql) {
          if (sql.includes('FROM sale_customers WHERE id=?')) {
            return [[{ id: 1, code: 'C001', name: '测试客户', credit_limit: 50000, settlement_type: 1 }]]
          }
          if (sql.includes('FROM sale_orders so')) {
            return [[
              { id: 10, order_no: 'SL001', order_date: '2026-12-01', status: 4, closed_reason: 'partial_ship_closed', net_amount: 5000 },
              { id: 11, order_no: 'SL002', order_date: '2026-12-02', status: 4, closed_reason: null, net_amount: 5000 },
            ]]
          }
          if (sql.includes('FROM sale_returns sr')) {
            return [[{ return_count: 1, return_amount: 1000 }]]
          }
          if (sql.includes('FROM payment_records pr')) {
            return [[{ unpaid_amount: 3000, overdue_count: 1, total_ar_amount: 10000, paid_ar_amount: 7000 }]]
          }
          throw new Error(`Unexpected SQL: ${sql}`)
        },
      },
    },
    '../../utils/warehouseScope': warehouseScope,
    '../../utils/saleDocumentScope': saleDocumentScope,
  })
  const perf = await custSvc.getPerformance(1, null)
  assert.equal(perf.orderCount, 2)
  assert.equal(perf.completedCount, 2)
  assert.equal(perf.partialCloseCount, 1)
  assert.equal(perf.overdueReceivableCount, 1)
  assert.equal(perf.collectionRate, 70)
  assert.equal(perf.returnRate, 10)
  assert.equal(perf.recentOrders[0].closedReason, 'partial_ship_closed')

  const ctrl = loadCjsModule('backend/src/modules/customers/customers.controller.js', {
    './customers.service': { async getPerformance() { return structuredClone(perf) } },
    '../../middleware/auth': { hasPermission: () => false },
    '../../utils/response': { successResponse: (_res, data) => data },
  })
  const result = await ctrl.performance({ params: { id: '1' }, user: { warehouseIds: null, roleId: 3, permissions: [] } }, {}, err => { throw err })
  assert.equal(result.orderCount, 2)
  assert.equal(result.totalOrderAmount, null)
  assert.equal(result.returnAmount, null)
  assert.equal(result.returnRate, null)
  assert.equal(result.unpaidReceivableAmount, null)
  assert.equal(result.collectionRate, null)
  assert.equal(result.recentOrders[0].netAmount, null)
})

test('销售闭环-6: addressParts 正确解析无省字、不设区地级市、特别行政区且不误切路名', () => {
  assert.deepEqual(addressParts('广东深圳市南山区科技园88号'), {
    province: '广东', city: '深圳市', county: '南山区', address: '科技园88号',
  })
  assert.deepEqual(addressParts('广东省东莞市长安镇XX工业区1号'), {
    province: '广东省', city: '东莞市', county: '', address: '长安镇XX工业区1号',
  })
  assert.deepEqual(addressParts('广东省中山市小榄镇万科小区3栋'), {
    province: '广东省', city: '中山市', county: '', address: '小榄镇万科小区3栋',
  })
  assert.deepEqual(addressParts('广东省深圳市科技园南区8栋'), {
    province: '广东省', city: '深圳市', county: '', address: '科技园南区8栋',
  })
  assert.deepEqual(addressParts('北京市北京市朝阳区建国路1号'), {
    province: '北京', city: '北京市', county: '朝阳区', address: '建国路1号',
  })
  assert.deepEqual(addressParts('香港特别行政区九龙旺角弥敦道1号'), {
    province: '香港特别行政区', city: '香港特别行政区', county: '', address: '九龙旺角弥敦道1号',
  })
  // 常见路名/同省名地级市不得误拆
  assert.deepEqual(addressParts('四川北路100号超市2楼'), {
    province: '', city: '', county: '', address: '四川北路100号超市2楼',
  })
  assert.deepEqual(addressParts('西藏中路268号来福士超市B1层'), {
    province: '', city: '', county: '', address: '西藏中路268号来福士超市B1层',
  })
  assert.deepEqual(addressParts('吉林市船营区农贸市场A区1号'), {
    province: '', city: '', county: '', address: '吉林市船营区农贸市场A区1号',
  })
})

test('销售闭环-7: 退款单必选账户与锁序、改价权限边界、装箱单JSON对象解析、PDA出库隐藏金额与波次取消', async () => {
  const refundRoutesSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/refunds/refund-orders.routes.js'), 'utf8')
  assert.match(refundRoutesSrc, /accountId:\s*z\.number\(\)\.int\(\)\.positive\([^)]+\),/)
  assert.doesNotMatch(refundRoutesSrc, /accountId:.*\.optional\(\)/)

  const refundSvcSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/refunds/refund-orders.service.js'), 'utf8')
  assert.match(refundSvcSrc, /REFUND_ACCOUNT_REQUIRED/)
  assert.match(refundSvcSrc, /status IN \(1, 2\) AND deleted_at IS NULL/)
  const createBody = refundSvcSrc.slice(refundSvcSrc.indexOf('async function create('), refundSvcSrc.indexOf('async function submit('))
  assert.ok(
    createBody.indexOf('FROM refund_orders') < createBody.indexOf('FROM payment_records'),
    'refund-orders.create 必须先锁 refund_orders 再锁 payment_records，与 execute 保持单向锁序',
  )

  const priceChangeCtrlSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/price-change/price-change.controller.js'), 'utf8')
  assert.doesNotMatch(priceChangeCtrlSrc, /APPROVAL_TASK_VIEW/, '改价详情不得用全员默认 APPROVAL_TASK_VIEW 充当审批权')

  const shipSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.ship.js'), 'utf8')
  assert.match(shipSrc, /hideCreditAmounts/)

  const waveSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/picking-waves/picking-waves.service.js'), 'utf8')
  const cancelBody = waveSrc.slice(waveSrc.indexOf('async function cancel('))
  assert.doesNotMatch(cancelBody, /cancelWarehouseTask\(/, '波次取消只解散波次，不得对 sale_out 任务直接调 cancelWarehouseTask')

  const directCreateSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/logistics/logistics.direct-create.js'), 'utf8')
  assert.match(directCreateSrc, /Number\(old\.status\)\s*===\s*5/)

  const logisticsSvcSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/logistics/logistics.service.js'), 'utf8')
  assert.match(logisticsSvcSrc, /confirmExternalCancel/)
  assert.match(logisticsSvcSrc, /WAYBILL_ALREADY_SIGNED/)

  const periodSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/accounting/accounting.period.service.js'), 'utf8')
  assert.match(periodSrc, /assertSaleReturnPeriodCurrent\(conn, p, companyId\)/)

  const mig317 = fs.readFileSync(path.join(ROOT, 'backend/src/database/317_sale_loop_closure.sql'), 'utf8')
  assert.match(mig317, /sale_returns/)
  assert.match(mig317, /executed_at/)
  assert.match(mig317, /trg_party_ledger_record_insert/)
  assert.match(mig317, /ELSE NEW\.party_id/)

  // 装箱单：直连运单 shipment_json 为 mysql2 已解析的 JS Object 时不得抛 500，且单箱运单不得污染同任务无单箱
  const warehouseScope = loadCjsModule('backend/src/utils/warehouseScope.js', { '../config/db': {} })
  const packingList = loadCjsModule('backend/src/modules/sale/sale.packing-list.js', {
    '../../utils/warehouseScope': warehouseScope,
    '../../config/db': {
      pool: {
        async query(sql) {
          if (sql.includes('FROM sale_orders so')) {
            return [[{ id: 100, order_no: 'SL100', status: 3, customer_name: '客户A', warehouse_id: 1, warehouse_name: '主仓', carrier_name: '顺丰' }]]
          }
          if (sql.includes('FROM warehouse_tasks')) {
            return [[{ id: 200, task_no: 'WT200', warehouse_id: 1, warehouse_name: '主仓', status: 6, shipped_at: null }]]
          }
          if (sql.includes('FROM sale_order_items')) {
            return [[{ product_id: 1, product_code: 'P1', product_name: '商品1', unit: '件', quantity: 10, shipped_qty: 0, warehouse_id: 1 }]]
          }
          if (sql.includes('FROM packages')) {
            return [[
              { id: 301, warehouse_task_id: 200, barcode: 'L000301', status: 2 },
              { id: 302, warehouse_task_id: 200, barcode: 'L000302', status: 2 },
            ]]
          }
          if (sql.includes('FROM package_items')) {
            return [[
              { package_id: 301, product_id: 1, product_code: 'P1', product_name: '商品1', unit: '件', qty: 6 },
              { package_id: 302, product_id: 1, product_code: 'P1', product_name: '商品1', unit: '件', qty: 4 },
            ]]
          }
          if (sql.includes('FROM logistics_waybills')) {
            return [[{
              id: 401,
              warehouse_task_id: 200,
              package_id: null,
              carrier_name: '顺丰',
              tracking_no: 'SF001',
              tracking_numbers: ['SF001'],
              shipment_json: { packages: [{ id: 301, barcode: 'L000301' }] }, // mysql2 返回的对象，非字符串
              status: 3,
            }]]
          }
          if (sql.includes('FROM sys_settings')) return [[]]
          throw new Error(`Unexpected SQL: ${sql}`)
        },
      },
    },
  })
  const pl = await packingList.getPackingList(100)
  assert.equal(pl.packages.length, 2)
  assert.deepEqual(Array.from(pl.packages[0].trackingNos), ['SF001'])
  assert.deepEqual(Array.from(pl.packages[1].trackingNos), [], '箱302未关联运单，不得被箱301的直连运单污染')
  assert.equal(pl.unshippedItems.length, 0, 'status=6 已封箱装满 10 件时，未发货明细不应再列出这 10 件')
})
