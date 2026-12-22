'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {
  adjustSaleSchema,
  updateDeliveryInfoSchema,
} = require('../backend/src/modules/sale/sale.contracts')

const ROOT = path.resolve(__dirname, '..')

test('3A 契约：updateDeliveryInfoSchema 校验收货与物流字段，路由与服务受权限与运单提交保护', () => {
  const ok = updateDeliveryInfoSchema.safeParse({
    carrierId: 5,
    freightType: 1,
    receiverName: '张三',
    receiverPhone: '13800138000',
    receiverAddress: '广东省深圳市南山区科技园',
    changeReason: '客户临时改收货地址',
  })
  assert.equal(ok.success, true)

  const badFreight = updateDeliveryInfoSchema.safeParse({ freightType: 9 })
  assert.equal(badFreight.success, false)

  const routesSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.routes.js'), 'utf8')
  assert.ok(routesSrc.includes("router.put('/:id/delivery-info'") && routesSrc.includes('PERMISSIONS.SALE_ORDER_UPDATE'))

  const svcSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.delivery-info.js'), 'utf8')
  assert.ok(svcSrc.includes('DELIVERY_INFO_WAYBILL_SUBMITTED'), '已提交快递平台的运单必须 409 拦截修改')
  assert.ok(svcSrc.includes('DELIVERY_INFO_PRINT_LOCKED'), '已打印箱贴或运单必须 409 拦截修改发货与物流信息')
  assert.ok(svcSrc.includes('getDeliveryInfoPrintLock'), '收货物流模块必须导出共用打印锁定检测')
  assert.ok(svcSrc.includes("j.ref_type = 'package'") && svcSrc.includes("j.ref_type = 'waybill'"), '打印锁定须同时覆盖箱贴与运单打印记录')
  assert.ok(svcSrc.includes('FROM logistics_waybills') && svcSrc.includes('FOR UPDATE'), '修改收货物流必须锁定关联运单防竞态')

  const adjustSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.adjust-command.js'), 'utf8')
  assert.ok(adjustSrc.includes('SALE_ADJUSTMENT_HEADER_READ_ONLY'), '改单仍须锁定禁止修改的表头字段')
  assert.ok(adjustSrc.includes('headerUpdate') && adjustSrc.includes('SET total_amount=?, ship_date=?, carrier_id=?'), '未发送库房的占库期改单须支持同步更新发货与物流字段')
})

test('3B 契约：adjustSaleSchema 支持可选 targetTaskId 且单任务改单保护已出库量并批量更新', () => {
  const ordinaryWithTask = adjustSaleSchema.safeParse({
    customerId: 1,
    customerName: '测试客户',
    warehouseId: 2,
    warehouseName: '二号仓',
    targetTaskId: 99,
    items: [{ productId: 10, productCode: 'P10', productName: '商品', unit: '个', quantity: 3, unitPrice: 12 }],
  })
  assert.equal(ordinaryWithTask.success, true)
  assert.equal(ordinaryWithTask.data.targetTaskId, 99)

  const adjustSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.adjust-command.js'), 'utf8')
  assert.ok(adjustSrc.includes('async function adjustSingleTaskWithinTransaction('))
  assert.ok(adjustSrc.includes('SALE_ADJUSTMENT_BELOW_SHIPPED'), '单任务改单必须保护已出库数量不被削减')
  assert.ok(adjustSrc.includes('SALE_ADJUSTMENT_TASK_MISMATCH'), '单任务改单必须核验任务归属当前销售单')
  assert.ok(adjustSrc.includes('SET quantity = CASE id'), '单任务改单写回销售明细必须使用批量 CASE UPDATE')
})

test('3C 契约：迁移 321/324 幂等且报缺纯记录不挂起订单，专用审查页支持一键转为盘点任务草稿', () => {
  const sql321 = fs.readFileSync(path.join(ROOT, 'backend/src/database/321_warehouse_task_shortage_reports.sql'), 'utf8')
  assert.ok(sql321.includes('CREATE TABLE IF NOT EXISTS `warehouse_task_shortages`'))
  assert.ok(sql321.includes('`shortage_qty` DECIMAL(12,2) NOT NULL'))
  assert.ok(!/CREATE\s+TRIGGER/i.test(sql321), '严禁在迁移中使用触发器')

  const sql324 = fs.readFileSync(path.join(ROOT, 'backend/src/database/324_shortage_review_and_stockcheck_draft.sql'), 'utf8')
  assert.ok(sql324.includes("COLUMN_NAME = 'stockcheck_id'") && sql324.includes("COLUMN_NAME = 'stockcheck_no'"))
  assert.ok(sql324.includes("COLUMN_NAME = 'source_type'"))
  assert.ok(!/CREATE\s+TRIGGER/i.test(sql324), '严禁在迁移中使用触发器')

  const wtRoutes = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.routes.js'), 'utf8')
  const listIdx = wtRoutes.indexOf("'/shortages'")
  const draftIdx = wtRoutes.indexOf("'/shortages/to-stockcheck-draft'")
  const idIdx = wtRoutes.indexOf("'/:id'")
  assert.ok(listIdx > 0 && listIdx < idIdx, '/shortages 必须注册在 /:id 之前')
  assert.ok(draftIdx > 0 && draftIdx < idIdx, '/shortages/to-stockcheck-draft 必须注册在 /:id 之前')
  assert.ok(wtRoutes.includes("'/:id/shortage-report'") && wtRoutes.includes('pdaOnly, pdaSessionRequired()'))
  assert.ok(wtRoutes.includes("'/shortages/to-stockcheck-draft'") && wtRoutes.includes('PERMISSIONS.STOCKCHECK_CREATE'))
  assert.ok(!wtRoutes.includes('/shortages/:shortageId/resolve'), '已取消影响销售单的短发/挂起处置路由')

  const scRoutes = fs.readFileSync(path.join(ROOT, 'backend/src/modules/stockcheck/stockcheck.routes.js'), 'utf8')
  assert.ok(scRoutes.includes("'/:id/confirm'") && scRoutes.includes('PERMISSIONS.STOCKCHECK_CREATE'))
  assert.ok(scRoutes.includes("'/:id/items/:itemId'") && scRoutes.includes('PERMISSIONS.STOCKCHECK_UPDATE'))

  const pickSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.pick.js'), 'utf8')
  const shipSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.ship.js'), 'utf8')
  assert.ok(!pickSrc.includes('WAREHOUSE_TASK_SHORTAGE_PENDING'), '拣货推进不再因现场异常记录而挂起')
  assert.ok(!shipSrc.includes('WAREHOUSE_TASK_SHORTAGE_PENDING'), '出库确认不再因现场异常记录而挂起')
})
