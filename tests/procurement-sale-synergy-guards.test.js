'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const stripWholeLineComments = (src) => src
  .split('\n')
  .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
  .join('\n')

const {
  calcNetPurchaseUnitCost,
  recalcAvgCostOnInbound,
  recalcAvgCostOnRemoval,
  effectiveCostSql,
} = require('../backend/src/utils/costBasis')

test('1. costBasis: 不含税换算、入库/移出移动加权均价计算准确，且不将运费计入成本', () => {
  // 13% 含税价 113 -> 不含税 100
  assert.equal(calcNetPurchaseUnitCost(113, 1, 0.13), 100)
  // 13% 含税价 100 -> 88.4956
  assert.equal(calcNetPurchaseUnitCost(100, 1, 0.13), 88.4956)
  // 不含税合同保持原价
  assert.equal(calcNetPurchaseUnitCost(113, 0, 0.13), 113)
  assert.equal(calcNetPurchaseUnitCost(113, 1, 0), 113)

  // 入库重算：原有 10 件 @ 100，新增 10 件 @ 120 -> 110
  assert.equal(recalcAvgCostOnInbound({ prevQty: 10, oldAvgCost: 100, addQty: 10, addUnitCost: 120 }), 110)
  // 零库存入库取本次单价
  assert.equal(recalcAvgCostOnInbound({ prevQty: 0, oldAvgCost: 80, addQty: 5, addUnitCost: 100 }), 100)

  // 退货/撤回移出重算：原有 20 件 @ 110（总 2200），移出 10 件 @ 120（总 1200）-> 余 10 件 @ 100
  assert.equal(recalcAvgCostOnRemoval({ totalQtyAfter: 10, removedQty: 10, currentAvgCost: 110, removedUnitCost: 120 }), 100)
  // 全部移出后保留原均价（不归零）
  assert.equal(recalcAvgCostOnRemoval({ totalQtyAfter: 0, removedQty: 10, currentAvgCost: 110, removedUnitCost: 110 }), 110)

  // 统一 SQL 口径优先 avg_cost，回退 cost_price，不含 sale_price
  const expr = effectiveCostSql('p')
  assert.match(expr, /p\.avg_cost/)
  assert.match(expr, /p\.cost_price/)
  assert.doesNotMatch(expr, /sale_price/)

  // 上架服务调用 calcNetPurchaseUnitCost 且绝不引用 freight_amount 计算 avg_cost
  const putawaySrc = stripWholeLineComments(read('backend/src/modules/inbound-tasks/inbound-tasks.putaway.js'))
  assert.match(putawaySrc, /calcNetPurchaseUnitCost\s*\(/)
  assert.doesNotMatch(putawaySrc, /freight_amount/)
})

test('2. 普通单发货前置现货闸门、采退确认预占与出库核销、预计绑定改绑与 status=3 释占', () => {
  const saleSrc = stripWholeLineComments(read('backend/src/modules/sale/sale.service.js'))
  const shipIdx = saleSrc.indexOf('async function ship(')
  assert.ok(shipIdx > 0, 'sale.service.js 应包含 ship()')
  const nextFnIdx = saleSrc.indexOf('\nasync function ', shipIdx + 20)
  const shipBody = saleSrc.slice(shipIdx, nextFnIdx > shipIdx ? nextFnIdx : shipIdx + 16000)
  const gateIdx = shipBody.indexOf('assertOutboundPhysicalAvailable(')
  const dispatchIdx = shipBody.indexOf('createForSaleOrder(')
  assert.ok(gateIdx > 0, '普通单 ship() 必须调用 assertOutboundPhysicalAvailable')
  assert.ok(dispatchIdx > gateIdx, '普通单 ship() 必须在建仓库任务前校验现货可用量')

  // releaseStock 允许 status=3 释放未派发的预计绑定
  assert.match(saleSrc, /Number\(orderRow\.status\)\s*===\s*SALE_STATUS\.PICKING/)
  assert.match(saleSrc, /async function rebindExpectedPurchase\(/)

  // expectedStock 改绑锁序：sale.service 先锁 sale_orders，再调 rebindExpectedBindingWithinTx 锁 PO (ORDER BY id) -> lockStockDimensions -> sale_order_expected_bindings
  const rebindSvcIdx = saleSrc.indexOf('async function rebindExpectedPurchase(')
  assert.ok(rebindSvcIdx > 0)
  const rebindSvcBody = saleSrc.slice(rebindSvcIdx, rebindSvcIdx + 2500)
  assert.ok(
    rebindSvcBody.indexOf('lockStatusRow') > 0 && rebindSvcBody.indexOf('rebindExpectedBindingWithinTx') > rebindSvcBody.indexOf('lockStatusRow'),
    'rebindExpectedPurchase 必须先锁 sale_orders 再调用 rebindExpectedBindingWithinTx',
  )
  const expSrc = stripWholeLineComments(read('backend/src/utils/expectedStock.js'))
  const rebindIdx = expSrc.indexOf('async function rebindExpectedBindingWithinTx(')
  assert.ok(rebindIdx > 0, 'expectedStock.js 应导出 rebindExpectedBindingWithinTx')
  const rebindBody = expSrc.slice(rebindIdx, rebindIdx + 5500)
  const poLock = rebindBody.indexOf('FROM purchase_orders')
  const dimLock = rebindBody.search(/lockStockDimensions?\(/)
  const bindLock = rebindBody.indexOf('FROM sale_order_expected_bindings')
  assert.ok(poLock > 0 && dimLock > poLock && bindLock > dimLock,
    'rebindExpectedBindingWithinTx 必须严格遵循 PO -> lockStockDimension(s) -> bindings 锁序')

  // 采购退货确认预占实物库存，取消释放预占，出库核销 purchase_return 预占
  const prSrc = stripWholeLineComments(read('backend/src/modules/returns/returns-purchase.service.js'))
  assert.match(prSrc, /refType:\s*'purchase_return'/)
  assert.match(prSrc, /includeExpected:\s*false/)
  assert.match(prSrc, /PURCHASE_RETURN_STOCK_INSUFFICIENT/)
  assert.match(prSrc, /releaseByRef\(\s*conn\s*,\s*'purchase_return'/)

  const wtShipSrc = stripWholeLineComments(read('backend/src/modules/warehouse-tasks/warehouse-tasks.ship.js'))
  assert.match(wtShipSrc, /reservationRefType:[\s\S]*?'purchase_return'/)
  const retShipCmdSrc = stripWholeLineComments(read('backend/src/modules/returns/returns.shipment-command.js'))
  assert.match(retShipCmdSrc, /recalcAvgCostOnRemoval/)
})

test('3. 四向 avg_cost 闭环（上架/销退上架/采退出库/收货撤回）严格遵循 product_items -> inventory_stock 锁序', () => {
  const files = [
    'backend/src/modules/inbound-tasks/inbound-tasks.putaway.js',
    'backend/src/modules/return-tasks/return-tasks.service.js',
    'backend/src/modules/inbound-tasks/inbound-tasks.void.js',
  ]
  for (const rel of files) {
    const src = stripWholeLineComments(read(rel))
    assert.match(src, /FROM product_items[\s\S]*FOR UPDATE/, `${rel} 更新 avg_cost 前必须行锁 product_items`)
    assert.match(src, /UPDATE product_items SET avg_cost/, `${rel} 必须回写 product_items.avg_cost`)
  }

  // 销退上架、收货撤回在 lockStockDimension 前先锁 product_items
  const rtSrc = stripWholeLineComments(read('backend/src/modules/return-tasks/return-tasks.service.js'))
  const rtPi = rtSrc.indexOf('FROM product_items WHERE id = ? FOR UPDATE')
  const rtDim = rtSrc.indexOf('lockStockDimension(conn,')
  assert.ok(rtPi > 0 && rtDim > rtPi, 'return-tasks.service.js 必须先锁 product_items 再锁库存维度')

  const voidSrc = stripWholeLineComments(read('backend/src/modules/inbound-tasks/inbound-tasks.void.js'))
  const voidPi = voidSrc.indexOf('FROM product_items WHERE id IN (?) ORDER BY id')
  const voidDim = voidSrc.indexOf('lockStockDimension(conn,')
  assert.ok(voidPi > 0 && voidDim > voidPi, 'inbound-tasks.void.js 必须先锁 product_items 再锁库存维度')
})

test('4. 利润分析与 KPI 扣除有效销项税、不二次折让退货、不以售价估值库存', () => {
  const kpiProfitSrc = stripWholeLineComments(read('backend/src/modules/reports/reports.kpi-profit.query.js'))
  assert.match(kpiProfitSrc, /fin_invoices[\s\S]*invoice_type\s*=\s*2[\s\S]*status\s*=\s*1/)
  assert.match(kpiProfitSrc, /effectiveCostSql\('p'\)/)
  assert.doesNotMatch(kpiProfitSrc, /COALESCE\(NULLIF\(p\.cost_price, 0\), NULLIF\(p\.sale_price, 0\)/)
  assert.match(kpiProfitSrc, /sale_dispatch_groups/)
  // ordinary-net-v1 / kit-v1 的退货金额已是净额，不能再乘 (1 - discount/total)
  assert.match(kpiProfitSrc, /commercial_model[\s\S]*ordinary-net-v1[\s\S]*kit-v1/)
})

test('5. 会计总账：报废凭证 INVENTORY_DISPOSAL、结账完整性、采退 222101 进项转出与 1405 对账', () => {
  const srcConst = stripWholeLineComments(read('backend/src/constants/voucherSource.js'))
  assert.match(srcConst, /INVENTORY_DISPOSAL:\s*'inventory_disposal'/)

  const veSrc = stripWholeLineComments(read('backend/src/modules/accounting/voucher-engine.js'))
  assert.match(veSrc, /async function buildInventoryDisposal\(/)
  assert.match(veSrc, /unit_cost_snapshot/)
  assert.match(veSrc, /po\.tax_included/)
  assert.match(veSrc, /po\.tax_rate/)
  // buildPurchaseReturn 同样支持 222101 进项税额转出
  const prBuildIdx = veSrc.indexOf('async function buildPurchaseReturn(')
  assert.ok(prBuildIdx > 0)
  const prBuildBody = veSrc.slice(prBuildIdx, prBuildIdx + 3600)
  assert.match(prBuildBody, /222101/)

  const periodSrc = stripWholeLineComments(read('backend/src/modules/accounting/accounting.period.service.js'))
  assert.match(periodSrc, /assertInventoryDisposalPeriodCurrent/)

  const voucherSvcSrc = stripWholeLineComments(read('backend/src/modules/accounting/accounting.voucher.service.js'))
  assert.match(voucherSvcSrc, /inventoryReconciliation/)
  assert.match(voucherSvcSrc, /'1405'/)
})

test('6. 共享供需投影、需求溯源、处置日志 180 天清理豁免与履约补刷', () => {
  const projSrc = stripWholeLineComments(read('backend/src/utils/supplyDemandProjection.js'))
  assert.match(projSrc, /transfer_orders[\s\S]*status = 3/)
  assert.match(projSrc, /source_ref_type = 'sale_return'[\s\S]*status = 4/)
  assert.match(projSrc, /purchase_returns[\s\S]*status = 2/)
  assert.match(projSrc, /transfer_orders[\s\S]*status = 2/)

  const procSrc = stripWholeLineComments(read('backend/src/modules/procurement/procurement.service.js'))
  assert.match(procSrc, /procurement_demand_links/)

  const schedSrc = stripWholeLineComments(read('backend/src/scheduler.js'))
  assert.match(schedSrc, /disposal_handling_links/)

  const scSrc = stripWholeLineComments(read('backend/src/modules/stockcheck/stockcheck.service.js'))
  assert.match(scSrc, /notifyFulfillment/)

  const dispSrc = stripWholeLineComments(read('backend/src/modules/disposal/disposal.service.js'))
  assert.match(dispSrc, /unit_cost_snapshot/)
  assert.match(dispSrc, /notifyFulfillment/)
})

test('7. 商品 360° 供需总览与入库等待销售单强制校验仓库范围和模块 VIEW 权限', () => {
  const prodCtrlSrc = stripWholeLineComments(read('backend/src/modules/products/products.controller.js'))
  assert.match(prodCtrlSrc, /PERMISSIONS\.INVENTORY_VIEW/)
  assert.match(prodCtrlSrc, /PERMISSIONS\.PURCHASE_ORDER_VIEW/)
  assert.match(prodCtrlSrc, /PERMISSIONS\.SALE_ORDER_VIEW/)

  const prodSrc = stripWholeLineComments(read('backend/src/modules/products/products.service.js'))
  const idx = prodSrc.indexOf('async function getSupplyOverview(')
  assert.ok(idx > 0, 'products.service.js 应导出 getSupplyOverview')
  const body = prodSrc.slice(idx, idx + 4500)
  assert.match(body, /canInventory/)
  assert.match(body, /canPurchase/)
  assert.match(body, /canSale/)
  assert.match(body, /scopeFilter\(/)

  const deliverySrc = stripWholeLineComments(read('backend/src/modules/fulfillment/fulfillment.delivery.js'))
  assert.match(deliverySrc, /async function inboundWaitingSales\(/)
  assert.match(deliverySrc, /SELECT value FROM sys_settings WHERE key_name='default_delivery_processing_days'/)

  const fqSrc = stripWholeLineComments(read('backend/src/modules/fulfillment/fulfillment.query.js'))
  assert.match(fqSrc, /params\.filter === 'due_soon'/)

  const poLockSrc = stripWholeLineComments(read('backend/src/modules/returns/returns.purchase-lock.js'))
  assert.match(poLockSrc, /tax_included,\s*tax_rate/)

  const crossPeriodSrc = stripWholeLineComments(read('backend/src/modules/accounting/voucher-purchase-periods.js'))
  assert.match(crossPeriodSrc, /po\.tax_included,\s*po\.tax_rate/)
  assert.match(crossPeriodSrc, /baseTaxOverrides/)

  const invProcSrc = stripWholeLineComments(read('backend/src/modules/inventory/inventory.procurement.js'))
  assert.match(invProcSrc, /COALESCE\(demand\.firm_sale_demand,\s*0\)\s+AS\s+firm_sale_demand/)

  const wtShipSrc = stripWholeLineComments(read('backend/src/modules/warehouse-tasks/warehouse-tasks.ship.js'))
  const xLockIdx = wtShipSrc.indexOf('SELECT id FROM product_items WHERE id IN (?) ORDER BY id FOR UPDATE')
  const qtyPrecIdx = wtShipSrc.indexOf('await assertQtyPrecision(conn, shipmentRows')
  assert.ok(xLockIdx > 0 && qtyPrecIdx > xLockIdx, 'warehouse-tasks.ship.js 采退须先取 product_items FOR UPDATE 再跑 assertQtyPrecision，防止 S→X 锁升级死锁')

  const wtCmdSrc = stripWholeLineComments(read('backend/src/modules/warehouse-tasks/warehouse-tasks.command.js'))
  assert.match(wtCmdSrc, /PURCHASE_RETURN_CANCEL_REQUIRED/)

  const expRebindSrc = stripWholeLineComments(read('backend/src/utils/expectedStock.js'))
  const rebindBody2 = expRebindSrc.slice(expRebindSrc.indexOf('async function rebindExpectedBindingWithinTx('))
  assert.doesNotMatch(rebindBody2, /getExpectedStock\(/, 'rebindExpectedBindingWithinTx 禁止在锁库存后调用全表扫描 PO 的 getExpectedStock')

  const poSvcSrc = stripWholeLineComments(read('backend/src/modules/purchase/purchase.service.js'))
  const procSvcSrc = stripWholeLineComments(read('backend/src/modules/procurement/procurement.service.js'))
  assert.match(poSvcSrc, /if \(canSale\)/, 'purchase.service.findById 的 demandSales 必须校验 SALE_ORDER_VIEW')
  assert.match(procSvcSrc, /if \(canSale && itemIds\.length\)/, 'procurement.service.getPlan 的 demandSales 必须校验 SALE_ORDER_VIEW')

  const voucherSvc2 = stripWholeLineComments(read('backend/src/modules/accounting/accounting.voucher.service.js'))
  assert.match(voucherSvc2, /c\.status = 4 AND c\.transfer_order_id IS NOT NULL/, '1405 存货对账须纳入调拨在途容器')
})

test('8. 迁移 318 幂等存在且涵盖含税字段、成本快照、需求溯源与默认加工天数', () => {
  const m318 = read('backend/src/database/318_procurement_sale_synergy.sql')
  assert.match(m318, /purchase_orders[\s\S]*tax_included/)
  assert.match(m318, /purchase_orders[\s\S]*tax_rate/)
  assert.match(m318, /warehouse_task_items[\s\S]*unit_cost_snapshot/)
  assert.match(m318, /inventory_check_items[\s\S]*unit_cost_snapshot/)
  assert.match(m318, /disposal_scrapped[\s\S]*unit_cost_snapshot/)
  assert.match(m318, /CREATE TABLE IF NOT EXISTS `?procurement_demand_links`?/)
  assert.match(m318, /default_delivery_processing_days/)
})
