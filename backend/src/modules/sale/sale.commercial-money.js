'use strict'
// Commercial money adapters only; quantities remain WT/WTI and real QA facts.
const cash=require('../../utils/cashMoney')
const {financialTarget,assertLegacyCut}=require('./sale.commercial-financial')
const AppError = require('../../utils/AppError')
const { hasValidNetBalance } = require('../payments/payment-balances')
const { adjustmentReview } = require('../payments/record-adjustments')
const { loadGroups } = require('./sale.commercial-store')
const { snapshot } = require('./sale.commercial-resolver')
const { projectCommercialBatch } = require('./sale.commercial-money.math')
const { roundQty } = require('../../utils/unitConversion')
function invalid(reason) { throw new AppError(`套单执行记录不完整：${reason}`,409,'SALE_COMMERCIAL_SOURCE_INVALID') }
async function orderMoney(conn, orderId, currentTaskId = null) {
  // Current reads select only evidence rows, never the source-budget mutex or another return document.
  const [dispatch] = await conn.query('SELECT id,task_id,confirmed_gross,basis_origin,order_gross_basis,discount_basis FROM sale_dispatch_groups WHERE order_id=? AND confirmed_at IS NOT NULL ORDER BY id FOR SHARE', [orderId])
  if(dispatch.some(d=>!['real_confirmation','legacy_verified'].includes(d.basis_origin)))invalid('原出库批次的折扣依据尚未核对')
  if (dispatch.some(d => d.confirmed_gross == null)) invalid('原出库批次缺少成交金额')
  const [returns] = await conn.query('SELECT id,refund_amount,financial_amount FROM sale_commercial_refund_receipts WHERE order_id=? ORDER BY id FOR SHARE', [orderId])
  if(returns.some(r=>r.financial_amount==null))invalid('原退货批次缺少实际账款减少额')
  const gross=dispatch.reduce((n,d)=>n+cash.storedCashCents(d.confirmed_gross,'套单已确认毛额'),0n),returned=returns.reduce((n,r)=>n+cash.storedCashCents(r.refund_amount,'套单已退毛额'),0n),actual=returns.reduce((n,r)=>n+cash.storedCashCents(r.financial_amount,'套单实际已退净额'),0n)
  const basis=dispatch.length?{orderGross:dispatch[0].order_gross_basis,discount:dispatch[0].discount_basis}:{orderGross:0,discount:0}
  if(dispatch.some(d=>cash.storedCashCents(d.order_gross_basis,'套单原总额')!==cash.storedCashCents(basis.orderGross)||cash.storedCashCents(d.discount_basis,'套单原折扣')!==cash.storedCashCents(basis.discount)))invalid('套单出库依据不一致')
  if(actual!==financialTarget(basis,cash.cashText(returned)))invalid('套单已退实际净额与原分预算不一致')
  // 本批已写入出库明细。按当前任务剔除本批贡献，还原补发前的成交净额，核对应收与财务折让。
  // 关闭未发余量没有新任务，原已发净额保持不变。
  const earned = financialTarget(basis, cash.cashText(gross))
  const batch = currentTaskId == null ? 0n : dispatch.reduce((sum, row) =>
    Number(row.task_id) === Number(currentTaskId) ? sum + cash.storedCashCents(row.confirmed_gross) : sum, 0n)
  const previous = batch === 0n ? earned : financialTarget(basis, cash.cashText(gross - batch))
  return {
    returnedFinancial: cash.cashNumber(actual),
    shippedGross: cash.cashNumber(gross),
    returnedGross: cash.cashNumber(returned),
    netEarned: cash.cashNumber(earned),
    previousReceivable: cash.cashNumber(previous - actual),
    financialBasis: basis,
  }

}
// 只有首次实发或此前净应收为零时允许没有原账款。不能让补发或关闭余量掩盖前次差额。
function assertReceivableRow(money, record, adjusted = 0n) {
  const prior = cash.storedCashCents(money.previousReceivable, '套单原实发净额')
  if (!record) {
    if (prior !== 0n || adjusted !== 0n) invalid('缺少原已发应收，请核对原出库和退货记录')
    return
  }
  const total = cash.storedCashCents(record.total_amount, '原套单应收总额')
  const paid = cash.storedCashCents(record.paid_amount, '原套单应收已收金额')
  const balance = cash.storedCashCents(record.balance, '原套单应收余额')
  if (total + adjusted !== prior || !hasValidNetBalance(total, paid, balance)) {
    if (adjusted > 0n) throw adjustmentReview()
    invalid('原应收或余额与已发、已退金额不符，请核对原账和实收分录')
  }
}

