'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {
  buildDirectWaybillSummary,
  assertTaskDirectWaybillClosure,
} = require('../backend/src/modules/logistics/logistics.direct-closure')

const ROOT = path.resolve(__dirname, '..')

function mockConn({ taskCarrier, waybills = [] }) {
  const queries = []
  return {
    queries,
    async query(sql) {
      queries.push(sql)
      if (sql.includes('FROM warehouse_tasks wt')) return [[taskCarrier].filter(Boolean)]
      if (sql.includes('FROM logistics_waybills')) return [waybills]
      throw new Error(`Unexpected SQL: ${sql}`)
    },
  }
}

test('非直连或未启用直连电子面单的承运商：无需闭合直接放行', async () => {
  const nonDirect = mockConn({
    taskCarrier: { id: 10, task_type: 'sale_out', sale_order_id: 1, carrier_id: 2, carrier_name: '普通物流', platform_code: null, waybill_enabled: 0 },
  })
  const s1 = await assertTaskDirectWaybillClosure(nonDirect, 10)
  assert.equal(s1.isDirectCarrier, false)
  assert.equal(s1.requiresClosure, false)
  assert.equal(s1.ready, true)

  const pausedDirect = mockConn({
    taskCarrier: { id: 11, task_type: 'sale_out', sale_order_id: 2, carrier_id: 3, carrier_name: '顺丰(暂停)', platform_code: 'sf', waybill_enabled: 0 },
    waybills: [{ id: 1, waybill_no: 'WB1', status: 1, tracking_no: null, tracking_numbers: null, error_message: null }],
  })
  const s2 = await assertTaskDirectWaybillClosure(pausedDirect, 11)
  assert.equal(s2.isDirectCarrier, true)
  assert.equal(s2.requiresClosure, false)
  assert.equal(s2.ready, true)
})

test('启用直连电子面单：缺单、取号中、取号失败均 409 拦截出库', async () => {
  const carrier = { id: 20, task_type: 'sale_out', sale_order_id: 5, carrier_id: 4, carrier_name: '德邦直连', platform_code: 'deppon', waybill_enabled: 1 }

  await assert.rejects(
    assertTaskDirectWaybillClosure(mockConn({ taskCarrier: carrier, waybills: [] }), 20),
    (e) => e.statusCode === 409 && e.code === 'DIRECT_WAYBILL_MISSING',
  )

  const pendingConn = mockConn({
    taskCarrier: carrier,
    waybills: [
      { id: 1, waybill_no: 'WB1', status: 3, tracking_no: 'DP001', tracking_numbers: '["DP001"]', error_message: null },
      { id: 2, waybill_no: 'WB2', status: 2, tracking_no: null, tracking_numbers: null, error_message: null },
    ],
  })
  await assert.rejects(
    assertTaskDirectWaybillClosure(pendingConn, 20),
    (e) => e.statusCode === 409 && e.code === 'DIRECT_WAYBILL_PENDING' && e.message.includes('1/2'),
  )
  assert.ok(pendingConn.queries.some((sql) => sql.includes('FROM logistics_waybills') && sql.includes('FOR SHARE')))

  const failedConn = mockConn({
    taskCarrier: carrier,
    waybills: [
      { id: 1, waybill_no: 'WB1', status: 4, tracking_no: null, tracking_numbers: null, error_message: '收件地址不完整' },
    ],
  })
  await assert.rejects(
    assertTaskDirectWaybillClosure(failedConn, 20),
    (e) => e.statusCode === 409 && e.code === 'DIRECT_WAYBILL_FAILED' && e.message.includes('收件地址不完整'),
  )
})

