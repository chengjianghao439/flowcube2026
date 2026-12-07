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
  assert.ok(svcSrc.includes('FROM logistics_waybills') && svcSrc.includes('FOR UPDATE'), '修改收货物流必须锁定关联运单防竞态')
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

test('3C 契约：迁移 321 幂等且数量列为 DECIMAL(12,2)，PDA 报缺带设备闸且挂起阻断推进与出库', () => {
  const sql = fs.readFileSync(path.join(ROOT, 'backend/src/database/321_warehouse_task_shortage_reports.sql'), 'utf8')
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS `warehouse_task_shortages`'))
  assert.ok(sql.includes('`shortage_qty` DECIMAL(12,2) NOT NULL'))
  assert.ok(sql.includes('information_schema.COLUMNS') && sql.includes("COLUMN_NAME = 'shortage_reported_at'"))
  assert.ok(!/CREATE\s+TRIGGER/i.test(sql), '严禁在迁移中使用触发器')

  const wtRoutes = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.routes.js'), 'utf8')
  const pendingIdx = wtRoutes.indexOf("'/shortages/pending'")
  const idIdx = wtRoutes.indexOf("'/:id'")
  assert.ok(pendingIdx > 0 && pendingIdx < idIdx, '/shortages/pending 必须注册在 /:id 之前')
  assert.ok(wtRoutes.includes("'/:id/shortage-report'") && wtRoutes.includes('pdaOnly, pdaSessionRequired()'))
  assert.ok(wtRoutes.includes("'/shortages/:shortageId/resolve'") && wtRoutes.includes('PERMISSIONS.SALE_ORDER_UPDATE'))

  const pickSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.pick.js'), 'utf8')
  const shipSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.ship.js'), 'utf8')
  assert.ok(pickSrc.includes('WAREHOUSE_TASK_SHORTAGE_PENDING'), '拣货完成必须拦截未处置的现场报缺')
  assert.ok(shipSrc.includes('WAREHOUSE_TASK_SHORTAGE_PENDING'), '出库确认必须拦截未处置的现场报缺')
})