async function prepareShipment(conn, task, sale) {
  let policy = sale.cash_policy
  if (!Object.hasOwn(sale,'cash_policy')) {
    const [[current]] = await conn.query('SELECT cash_policy FROM sale_orders WHERE id=? FOR SHARE',[sale.id])
    if (!current) invalid('缺少原销售单')
    policy = current.cash_policy
  }
  if (policy != null && policy !== 'cash-cents-v1') invalid('销售单实际金额政策未知')
  const groups = await loadGroups(conn, sale.id, { lock:true })
  const byId = new Map(groups.map(g => [g.id,g]))
  const [dispatch] = await conn.query('SELECT * FROM sale_dispatch_groups WHERE task_id=? AND active=1 ORDER BY id FOR UPDATE', [task.id])
  if (!dispatch.length || dispatch.some(d => d.confirmed_at)) invalid('本批仓库任务缺少有效成交明细')
  // Confirmation is committed atomically with real WT7 and cannot be reversed.
  // Lock only evidence rows, not JOINed WT/group/source-budget identities.
  const [prior] = await conn.query('SELECT task_id,group_id,quantity,confirmed_gross,order_gross_basis,discount_basis,basis_origin FROM sale_dispatch_groups WHERE order_id=? AND confirmed_at IS NOT NULL ORDER BY id FOR SHARE', [sale.id])
  if(prior.some(d=>!['real_confirmation','legacy_verified'].includes(d.basis_origin)))invalid('原出库批次的折扣依据尚未核对')
  const shippedByGroup = new Map()
  for (const d of prior) shippedByGroup.set(Number(d.group_id),roundQty((shippedByGroup.get(Number(d.group_id))||0)+Number(d.quantity)))
  const [wti] = await conn.query('SELECT id,product_id,product_name,picked_qty,required_qty FROM warehouse_task_items WHERE task_id=? ORDER BY id FOR UPDATE', [task.id])
  const vector = new Map(), money = []
  for (const d of dispatch) {
    const g = byId.get(Number(d.group_id)); if (!g || Number(g.warehouseId)!==Number(task.warehouse_id)) invalid('本批成交明细与仓库任务不一致')
    const before = shippedByGroup.get(g.id)||0, after = roundQty(before+Number(d.quantity))
    if (after>g.targetQty) invalid('本批发货超过订单当前数量')
    const projection = projectCommercialBatch(snapshot(g), { beforeQty:before,afterQty:after })
    money.push({ dispatchId:Number(d.id),group:g,quantity:Number(d.quantity),projection })
    for (const c of g.components) vector.set(c.productId,roundQty((vector.get(c.productId)||0)+(g.kind==='kit'?c.baseQty*Number(d.quantity):Number(d.quantity))))
  }
  if (vector.size!==wti.length || wti.some(i => Number(i.picked_qty)!==vector.get(Number(i.product_id)) || Number(i.required_qty)!==vector.get(Number(i.product_id)))) invalid('实际拣货数量与本批套内配件不一致')
  const [physical] = await conn.query('SELECT product_id,unit_price FROM sale_order_items WHERE order_id=? AND warehouse_id=?', [sale.id,task.warehouse_id])
  const prices = new Map(physical.map(p => [Number(p.product_id),Number(p.unit_price)]))
  const basis=prior.length ? {orderGross:Number(prior[0].order_gross_basis),discount:Number(prior[0].discount_basis)} : {orderGross:Number(sale.total_amount),discount:Number(sale.discount_amount)}
  financialTarget(basis,0)
  if(prior.some(d=>cash.storedCashCents(d.order_gross_basis,'原出库合计')!==cash.storedCashCents(basis.orderGross)||cash.storedCashCents(d.discount_basis,'原出库折扣')!==cash.storedCashCents(basis.discount)))invalid('原出库批次折扣依据不一致')
  if (policy == null) {
    let cumulative=0n
    const grossByTask = new Map()
    for (const row of prior) {
      const taskId = Number(row.task_id)
      grossByTask.set(taskId,(grossByTask.get(taskId) ?? 0n) + cash.storedCashCents(row.confirmed_gross,'旧出库毛额'))
    }
    if (grossByTask.size) {
      // 凭证按北京业务日、任务 ID 对累计实发分段，同一任务内没有分位截点。
      const [tasks] = await conn.query(
        `SELECT id, shipped_at FROM warehouse_tasks WHERE id IN (?) AND sale_order_id=? AND status=7
           AND shipped_at IS NOT NULL AND deleted_at IS NULL ORDER BY DATE(shipped_at), id FOR SHARE`,
        [[...grossByTask.keys()],sale.id])
      if (tasks.length !== grossByTask.size) invalid('旧出库金额缺少已发任务')
      for (const row of tasks) {
        cumulative += grossByTask.get(Number(row.id))
        assertLegacyCut(basis,cash.cashText(cumulative))
      }
    }
    cumulative+=money.reduce((n,m)=>n+cash.storedCashCents(m.projection.grossAmount),0n)
    assertLegacyCut(basis,cash.cashText(cumulative))
  }
  return { money,basis, items:wti.map(i => ({ productId:Number(i.product_id),productName:i.product_name,quantity:Number(i.picked_qty),unitPrice:prices.get(Number(i.product_id)) })) }
}
async function confirmShipment(conn, prepared) {
  const rows = prepared.money.flatMap(m => m.group.components.map((c,n) => [m.dispatchId,c.id,m.group.kind==='kit'?roundQty(c.baseQty*m.quantity):m.quantity,m.projection.components[n].amount]))
  if (rows.length) await conn.query('INSERT INTO sale_dispatch_component_money (dispatch_group_id,component_id,source_qty,confirmed_amount) VALUES ?', [rows])
  if (prepared.money.length) {
    const cases=prepared.money.map(()=>'WHEN ? THEN ?').join(' ')
    await conn.query(`UPDATE sale_dispatch_groups SET confirmed_gross=CASE id ${cases} ELSE confirmed_gross END,confirmed_at=NOW(),basis_origin='real_confirmation',order_gross_basis=?,discount_basis=? WHERE id IN (?) AND confirmed_at IS NULL`,[...prepared.money.flatMap(m=>[m.dispatchId,m.projection.grossAmount]),prepared.basis.orderGross,prepared.basis.discount,prepared.money.map(m=>m.dispatchId)])
  }
}
module.exports = { orderMoney, assertReceivableRow, prepareShipment, confirmShipment, invalid }