test('启用直连电子面单：全部有效批次已取号并有单号时放行，并汇总全部母子单号', async () => {
  const carrier = { id: 30, task_type: 'sale_out', sale_order_id: 6, carrier_id: 4, carrier_name: '顺丰直连', platform_code: 'sf', waybill_enabled: 1 }
  const conn = mockConn({
    taskCarrier: carrier,
    waybills: [
      { id: 1, waybill_no: 'WB1', status: 3, tracking_no: 'SF100', tracking_numbers: '["SF100","SF101"]', error_message: null },
      { id: 2, waybill_no: 'WB2', status: 3, tracking_no: 'SF200', tracking_numbers: '["SF200"]', error_message: null },
    ],
  })
  const summary = await assertTaskDirectWaybillClosure(conn, 30)
  assert.equal(summary.requiresClosure, true)
  assert.equal(summary.ready, true)
  assert.equal(summary.status, 'ready')
  assert.deepEqual(summary.trackingNos, ['SF100', 'SF101', 'SF200'])
})

test('汇总函数忽略已作废(status=5)运单，退货任务不触发直连运单闭合', async () => {
  const carrier = { id: 31, task_type: 'sale_out', sale_order_id: 7, carrier_id: 4, carrier_name: '顺丰直连', platform_code: 'sf', waybill_enabled: 1 }
  const summary = buildDirectWaybillSummary(carrier, [
    { id: 1, waybill_no: 'WB1', status: 5, tracking_no: null, tracking_numbers: null, error_message: '作废' },
    { id: 2, waybill_no: 'WB2', status: 3, tracking_no: 'SF999', tracking_numbers: '["SF999"]', error_message: null },
  ])
  assert.equal(summary.totalCount, 1)
  assert.equal(summary.ready, true)

  const retConn = mockConn({
    taskCarrier: { id: 32, task_type: 'purchase_return', sale_order_id: null, carrier_id: null, carrier_name: null, platform_code: null, waybill_enabled: 0 },
  })
  const retSummary = await assertTaskDirectWaybillClosure(retConn, 32)
  assert.equal(retSummary.ready, true)
  assert.equal(retSummary.requiresClosure, false)
})

test('契约守卫：授信拦截仅在发送库房前（sale.service.ship）执行，PDA 出库确认不再拦截授信且必须校验直连运单闭合', () => {
  const saleSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.service.js'), 'utf8')
  const shipStart = saleSrc.indexOf('async function ship(')
  const shipEnd = saleSrc.indexOf('async function releaseStock(', shipStart)
  assert.ok(shipStart > 0 && shipEnd > shipStart, '无法定位 sale.service.js 的 ship 函数体')
  const shipBody = saleSrc.slice(shipStart, shipEnd)
  const authIdx = shipBody.indexOf('FROM sale_order_items FORCE INDEX (idx_order_id) WHERE order_id=? FOR SHARE')
  const creditIdx = shipBody.indexOf('assertCreditWithinLimit(')
  const physicalIdx = shipBody.indexOf('assertOutboundPhysicalAvailable(')
  const createTaskIdx = shipBody.indexOf('createForSaleOrder(')
  assert.ok(authIdx > 0, 'sale.ship 必须使用 idx_order_id FOR SHARE 当前读校验物料仓范围，避免客户锁前建立旧 RR 快照')
  assert.ok(creditIdx > authIdx, 'sale.ship 必须在范围当前读之后校验授信')
  assert.ok(physicalIdx > creditIdx && createTaskIdx > creditIdx, 'sale.ship 必须在现货校验和建仓库任务之前拦截超额授信')

  const wtShipSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.ship.js'), 'utf8')
  const txStart = wtShipSrc.indexOf('async function shipWithinTransaction(')
  const txEnd = wtShipSrc.indexOf('\nasync function ', txStart + 1)
  const wtShipBody = wtShipSrc.slice(txStart, txEnd > txStart ? txEnd : wtShipSrc.length)
  assert.ok(!wtShipBody.includes('assertCreditWithinLimit('), 'PDA 出库确认（shipWithinTransaction）不得再调用授信拦截')
  assert.ok(!wtShipBody.includes('FROM sale_customers'), 'PDA 出库确认不得再锁 sale_customers')
  assert.ok(wtShipBody.includes('assertTaskDirectWaybillClosure('), 'PDA 出库确认必须校验直连快递电子面单闭合')
})
