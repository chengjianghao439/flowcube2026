'use strict'

/**
 * H1–H6/F1–F6 runtime acceptance. Only the root-owned ephemeral runner may execute.
 * No migrations, shared fixtures, full-table deletion, business mocks, worker startup or forced exit.
 * Credentials are synthetic and never emitted; IDs/quantities are retained for root-side diagnosis.
 * Automated PDA headers / print client ACK are API evidence, not physical-device/paper evidence.
 */
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { makeGoLiveRuntimeFixture, must, units4, text4 } = require('./helpers/goLiveRuntimeFixture')
const { PERMISSIONS: P } = require('../backend/src/constants/permissions')
const ctx = makeGoLiveRuntimeFixture()

before(async () => { await ctx.setup() })
after(async () => { await ctx.close() })

function rejected(response, status, code, message) {
  assert.equal(response.status, status, `[BUSINESS] 预期拒绝HTTP ${status}，实际${response.status}: ${response.data?.message ?? ''}`)
  assert.equal(response.data.success, false)
  if (code) assert.equal(response.data.code, code)
  if (message) assert.equal(response.data.message, message)
}
async function disposalScan(disposalId, purchase, qty) {
  const detail = await ctx.ok('GET', `/disposals/${disposalId}`, undefined, { user: 'operator' })
  const matching = detail.items.filter(row => Number(row.productId) === purchase.product.id && Number(row.disposeType) === 3)
  assert.equal(matching.length, 1, '[FIXTURE] 必须准确匹配本次采购商品的报废明细')
  assert.equal(matching[0].quantity, qty)
  assert.equal(purchase.containers.length, 1, '[FIXTURE] 报废用例限定本批收货唯一容器')
  return { scans: [{ itemId: Number(matching[0].id), containerId: Number(purchase.containers[0].containerId), qty }] }
}
async function source(product, handlingType, quantity) {
  const body = { intentUuid: randomUUID(), operationUuid: randomUUID(), productId: product.id, warehouseId: ctx.warehouse.id, unit: product.unit, handlingType, quantity }
  const key = randomUUID(), ack = must(await ctx.post('/disposals/handling-sources', body, { key }))
  ctx.remember('sources', ack.id)
  assert.equal(ack.revision, 1)
  assert.deepEqual(await ctx.ok('POST', '/disposals/handling-sources', body, { key }), ack)
  const own = await handlingOwn(body.operationUuid, 'disposal.handling.source.create', key, body.intentUuid)
  assert.equal(own.status, 'success'); assert.deepEqual(own.data, ack)
  return { ...ack, body, key }
}
const sourceView = id => ctx.ok('GET', `/disposals/handling-sources/${id}`)
async function reference(s) {
  return { sourceId: s.id, expectedRevision: (await sourceView(s.id)).revision, operationUuid: randomUUID() }
}
const linkFor = sourceId => ctx.one('SELECT * FROM disposal_handling_links WHERE source_id=? ORDER BY id DESC LIMIT 1', [sourceId])
async function handlingOwn(operationUuid, action, requestKey, intentUuid, user = 'creator') {
  const query = new URLSearchParams({ action, requestKey, ...(intentUuid ? { intentUuid } : {}) })
  return ctx.ok('GET', `/disposals/handling-operations/${operationUuid}?${query}`, undefined, { user })
}
async function release(s, { user = 'creator' } = {}) {
  const current = await sourceView(s.id), link = await linkFor(s.id)
  const key = randomUUID(), body = { operationUuid: randomUUID(), expectedRevision: current.revision, reason: '验收合成：准确原目标及实物已闭合，解除未执行基本量' }
  const route = `/disposals/handling-sources/${s.id}/links/${link.id}/release`
  const beforeStock = await ctx.stock(s.productId), beforeFunds = await ctx.rows('SELECT id,amount FROM finance_account_transactions WHERE account_id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id])
  const ack = await ctx.ok('POST', route, body, { key, user })
  assert.equal(await ctx.stock(s.productId), beforeStock, '[BUSINESS] 来源解除不能替代实物执行')
  assert.deepEqual(await ctx.rows('SELECT id,amount FROM finance_account_transactions WHERE account_id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id]), beforeFunds, '[BUSINESS] 来源解除不能生成现金')
  assert.deepEqual(await ctx.ok('POST', route, body, { key, user }), ack, '[BUSINESS] 解除同键必须返原永久ACK')
  const own = await handlingOwn(body.operationUuid, `disposal.handling.link.release.${link.id}`, key, s.intentUuid, user)
  assert.equal(own.status, 'success'); assert.deepEqual(own.data, ack)
  return ack
}
function budget(view, expected) {
  for (const [name, value] of Object.entries(expected)) assert.equal(view.budget[name], value, `[BUSINESS] ${name}`)
}
async function statement(purchase) {
  const result = await ctx.ok('POST', '/payments/statements', { type: 1, partyName: purchase.supplier.name, recordIds: [purchase.apId] }, {}, 'FIXTURE')
  await ctx.ok('POST', `/payments/statements/${result.id}/confirm`, {}, { user: 'approver' }, 'FIXTURE')
  return result
}
async function pay(purchase, amount, { receipt = true, statementId = null } = {}) {
  if (receipt) {
    statementId ||= (await statement(purchase)).id
    const result = await ctx.ok('POST', '/payments/receipts', { type: 1, partyId: purchase.supplier.id, partyName: purchase.supplier.name, amount, paymentDate: ctx.today,
      accountId: ctx.payer.id, allocations: [{ statementId, amount }] }, {}, 'FIXTURE')
    const entry = await ctx.one('SELECT * FROM payment_entries WHERE receipt_id=? AND record_id=?', [result.id, purchase.apId])
    assert.ok(entry, '[FIXTURE] 真实汇款核销未返回准确原分配')
    return entry
  }
  const result = await ctx.ok('POST', `/payments/${purchase.apId}/pay`, { amount, paymentDate: ctx.today, accountId: ctx.payer.id }, {}, 'FIXTURE')
  const entry = await ctx.one('SELECT * FROM payment_entries WHERE id=? AND record_id=?', [result.entryId, purchase.apId])
  assert.ok(entry, '[FIXTURE] 真实直付未返回准确原分配')
  return entry
}
async function originalPayments(purchase) {
  const entries = await ctx.rows('SELECT * FROM payment_entries WHERE record_id=? ORDER BY id', [purchase.apId])
  const receiptIds = entries.filter(row => row.receipt_id != null).map(row => Number(row.receipt_id))
  const receipts = receiptIds.length ? await ctx.rows('SELECT * FROM payment_receipts WHERE id IN (?) ORDER BY id', [receiptIds]) : []
  const outputs = await ctx.rows('SELECT * FROM finance_account_transactions WHERE biz_type=2 AND (biz_no=? OR biz_no IN (?)) ORDER BY id', [purchase.orderNo, receipts.length ? receipts.map(row => row.receipt_no) : ['unmatched-synthetic-number']])
  return { entries, receipts, outputs }
}
async function refund(pr, entry, amount, { date = ctx.today, allocations } = {}) {
  const body = { operationUuid: randomUUID(), purchaseReturnId: pr.id, incomeAccountId: ctx.income.id, refundDate: date, amount, allocations: allocations || [{ entryId: Number(entry.id), amount }] }
  const key = randomUUID(), ack = await ctx.ok('POST', '/supplier-refunds', body, { key })
  ctx.remember('refunds', ack.id)
  assert.deepEqual(ack, { id: ack.id, refundNo: ack.refundNo, status: 1 })
  assert.equal(ack.refundNo.length, 27)
  const query = await refundOwn(body.operationUuid, 'supplier.refund.create', key)
  assert.equal(query.status, 'success'); assert.deepEqual(query.data, ack)
  return { ...ack, body, key }
}
// 本套件独占仓库中的有效原单。筛选应在分页前完成，列表和总数使用相同条件。
async function checkRefundListStage(rf, status) {
  const ids = (await ctx.rows(
    'SELECT id FROM supplier_refund_orders WHERE company_id=1 AND warehouse_id=? AND status=? ORDER BY id DESC',
    [ctx.warehouse.id, status],
  )).map(row => Number(row.id))
  assert.ok(ids.includes(Number(rf.id)))
  const url = '/supplier-refunds?status=' + status + '&pageSize=1'
  for (const page of new Set([1, 2, ids.indexOf(Number(rf.id)) + 1])) {
    const result = await ctx.ok('GET', url + '&page=' + page)
    assert.equal(result.total, ids.length)
    assert.deepEqual([result.page, result.pageSize], [page, 1])
    assert.deepEqual(result.list.map(row => [Number(row.id), row.status]), ids.slice(page - 1, page).map(id => [id, status]))
  }
}
async function confirmRefund(rf) {
  const body = { operationUuid: randomUUID() }, key = randomUUID()
  rejected(await ctx.post(`/supplier-refunds/${rf.id}/confirm`, body, { key }), 403, 'SELF_APPROVAL_FORBIDDEN')
  const ack = await ctx.ok('POST', `/supplier-refunds/${rf.id}/confirm`, body, { key, user: 'approver' })
  assert.equal(ack.status, 2)
  return ack
}
async function refundOwn(operationUuid, action, requestKey, user = 'creator') {
  const query = new URLSearchParams({ action, requestKey })
  return ctx.ok('GET', `/supplier-refunds/operations/${operationUuid}?${query}`, undefined, { user })
}
async function funds(purchase) {
  return {
    ap: await ctx.one('SELECT total_amount,paid_amount,balance,status,confirm_status FROM payment_records WHERE id=?', [purchase.apId]),
    account: await ctx.one('SELECT opening_balance,current_balance FROM finance_accounts WHERE id=?', [ctx.income.id]),
    incoming: await ctx.rows('SELECT t.* FROM finance_account_transactions t JOIN supplier_refund_orders r ON r.id=t.biz_id WHERE t.biz_type=6 AND r.payment_record_id=? ORDER BY t.id', [purchase.apId]),
  }
}
async function receive(rf, { user = 'creator' } = {}) {
  const body = { operationUuid: randomUUID() }, key = randomUUID()
  const ack = await ctx.ok('POST', `/supplier-refunds/${rf.id}/receive`, body, { user, key })
  assert.deepEqual(ack, { id: rf.id, refundNo: rf.refundNo, status: 3, fundTransactionId: ack.fundTransactionId, amount: text4(rf.body.amount), message: '回款已登记' })
  const own = await refundOwn(body.operationUuid, `supplier.refund.receive.${rf.id}`, key, user)
  assert.equal(own.status, 'success'); assert.deepEqual(own.data, ack)
  return { ack, body, key, user }
}
async function assertReceived(purchase, rf, received, before, original) {
  const after = await funds(purchase), amount = units4(rf.body.amount)
  assert.equal(units4(after.ap.paid_amount), units4(before.ap.paid_amount) - amount)
  assert.equal(units4(after.ap.balance), units4(before.ap.balance) + amount)
  assert.equal(after.ap.total_amount, before.ap.total_amount)
  // 收到退款恢复应付余额后，confirm_status 主动打回待确认(0)，防止在退货出库冲减前出纳二次误付
  assert.equal(Number(after.ap.confirm_status), 0)
  assert.equal(units4(after.account.current_balance), units4(before.account.current_balance) + amount)
  assert.deepEqual(await originalPayments(purchase), original, '[BUSINESS] 原entry/receipt/OUT本金与日期必须保持')
  const transaction = await ctx.one('SELECT * FROM finance_account_transactions WHERE id=?', [received.ack.fundTransactionId])
  assert.deepEqual([Number(transaction.direction), Number(transaction.biz_type), Number(transaction.biz_id), transaction.biz_no, Number(transaction.account_id)], [1, 6, rf.id, rf.refundNo, ctx.income.id])
  assert.equal(text4(transaction.amount), text4(rf.body.amount))
  assert.equal(transaction.happened_at.slice(0, 10), rf.body.refundDate)
  const allocations = await ctx.rows('SELECT entry_id,amount,budget_state FROM supplier_refund_allocations WHERE refund_id=? ORDER BY entry_id', [rf.id])
  assert.deepEqual(allocations.map(row => [Number(row.entry_id), text4(row.amount), row.budget_state]), rf.body.allocations.map(row => [row.entryId, text4(row.amount), 'received']).sort((a, b) => a[0] - b[0]))
  const events = await ctx.rows("SELECT * FROM party_ledger_events WHERE event_type='SUPPLIER_REFUND_IN' AND baseline_key=?", [`supplier_refund:${rf.id}`])
  assert.equal(events.length, 1)
  assert.deepEqual([Number(events[0].party_id), Number(events[0].record_id), Number(events[0].order_id), text4(events[0].delta), events[0].business_date], [purchase.supplier.id, purchase.apId, purchase.id, text4(rf.body.amount), rf.body.refundDate])
  const read = await ctx.ok('GET', `/finance/accounts/${ctx.income.id}/transactions?bizType=6&keyword=${encodeURIComponent(rf.refundNo)}`)
  assert.equal(read.list.length, 1)
  assert.equal(read.list[0].id, received.ack.fundTransactionId)
  assert.equal(read.list[0].bizTypeName, '供应商退款')
  assert.equal(text4(read.list[0].amount), text4(rf.body.amount))
  return after
}
async function assertVoucher(rf) {
  const head = await ctx.one('SELECT voucher_id,voucher_generate_error FROM supplier_refund_orders WHERE id=?', [rf.id])
  assert.equal(head.voucher_generate_error, null)
}

test('本轮真实事务与API验收', { concurrency: false }, async t => {
  await t.test('H普通销售：当前来源Q10/A6，真实部分出库2后终结仅解除4', async () => {
    const purchase = await ctx.purchase({ packages: [2, 8] }), product = purchase.product
    const s = await source(product, 1, 10)
    assert.equal(await ctx.stock(product.id), 10, '创建意图不是扣库或预占')
    const ref = await reference(s), body = ctx.saleBody(product, 6, { disposalSource: ref }), key = randomUUID()
    const sale = await ctx.ok('POST', '/sale', body, { key }); ctx.remember('sales', sale.id)
    assert.deepEqual(await ctx.ok('POST', '/sale', body, { key }), sale)
    const link = await linkFor(s.id), line = await ctx.one('SELECT * FROM sale_order_items WHERE order_id=?', [sale.id])
    assert.deepEqual([link.target_type, Number(link.target_id), Number(link.target_line_id), Number(link.allocated_quantity)], ['sale_order', sale.id, Number(line.id), 6])
    assert.equal(Number((await ctx.one('SELECT disposal_handling_link_id FROM sale_orders WHERE id=?', [sale.id])).disposal_handling_link_id), Number(link.id))
    budget(await sourceView(s.id), { availableQuantity: 4, actualExecutedQuantity: 0, progress: '已关联待执行' })
    const beforeFailed = await ctx.rows('SELECT * FROM disposal_handling_links WHERE source_id=?', [s.id])
    rejected(await ctx.put(`/sale/${sale.id}`, ctx.saleBody(product, 6)), 409, 'DISPOSAL_HANDLING_TARGET_EDIT_FORBIDDEN')
    assert.deepEqual(await ctx.rows('SELECT * FROM disposal_handling_links WHERE source_id=?', [s.id]), beforeFailed)
    await ctx.ok('POST', `/sale/${sale.id}/reserve`, { items: [{ id: Number(line.id), warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name, qty: 6 }] })
    budget(await sourceView(s.id), { actualExecutedQuantity: 0, availableQuantity: 4 })
    rejected(await ctx.post(`/disposals/handling-sources/${s.id}/links/${link.id}/release`, { operationUuid: randomUUID(), expectedRevision: 2, reason: '尚未终结不能解除' }), 409, 'DISPOSAL_HANDLING_RELEASE_PENDING')
    await ctx.ok('POST', `/sale/${sale.id}/ship`, { items: [{ id: Number(line.id), qty: 2 }] })
    const task = await ctx.one('SELECT id FROM warehouse_tasks WHERE sale_order_id=?', [sale.id])
    await ctx.shipTask(Number(task.id), purchase.containers[0])
    assert.equal(await ctx.stock(product.id), 8)
    budget(await sourceView(s.id), { actualExecutedQuantity: 2, progress: '部分执行', availableQuantity: 4 })
    const logs = await ctx.rows("SELECT quantity FROM inventory_logs WHERE ref_type='warehouse_task' AND ref_id=? AND move_type=8 AND type=2", [task.id])
    assert.equal(logs.reduce((sum, row) => sum + Number(row.quantity), 0), 2)
    await ctx.ok('POST', `/sale/${sale.id}/cancel`, {})
    assert.equal(Number((await ctx.one('SELECT status FROM sale_orders WHERE id=?', [sale.id])).status), 4)
    const released = await release(s)
    assert.deepEqual([released.executedQuantity, released.releasedQuantity], [2, 4])
    budget(await sourceView(s.id), { intentionQuantity: 10, allocatedQuantity: 6, releasedQuantity: 4, consumedQuantity: 2, availableQuantity: 8, actualExecutedQuantity: 2 })
    const fixed = await linkFor(s.id)
    assert.deepEqual([fixed.state, Number(fixed.allocated_quantity), Number(fixed.final_executed_quantity), Number(fixed.released_quantity)], ['TERMINATED', 6, 2, 4])
    // Frozen original create ACK survives current line shrink and source revision growth.
    assert.deepEqual((await handlingOwn(ref.operationUuid, 'disposal.handling.sale.create', key, s.intentUuid)).data, sale)
  })

  await t.test('H准确采购退货：真实全量实发可冻结R0，未发取消只解除A且不动钱', async () => {
    const purchase = await ctx.purchase({ packages: [2, 8] })
    const s = await source(purchase.product, 2, 4)
    const pr = await ctx.returnPurchase(purchase, 2, { disposalSource: await reference(s) })
    const link = await linkFor(s.id), line = await ctx.one('SELECT * FROM purchase_return_items WHERE return_id=?', [pr.id])
    assert.equal(Number(line.purchase_item_id), purchase.itemId)
    assert.equal(Number(link.target_line_id), Number(line.id))
    await ctx.ok('POST', `/returns/purchase/${pr.id}/confirm`, {}, { user: 'approver' })
    const task = await ctx.one("SELECT id FROM warehouse_tasks WHERE task_type='purchase_return' AND return_id=?", [pr.id])
    const beforeCash = await ctx.rows('SELECT id FROM finance_account_transactions WHERE account_id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id])
    await ctx.shipTask(Number(task.id), purchase.containers[0])
    assert.equal(Number((await ctx.one('SELECT status FROM purchase_returns WHERE id=?', [pr.id])).status), 3)
    assert.equal(await ctx.stock(purchase.product.id), 8)
    // 实际出库后，换掉已执行退货的来源编号但不动应付金额，仍要能找到这笔差异。
    const { checks } = require('../backend/scripts/audit-business-consistency.cjs')
    const check = checks.find(row => row.id === 'purchase_payable_proof')
    assert.ok(check)
    const read = async () => {
      const conn = await ctx.pool.getConnection()
      try {
        await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        await conn.query('SET TRANSACTION READ ONLY')
        await conn.beginTransaction()
        return (await check.scan(conn)).samples.find(row => Number(row.id) === Number(purchase.id))
      } finally { await conn.rollback(); conn.release() }
    }
    const saved = await ctx.one('SELECT cash_projection,total_amount FROM payment_records WHERE id=?', [purchase.apId])
    assert.equal(+saved.total_amount, 80)
    assert.equal(Number(saved.cash_projection.executedReturns[0].returnId), Number(pr.id))
    assert.equal(await read(), undefined)
    try {
      await ctx.rows("UPDATE payment_records SET cash_projection=JSON_SET(cash_projection,'$.executedReturns[0].returnId',?) WHERE id=?",
        [Number(pr.id) + 10000, purchase.apId])
      const mismatched = await read()
      console.log('实物采购退货只读核对', { wrongReturn: mismatched?.review_reason })
      assert.equal(mismatched?.review_reason, 'payment_projection')
      assert.equal(mismatched.expected_amount, null)
      assert.equal(mismatched.projection_mismatch, null)
    } finally {
      await ctx.rows('UPDATE payment_records SET cash_projection=? WHERE id=?', [JSON.stringify(saved.cash_projection), purchase.apId])
    }
    assert.equal(await read(), undefined)
    const { cash_execution_basis: evidence } = await ctx.one(
      'SELECT cash_execution_basis FROM purchase_returns WHERE id=?', [pr.id])
    try {
      await ctx.rows(`UPDATE purchase_returns SET cash_execution_basis=
        JSON_SET(cash_execution_basis,'$.priorReservations',JSON_ARRAY(NULL)) WHERE id=?`, [pr.id])
      const damaged = await read()
      assert.equal(damaged?.review_reason, 'return_basis')
      assert.equal(damaged.expected_amount, null)
    } finally {
      await ctx.rows('UPDATE purchase_returns SET cash_execution_basis=? WHERE id=?', [JSON.stringify(evidence), pr.id])
    }
    assert.equal(await read(), undefined)
    const full = await release(s)
    assert.deepEqual([full.executedQuantity, full.releasedQuantity], [2, 0])
    budget(await sourceView(s.id), { availableQuantity: 2, actualExecutedQuantity: 2, releasedQuantity: 0 })
    assert.equal((await linkFor(s.id)).state, 'TERMINATED', 'R0仍是已终结冻结')
    const cancelFacts = async () => ({ head: await ctx.one('SELECT * FROM purchase_returns WHERE id=?', [pr.id]),
      tasks: await ctx.rows("SELECT * FROM warehouse_tasks WHERE task_type='purchase_return' AND return_id=? ORDER BY id", [pr.id]),
      link: await linkFor(s.id), source: await sourceView(s.id), stock: await ctx.stock(purchase.product.id), money: await funds(purchase),
      logs: await ctx.rows("SELECT * FROM inventory_logs WHERE ref_type='warehouse_task' AND ref_id=? ORDER BY id", [task.id]) })
    const beforeCancel = await cancelFacts()
    rejected(await ctx.post(`/returns/purchase/${pr.id}/cancel`, {}), 400, null, '已退货的单据不能取消')
    assert.deepEqual(await cancelFacts(), beforeCancel, '已实发PR取消拒绝不得改原单、任务、冻结来源、库存、日志或资金')
    const s2 = await source(purchase.product, 2, 3), stopped = await ctx.returnPurchase(purchase, 1, { disposalSource: await reference(s2) })
    await ctx.ok('POST', `/returns/purchase/${stopped.id}/cancel`, {})
    const zero = await release(s2)
    assert.deepEqual([zero.executedQuantity, zero.releasedQuantity], [0, 1])
    budget(await sourceView(s2.id), { availableQuantity: 3, actualExecutedQuantity: 0 })
    assert.deepEqual(await ctx.rows('SELECT id FROM finance_account_transactions WHERE account_id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id]), beforeCash)
  })

  await t.test('H普通报废：取消解除与重新审批执行，不把批准当E', async () => {
    const purchase = await ctx.purchase({ quantity: 8 }), s = await source(purchase.product, 3, 5)
    const create = async quantity => {
      const made = await ctx.ok('POST', '/disposals', { warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name,
        disposalSource: await reference(s), items: [{ productId: purchase.product.id, quantity, disposeType: 3 }] })
      ctx.remember('disposals', made.id); return made
    }
    const stopped = await create(2)
    await ctx.ok('POST', `/disposals/${stopped.id}/cancel`, {})
    const cancelled = await release(s)
    assert.deepEqual([cancelled.executedQuantity, cancelled.releasedQuantity], [0, 2])
    budget(await sourceView(s.id), { availableQuantity: 5, actualExecutedQuantity: 0 })
    const active = await create(3)
    await ctx.ok('POST', `/disposals/${active.id}/submit`, {})
    rejected(await ctx.post(`/disposals/${active.id}/approve`, {}), 403)
    await ctx.ok('POST', `/disposals/${active.id}/approve`, {}, { user: 'approver' })
    budget(await sourceView(s.id), { actualExecutedQuantity: 0, availableQuantity: 2 })
    assert.equal(await ctx.stock(purchase.product.id), 8)
    const scan = await disposalScan(active.id, purchase, 3)
    const route = `/disposals/${active.id}/dispose`, key = randomUUID()
    rejected(await ctx.post(route, scan), 403, 'WAREHOUSE_OPERATOR_REQUIRED')
    const disposed = await ctx.ok('POST', route, scan, { user: 'operator', key })
    assert.deepEqual(await ctx.ok('POST', route, scan, { user: 'operator', key }), disposed)
    const scanned = await ctx.rows('SELECT disposal_item_id, container_id, qty, scanned_by, device_id FROM inventory_disposal_scans WHERE disposal_id=?', [active.id])
    assert.deepEqual(scanned.map(row => [Number(row.disposal_item_id), Number(row.container_id), Number(row.qty), Number(row.scanned_by), Number(row.device_id)]),
      [[scan.scans[0].itemId, scan.scans[0].containerId, 3, ctx.users.operator.id, ctx.deviceId]], '[BUSINESS] 原键重放仅留一次实际容器和作业员的扫码记录')
    assert.equal(await ctx.stock(purchase.product.id), 5)
    const scrap = await ctx.rows('SELECT quantity FROM disposal_scrapped WHERE disposal_id=?', [active.id])
    assert.equal(scrap.length, 1); assert.equal(Number(scrap[0].quantity), 3)
    const executed = await release(s)
    assert.deepEqual([executed.executedQuantity, executed.releasedQuantity], [3, 0])
    budget(await sourceView(s.id), { availableQuantity: 2, actualExecutedQuantity: 3 })
  })

  await t.test('H旧批准mixed整单：逐原行签认不可变意图，mixed3重走新草稿审批', async () => {
    const purchase = await ctx.purchase(), product = purchase.product
    // This is a historical evidence fixture, never a simulated new approval/execution.
    const [inserted] = await ctx.pool.query(`INSERT INTO inventory_disposal_orders(disposal_no,warehouse_id,warehouse_name,status,total_value,operator_id,operator_name,approved_by,approved_by_name,approved_at)
      VALUES (?,?,?,3,42.7500,?,?,?,?,?)`, [`${ctx.mark}-LEGACY`, ctx.warehouse.id, ctx.warehouse.name, ctx.users.creator.id, ctx.users.creator.username, ctx.users.approver.id, ctx.users.approver.username, '2026-09-01 10:00:00'])
    const id = ctx.remember('disposals', inserted.insertId)
    await ctx.pool.query('INSERT INTO inventory_disposal_items(disposal_id,product_id,product_code,product_name,unit,quantity,unit_value,dispose_type) VALUES ?',
      [[1, 2, 3].map((type, index) => [id, product.id, product.code, `${product.name}-历史行${index}`, product.unit, [2, 3, 1][index], '7.1250', type])])
    const before = { head: await ctx.one('SELECT * FROM inventory_disposal_orders WHERE id=?', [id]), items: await ctx.rows('SELECT * FROM inventory_disposal_items WHERE disposal_id=? ORDER BY id', [id]) }
    const physical = await ctx.stock(product.id), fundsBefore = await ctx.rows('SELECT id FROM finance_account_transactions WHERE account_id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id])
    const preview = await ctx.ok('GET', `/disposals/${id}/conversion-snapshot`)
    assert.equal(preview.snapshot.items.length, 3)
    const key = randomUUID(), body = { operationUuid: randomUUID(), snapshotFingerprint: preview.snapshotFingerprint, reason: '验收合成：整单原批准mixed1/2/3仅签认处理意图' }
    rejected(await ctx.post(`/disposals/${id}/sign-conversion`, body, { key }), 403, 'SELF_APPROVAL_DENIED')
    const ack = await ctx.ok('POST', `/disposals/${id}/sign-conversion`, body, { key, user: 'approver' })
    assert.equal(ack.sources.length, 3)
    assert.deepEqual(ack.sources.map(row => [row.legacyItemId, row.handlingType, row.quantity, row.revision]), before.items.map(row => [Number(row.id), Number(row.dispose_type), Number(row.quantity), 1]))
    for (const s of ack.sources) ctx.remember('sources', s.sourceId)
    assert.deepEqual(await ctx.one('SELECT * FROM inventory_disposal_orders WHERE id=?', [id]), before.head)
    assert.deepEqual(await ctx.rows('SELECT * FROM inventory_disposal_items WHERE disposal_id=? ORDER BY id', [id]), before.items)
    assert.equal(await ctx.stock(product.id), physical)
    assert.deepEqual(await ctx.rows('SELECT id FROM finance_account_transactions WHERE account_id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id]), fundsBefore)
    assert.equal((await ctx.rows("SELECT id FROM inventory_logs WHERE ref_type='disposal' AND ref_id=?", [id])).length, 0)
    assert.deepEqual(await ctx.ok('POST', `/disposals/${id}/sign-conversion`, body, { key, user: 'approver' }), ack)
    rejected(await ctx.post(`/disposals/${id}/sign-conversion`, { ...body, operationUuid: randomUUID() }, { user: 'approver' }), 409, 'DISPOSAL_ALREADY_CONVERTED')
    rejected(await ctx.post(`/disposals/${id}/dispose`, await disposalScan(id, purchase, 1), { user: 'operator' }), 409, 'DISPOSAL_ALREADY_CONVERTED')
    const scrapSource = ack.sources.find(row => row.handlingType === 3), s = { ...scrapSource, id: scrapSource.sourceId }
    const fresh = await ctx.ok('POST', '/disposals', { warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name,
      disposalSource: await reference(s), items: [{ productId: product.id, quantity: 1, disposeType: 3 }] })
    ctx.remember('disposals', fresh.id)
    assert.equal(Number((await ctx.one('SELECT status FROM inventory_disposal_orders WHERE id=?', [fresh.id])).status), 1)
    const draftFacts = async () => ({ head: await ctx.one('SELECT * FROM inventory_disposal_orders WHERE id=?', [fresh.id]),
      items: await ctx.rows('SELECT * FROM inventory_disposal_items WHERE disposal_id=? ORDER BY id', [fresh.id]),
      containers: await ctx.rows('SELECT * FROM inventory_containers WHERE product_id=? AND warehouse_id=? ORDER BY id', [product.id, ctx.warehouse.id]),
      source: await sourceView(s.id), stock: await ctx.stock(product.id), money: await funds(purchase),
      logs: await ctx.rows("SELECT * FROM inventory_logs WHERE ref_type='disposal' AND ref_id=? ORDER BY id", [fresh.id]),
      scrap: await ctx.rows('SELECT * FROM disposal_scrapped WHERE disposal_id=? ORDER BY id', [fresh.id]),
      operations: await ctx.rows("SELECT * FROM operation_requests WHERE resource_type='inventory_disposal' AND resource_id=? ORDER BY id", [fresh.id]) })
    const beforeDraft = await draftFacts()
    const freshScan = await disposalScan(fresh.id, purchase, 1)
    rejected(await ctx.post(`/disposals/${fresh.id}/dispose`, freshScan, { user: 'operator' }), 400, null, '处置单尚未提交')
    assert.deepEqual(await draftFacts(), beforeDraft, '未提交mixed3新草稿拒绝执行不得产生扣库、报废日志、操作回执或资金')
    await ctx.ok('POST', `/disposals/${fresh.id}/submit`, {})
    await ctx.ok('POST', `/disposals/${fresh.id}/approve`, {}, { user: 'approver' })
    await ctx.ok('POST', `/disposals/${fresh.id}/dispose`, freshScan, { user: 'operator' })
    const final = await release(s, { user: 'approver' })
    assert.deepEqual([final.executedQuantity, final.releasedQuantity], [1, 0])
    const original = await handlingOwn(body.operationUuid, `disposal.handling.legacy.convert.${id}`, key, null, 'approver')
    assert.equal(original.status, 'success'); assert.deepEqual(original.data, ack, '签认原ACK仍是revision1全行')
  })

  await t.test('F准确原付款：部分分位回款、AP/资金/对账/往来/凭证及实物退货无二次现金', async () => {
    const purchase = await ctx.purchase({ packages: [4, 6] }), st = await statement(purchase)
    const firstReceipt = await pay(purchase, 60, { statementId: st.id }), receipt = await pay(purchase, 40, { receipt: true, statementId: st.id })
    const pr = await ctx.returnPurchase(purchase, 4), original = await originalPayments(purchase)
    assert.equal(original.entries.length, 2); assert.equal(original.outputs.length, 2)
    // The wrong entry is a real positive payment/OUT from another real received PO.
    const otherPurchase = await ctx.purchase({ supplier: ctx.cashSupplier }), otherEntry = await pay(otherPurchase, 100, { receipt: false })
    assert.notEqual(Number(otherEntry.record_id), purchase.apId)
    const otherOriginal = await originalPayments(otherPurchase)
    assert.equal(otherOriginal.entries.length, 1); assert.equal(otherOriginal.outputs.length, 1)
    const unrelated = { operationUuid: randomUUID(), purchaseReturnId: pr.id, incomeAccountId: ctx.income.id,
      refundDate: ctx.today, amount: '1.0000', allocations: [{ entryId: Number(otherEntry.id), amount: '1.0000' }] }
    const bothBefore = [await funds(purchase), await funds(otherPurchase)]
    const cashBefore = await ctx.rows('SELECT * FROM finance_accounts WHERE id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id])
    const transactionsBefore = await ctx.rows('SELECT * FROM finance_account_transactions WHERE account_id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id])
    // Current source.payments rejects an entry outside this AP before assertBudget.
    rejected(await ctx.post('/supplier-refunds', unrelated), 409, 'SUPPLIER_REFUND_SOURCE_INVALID')
    assert.equal((await ctx.rows('SELECT id FROM supplier_refund_orders WHERE purchase_return_id=?', [pr.id])).length, 0)
    assert.equal((await ctx.rows('SELECT id FROM supplier_refund_allocations WHERE purchase_return_id=? OR entry_id=?', [pr.id, otherEntry.id])).length, 0)
    assert.equal((await ctx.rows('SELECT operation_uuid FROM supplier_refund_operations WHERE operation_uuid=?', [unrelated.operationUuid])).length, 0)
    assert.deepEqual([await funds(purchase), await funds(otherPurchase)], bothBefore)
    assert.deepEqual(await ctx.rows('SELECT * FROM finance_accounts WHERE id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id]), cashBefore)
    assert.deepEqual(await ctx.rows('SELECT * FROM finance_account_transactions WHERE account_id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id]), transactionsBefore)
    assert.deepEqual(await originalPayments(purchase), original)
    assert.deepEqual(await originalPayments(otherPurchase), otherOriginal)
    const read = await ctx.ok('GET', `/supplier-refunds/source?purchaseReturnId=${pr.id}`)
    assert.deepEqual([read.purchaseOrderId, read.purchaseReturnId, read.paymentRecordId, read.grossAmount, read.currentPaidAmount, read.availableAmount], [purchase.id, pr.id, purchase.apId, '40.0000', '100.0000', '40.0000'])
    const firstProof = read.entries.find(row => row.entryId === Number(firstReceipt.id)), receiptProof = read.entries.find(row => row.entryId === Number(receipt.id))
    assert.equal(firstProof.receiptId, Number(firstReceipt.receipt_id))
    assert.equal(Number(firstProof.out.bizId), Number(firstReceipt.receipt_id))
    assert.equal(receiptProof.receiptId, Number(receipt.receipt_id))
    assert.equal(receiptProof.entryAccountId, null)
    assert.equal(receiptProof.out.bizNo, original.receipts.find(row => Number(row.id) === Number(receipt.receipt_id)).receipt_no)
    assert.equal(Number(receiptProof.out.bizId), Number(receipt.receipt_id))
    const rf = await refund(pr, firstReceipt, '30.1200')
    await checkRefundListStage(rf, 1)
    const before = await funds(purchase)
    await confirmRefund(rf)
    await checkRefundListStage(rf, 2)
    assert.deepEqual(await funds(purchase), before, '确认只占额度，不收钱')
    rejected(await ctx.post(`/returns/purchase/${pr.id}/confirm`, {}, { user: 'approver' }), 409, 'SUPPLIER_REFUND_PENDING')
    const got = await receive(rf)
    await checkRefundListStage(rf, 3)
    for (const query of ['status=0', 'status=5', 'status=2&status=3']) {
      rejected(await ctx.get('/supplier-refunds?' + query), 400, 'SUPPLIER_REFUND_INPUT_INVALID')
    }
    const hidden = must(await ctx.get('/supplier-refunds?status=3', { user: 'scoped' }))
    assert.deepEqual([hidden.total, hidden.list], [0, []])
    rejected(await ctx.get('/supplier-refunds?status=3', { user: 'denied' }), 403, 'SUPPLIER_REFUND_AUTH_DENIED')
    const after = await assertReceived(purchase, rf, got, before, original)
    assert.equal(after.ap.paid_amount, '69.8800')
    assert.equal(after.ap.balance, '30.1200')
    await assertVoucher(rf, got, '30.12')
    const storedStatement = await ctx.one('SELECT total_amount,settled_amount,balance FROM reconciliation_statements WHERE id=?', [st.id])
    assert.deepEqual(storedStatement, { total_amount: '100.0000', settled_amount: '69.8800', balance: '30.1200' })
    const statementRead = await ctx.ok('GET', `/payments/statements/${st.id}`)
    assert.equal(text4(statementRead.settledAmount), '69.8800')
    const ledger = await ctx.ok('GET', `/payments/party-ledger?type=1&partyId=${ctx.supplier.id}&pageSize=100`)
    const event = ledger.list.find(row => row.documentNo === rf.refundNo && row.eventType === 'SUPPLIER_REFUND_IN')
    assert.ok(event); assert.equal(text4(event.increase), '30.1200')
    const stable = await funds(purchase)
    assert.deepEqual(await ctx.ok('POST', `/supplier-refunds/${rf.id}/receive`, got.body, { key: got.key }), got.ack)
    assert.deepEqual(await funds(purchase), stable)
    // New writes obey a freshly revoked permission; authenticated exact owned ACK still recovers.
    await ctx.pool.query('DELETE FROM sys_role_permissions WHERE role_id=? AND permission=?', [ctx.users.creator.roleId, P.SUPPLIER_REFUND_RECEIVE])
    try {
      const own = await refundOwn(got.body.operationUuid, `supplier.refund.receive.${rf.id}`, got.key)
      assert.deepEqual(own.data, got.ack)
      rejected(await ctx.post(`/supplier-refunds/${rf.id}/receive`, { operationUuid: randomUUID() }), 403, 'PERMISSION_DENIED')
    } finally { await ctx.pool.query('INSERT INTO sys_role_permissions(role_id,permission) VALUES (?,?)', [ctx.users.creator.roleId, P.SUPPLIER_REFUND_RECEIVE]) }
    const cancelUuid = randomUUID()
    const receivedFacts = async () => ({ head: await ctx.one('SELECT * FROM supplier_refund_orders WHERE id=?', [rf.id]),
      allocations: await ctx.rows('SELECT * FROM supplier_refund_allocations WHERE refund_id=? ORDER BY id', [rf.id]), money: await funds(purchase),
      original: await originalPayments(purchase), accounts: await ctx.rows('SELECT * FROM finance_accounts WHERE id IN (?,?) ORDER BY id', [ctx.payer.id, ctx.income.id]),
      events: await ctx.rows('SELECT * FROM payment_record_events WHERE payment_record_id=? ORDER BY id', [purchase.apId]),
      operation: await ctx.rows('SELECT * FROM supplier_refund_operations WHERE operation_uuid=?', [cancelUuid]) })
    const beforeReceivedCancel = await receivedFacts()
    rejected(await ctx.post(`/supplier-refunds/${rf.id}/cancel`, { operationUuid: cancelUuid }), 400, null, '已收退款不能取消，请财务核对')
    assert.deepEqual(await receivedFacts(), beforeReceivedCancel, '已收RF取消拒绝必须保原RF/分配/原付款、AP/资金和事件，不能留下取消回执')
    const remainder = await refund(pr, receipt, '9.8800'), beforeRest = await funds(purchase)
    await confirmRefund(remainder)
    const second = await receive(remainder)
    await assertReceived(purchase, remainder, second, beforeRest, original)
    await assertVoucher(remainder, second, '9.88')
    assert.equal((await funds(purchase)).ap.paid_amount, '60.0000')
    const fundsBeforeShip = await funds(purchase)
    await ctx.ok('POST', `/returns/purchase/${pr.id}/confirm`, {}, { user: 'approver' })
    const wt = await ctx.one("SELECT id FROM warehouse_tasks WHERE task_type='purchase_return' AND return_id=?", [pr.id])
    await ctx.shipTask(Number(wt.id), purchase.containers[0])
    assert.equal(await ctx.stock(purchase.product.id), 6)
    const afterShip = await funds(purchase)
    assert.equal(afterShip.ap.total_amount, '60.0000')
    assert.equal(afterShip.ap.paid_amount, '60.0000')
    assert.equal(afterShip.ap.balance, '0.0000')
    assert.deepEqual(afterShip.incoming, fundsBeforeShip.incoming)
    assert.deepEqual(afterShip.account, fundsBeforeShip.account, '实物退货不再收一次退款')
    assert.deepEqual((await refundOwn(got.body.operationUuid, `supplier.refund.receive.${rf.id}`, got.key)).data, got.ack)
    assert.deepEqual(await ctx.ok('POST', `/supplier-refunds/${rf.id}/receive`, got.body, { key: got.key }), got.ack)
    await assertVoucher(rf, got, '30.12')
  })

  await t.test('F现结仍可按单直付并按准确原付款退款', async () => {
    const purchase = await ctx.purchase({ supplier: ctx.cashSupplier })
    assert.equal(Number((await ctx.one('SELECT settlement_type FROM payment_records WHERE id=?', [purchase.apId])).settlement_type), 1)
    const entry = await pay(purchase, 100, { receipt: false })
    const pr = await ctx.returnPurchase(purchase, 1), original = await originalPayments(purchase)
    const source = await ctx.ok('GET', `/supplier-refunds/source?purchaseReturnId=${pr.id}`)
    const proof = source.entries.find(row => row.entryId === Number(entry.id))
    assert.equal(proof.receiptId, null)
    assert.equal(proof.out.bizNo, purchase.orderNo)
    assert.equal(Number(proof.entryAccountId), ctx.payer.id)
    const rf = await refund(pr, entry, '10.0000'), before = await funds(purchase)
    await confirmRefund(rf)
    const got = await receive(rf)
    await assertReceived(purchase, rf, got, before, original)
    await assertVoucher(rf, got, '10.00', undefined, ctx.cashSupplier)
  })

  await t.test('F非分输入：0.0001拒绝且原付款/AP/资金/回执不变，PR取消无现金', async () => {
    const purchase = await ctx.purchase(), entry = await pay(purchase, 100), pr = await ctx.returnPurchase(purchase, 1)
    const original = await originalPayments(purchase), before = await funds(purchase)
    const body = { operationUuid: randomUUID(), purchaseReturnId: pr.id, incomeAccountId: ctx.income.id, refundDate: ctx.today, amount: '0.0001', allocations: [{ entryId: Number(entry.id), amount: '0.0001' }] }, key = randomUUID()
    rejected(await ctx.post('/supplier-refunds', body, { key }), 400, 'CASH_PRECISION_INVALID')
    assert.deepEqual(await funds(purchase), before)
    assert.deepEqual(await originalPayments(purchase), original)
    assert.equal((await refundOwn(body.operationUuid, 'supplier.refund.create', key)).status, 'not_found')
    assert.equal((await ctx.rows('SELECT operation_uuid FROM supplier_refund_operations WHERE operation_uuid=?', [body.operationUuid])).length, 0)
    assert.equal((await ctx.rows('SELECT id FROM supplier_refund_orders WHERE created_operation_uuid=?', [body.operationUuid])).length, 0)
    await ctx.ok('POST', `/returns/purchase/${pr.id}/cancel`, {})
    assert.equal(Number((await ctx.one('SELECT status FROM purchase_returns WHERE id=?', [pr.id])).status), 4)
    assert.deepEqual(await funds(purchase), before)
    assert.deepEqual(await originalPayments(purchase), original)
  })

  await t.test('F并发预算与同原键回款：两个超合计草稿最多确认一个，取消释放后只收一次', async () => {
    const purchase = await ctx.purchase(), entry = await pay(purchase, 100), pr = await ctx.returnPurchase(purchase, 4)
    const a = await refund(pr, entry, '30.0000'), b = await refund(pr, entry, '30.0000')
    const attempts = [a, b].map(rf => ({ rf, body: { operationUuid: randomUUID() }, key: randomUUID() }))
    const responses = await Promise.all(attempts.map(({ rf, body, key }) => ctx.post(`/supplier-refunds/${rf.id}/confirm`, body, { key, user: 'approver' })))
    assert.deepEqual(responses.map(row => row.status).sort(), [200, 409])
    const winnerIndex = responses.findIndex(row => row.status === 200), loserIndex = 1 - winnerIndex
    rejected(responses[loserIndex], 409, 'SUPPLIER_REFUND_BUDGET_EXCEEDED')
    const winner = attempts[winnerIndex].rf, loser = attempts[loserIndex].rf
    const current = await ctx.one("SELECT SUM(CASE WHEN budget_state='reserved' THEN amount ELSE 0 END) AS reserved FROM supplier_refund_allocations WHERE purchase_return_id=?", [pr.id])
    assert.equal(current.reserved, '30.0000')
    assert.equal((await funds(purchase)).incoming.length, 0)
    await ctx.ok('POST', `/supplier-refunds/${winner.id}/cancel`, { operationUuid: randomUUID() })
    await checkRefundListStage(winner, 4)
    assert.equal((await ctx.one('SELECT budget_state FROM supplier_refund_allocations WHERE refund_id=?', [winner.id])).budget_state, 'released')
    await ctx.ok('POST', `/supplier-refunds/${loser.id}/confirm`, attempts[loserIndex].body, { key: attempts[loserIndex].key, user: 'approver' })
    const body = { operationUuid: randomUUID() }, key = randomUUID(), before = await funds(purchase), original = await originalPayments(purchase)
    const receives = await Promise.all([ctx.post(`/supplier-refunds/${loser.id}/receive`, body, { key }), ctx.post(`/supplier-refunds/${loser.id}/receive`, body, { key })])
    const ack = must(receives[0]); assert.deepEqual(must(receives[1]), ack)
    await assertReceived(purchase, loser, { ack, body, key }, before, original)
    assert.equal((await funds(purchase)).incoming.length, 1)
    assert.equal((await ctx.rows('SELECT operation_uuid FROM supplier_refund_operations WHERE operation_uuid=?', [body.operationUuid])).length, 1)
    await assertVoucher(loser, { ack }, '30.00')
    const tooMuch = { operationUuid: randomUUID(), purchaseReturnId: pr.id, incomeAccountId: ctx.income.id, refundDate: ctx.today, amount: '10.0100', allocations: [{ entryId: Number(entry.id), amount: '10.0100' }] }
    const stable = await funds(purchase)
    rejected(await ctx.post('/supplier-refunds', tooMuch), 409, 'SUPPLIER_REFUND_BUDGET_EXCEEDED')
    assert.equal((await ctx.rows('SELECT operation_uuid FROM supplier_refund_operations WHERE operation_uuid=?', [tooMuch.operationUuid])).length, 0)
    assert.deepEqual(await funds(purchase), stable)
    rejected(await ctx.get(`/supplier-refunds/${loser.id}`, { user: 'scoped' }), 403, 'WAREHOUSE_SCOPE_DENIED')
    rejected(await ctx.post('/supplier-refunds', { ...tooMuch, operationUuid: randomUUID(), amount: '1.0000', allocations: [{ entryId: Number(entry.id), amount: '1.0000' }] }, { user: 'denied' }), 403, 'PERMISSION_DENIED')
  })

  await t.test('H/F输入、仓范围及会计汇总仍由真实路由与事实权威核对', async () => {
    const product = await ctx.product()
    const body = { intentUuid: randomUUID(), operationUuid: randomUUID(), productId: product.id, warehouseId: ctx.warehouse.id, unit: product.unit, handlingType: 1, quantity: 2.001 }
    rejected(await ctx.post('/disposals/handling-sources', body), 400)
    assert.equal((await ctx.rows('SELECT id FROM disposal_handling_operations WHERE operation_uuid=?', [body.operationUuid])).length, 0)
    rejected(await ctx.post('/disposals/handling-sources', { ...body, quantity: 2, operationUuid: randomUUID() }, { user: 'denied' }), 403, 'PERMISSION_DENIED')
    rejected(await ctx.post('/disposals/handling-sources', { ...body, quantity: 2, operationUuid: randomUUID() }, { user: 'scoped' }), 403, 'WAREHOUSE_SCOPE_DENIED')
    assert.equal((await ctx.rows('SELECT id FROM disposal_handling_sources WHERE product_id=?', [product.id])).length, 0)
    const balance = await ctx.one(`SELECT a.current_balance,a.opening_balance,COALESCE(SUM(CASE WHEN t.direction=1 THEN t.amount ELSE -t.amount END),0) AS delta
      FROM finance_accounts a LEFT JOIN finance_account_transactions t ON t.account_id=a.id WHERE a.id=? GROUP BY a.id`, [ctx.income.id])
    assert.equal(units4(balance.current_balance), units4(balance.opening_balance) + units4(balance.delta))
  })

  await t.test('分批首发 6，改单将余 4 减为 3，不能再占首批 6 件，完结后 8 件可供另单', async () => {
    const { product, containers } = await ctx.purchase({ quantity: 17, packages: [6, 3, 8] })
    const create = async qty => {
      const sale = await ctx.ok('POST', '/sale', ctx.saleBody(product, qty))
      ctx.remember('sales', sale.id)
      return sale.id
    }
    const id = await create(10)
    const path = '/sale/' + id
    const line = await ctx.one('SELECT id FROM sale_order_items WHERE order_id=?', [id])
    const dispatch = async qty => {
      await ctx.ok('POST', path + '/ship', { items: [{ id: Number(line.id), qty }] })
      return Number((await ctx.one('SELECT task_id FROM sale_orders WHERE id=?', [id])).task_id)
    }
    await ctx.ok('POST', path + '/reserve', {})
    const firstTaskId = await dispatch(6)
    const targetTaskId = await dispatch(4)
    const adjustPath = path + '/adjustment-requests'
    const change = qty => ctx.saleBody(product, qty, { targetTaskId, changeReason: '调整未发任务数量' })
    const report = request => ctx.ok('POST', '/warehouse-tasks/adjustment-requests/' + request + '/report-intercept',
      { interceptable: true }, { user: 'operator' })
    const priceCheck = change(3)
    priceCheck.items[0].unitPrice = 9.98
    const priceRequest = await ctx.ok('POST', adjustPath, priceCheck)
    assert.equal(priceRequest.diffSnapshot.newTotal, 89.82)
    await ctx.ok('POST', adjustPath + '/' + priceRequest.id + '/cancel', {})
    // 首发前允许申请加一件，另一任务随后先出库，确认时必须重新核对。
    const { id: beforeShip } = await ctx.ok('POST', adjustPath, change(5))
    await report(beforeShip)
    await ctx.shipTask(firstTaskId, containers[0])
    const frozen = () => ctx.one('SELECT * FROM sale_ordinary_return_bases WHERE order_id=?', [id])
    const original = await frozen()
    const getTask = () => ctx.one('SELECT status, adjustment_requested_at FROM warehouse_tasks WHERE id=?', [targetTaskId])
    const waiting = await getTask()
    assert.ok(waiting.adjustment_requested_at)
    rejected(await ctx.post(adjustPath + '/' + beforeShip + '/confirm', {}), 409, 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT')
    assert.deepEqual(await getTask(), waiting)
    await ctx.ok('POST', adjustPath + '/' + beforeShip + '/cancel', {})
    const reprice = change(3)
    reprice.items[0].unitPrice = 19
    for (const rejectedChange of [change(5), reprice]) {
      rejected(await ctx.post(adjustPath, rejectedChange), 409, 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT')
      assert.equal((await getTask()).adjustment_requested_at, null)
      assert.equal(Number((await ctx.one('SELECT COUNT(*) AS n FROM sale_order_adjustment_requests WHERE sale_order_id=?', [id])).n), 2)
    }
    for (const qty of [3, 4, 3]) {
      const { id: request } = await ctx.ok('POST', adjustPath, change(qty))
      await report(request)
      await ctx.ok('POST', adjustPath + '/' + request + '/confirm', {})
    }
    assert.deepEqual(await frozen(), original)
    const ledger = async () => Number((await ctx.one(
      "SELECT COALESCE(SUM(qty),0) AS held FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=? AND status=1", [id])).held)
    const [item] = (await ctx.ok('GET', path + '/reserve-preview')).items
    assert.deepEqual([item.quantity, item.reservedQty, item.remainToReserve, await ledger()], [9, 9, 0, 3])
    rejected(await ctx.post(path + '/reserve', { items: [{ id: Number(line.id), qty: 6 }] }), 400)
    assert.equal(await ledger(), 3)
    await ctx.shipTask(targetTaskId, containers[1])
    const final = await ctx.one('SELECT quantity,shipped_qty,reserved_qty FROM sale_order_items WHERE id=?', [line.id])
    assert.deepEqual([Number(final.quantity), Number(final.shipped_qty), Number(final.reserved_qty)], [9, 9, 9])
    assert.equal(await ledger(), 0)
    assert.equal(await ctx.stock(product.id), 8)
    const other = await create(8)
    await ctx.ok('POST', '/sale/' + other + '/reserve', {})
    assert.equal(Number((await ctx.one('SELECT reserved_qty FROM sale_order_items WHERE order_id=?', [other])).reserved_qty), 8)
  })
})

test('采购冻结依据不完整时拒绝新增退货和退款，不改变在库、应付或资金', async t => {
  const originalFor = p => ctx.one('SELECT cash_basis,total_amount FROM purchase_orders WHERE id=?', [p.id])
  const restore = (p, old) => ctx.rows('UPDATE purchase_orders SET cash_basis=?,total_amount=? WHERE id=?',
    [JSON.stringify(old.cash_basis), old.total_amount, p.id])
  const brokenTotal = p => ctx.rows('UPDATE purchase_orders SET total_amount=total_amount+0.01 WHERE id=?', [p.id])
  const state = async p => ({
    stock: await ctx.stock(p.product.id), funds: await funds(p),
    returns: await ctx.rows('SELECT id,status,total_amount FROM purchase_returns WHERE purchase_order_id=? ORDER BY id', [p.id]),
    tasks: await ctx.rows(`SELECT t.id,t.status FROM warehouse_tasks t JOIN purchase_returns r ON r.id=t.return_id
      WHERE t.task_type='purchase_return' AND r.purchase_order_id=? ORDER BY t.id`, [p.id]),
  })
  await t.test('采购单有 JSON 空值时不走旧单路径', async () => {
    const p = await ctx.purchase(), old = await originalFor(p), before = await state(p)
    try {
      await ctx.rows("UPDATE purchase_orders SET cash_basis='null' WHERE id=?", [p.id])
      rejected(await ctx.post('/returns/purchase', ctx.prBody(p, 1)), 409, 'PURCHASE_CASH_BASIS_REQUIRED')
      assert.deepEqual(await state(p), before)
    } finally { await restore(p, old) }
    await ctx.returnPurchase(p, 1)
  })
  await t.test('审批时核对当前原单金额，修复前不生成出库任务', async () => {
    const p = await ctx.purchase(), pr = await ctx.returnPurchase(p, 1)
    const old = await originalFor(p), before = await state(p)
    const path = '/returns/purchase/' + pr.id + '/confirm', options = { user: 'approver', key: randomUUID() }
    try {
      await brokenTotal(p)
      rejected(await ctx.post(path, {}, options), 409, 'PURCHASE_CASH_BASIS_REQUIRED')
      assert.deepEqual(await state(p), before)
    } finally { await restore(p, old) }
    await ctx.ok('POST', path, {}, options)
    assert.equal((await state(p)).tasks.length, 1)
  })
  await t.test('新退款须核原采购，复原原键可办，已成功的原结果仍能回查', async () => {
    const p = await ctx.purchase({ supplier: ctx.cashSupplier })
    const entry = await pay(p, 100, { receipt: false }), pr = await ctx.returnPurchase(p, 1)
    const old = await originalFor(p), before = await state(p), key = randomUUID()
    const body = { operationUuid: randomUUID(), purchaseReturnId: pr.id, incomeAccountId: ctx.income.id,
      refundDate: ctx.today, amount: '10.00', allocations: [{ entryId: Number(entry.id), amount: '10.00' }] }
    const result = () => refundOwn(body.operationUuid, 'supplier.refund.create', key)
    try {
      await brokenTotal(p)
      rejected(await ctx.post('/supplier-refunds', body, { key }), 409, 'PURCHASE_CASH_BASIS_REQUIRED')
      assert.deepEqual(await state(p), before)
      assert.equal((await result()).status, 'not_found')
      assert.equal((await ctx.rows('SELECT id FROM supplier_refund_orders WHERE created_operation_uuid=?', [body.operationUuid])).length, 0)
    } finally { await restore(p, old) }
    const ack = await ctx.ok('POST', '/supplier-refunds', body, { key })
    ctx.remember('refunds', ack.id)
    try {
      await brokenTotal(p)
      assert.deepEqual((await result()).data, ack)
      assert.deepEqual(await ctx.ok('POST', '/supplier-refunds', body, { key }), ack)
      assert.deepEqual(await state(p), before)
    } finally { await restore(p, old) }
    const original = await originalPayments(p)
    for (const [action, user, target] of [['confirm', 'approver', 2], ['receive', 'creator', 3]]) {
      const route = '/supplier-refunds/' + ack.id + '/' + action
      const request = { operationUuid: randomUUID() }, options = { key: randomUUID(), user }
      const status = async () => Number((await ctx.one('SELECT status FROM supplier_refund_orders WHERE id=?', [ack.id])).status)
      try {
        await brokenTotal(p)
        rejected(await ctx.post(route, request, options), 409, 'PURCHASE_CASH_BASIS_REQUIRED')
        assert.equal(await status(), target - 1)
        assert.deepEqual(await state(p), before)
      } finally { await restore(p, old) }
      const completed = await ctx.ok('POST', route, request, options)
      assert.equal(completed.status, target)
      const accepted = await state(p)
      try {
        await brokenTotal(p)
        assert.deepEqual(await ctx.ok('POST', route, request, options), completed)
        assert.deepEqual(await state(p), accepted)
      } finally { await restore(p, old) }
      if (action === 'receive') {
        await assertReceived(p, { ...ack, body }, { ack: completed }, before.funds, original)
      }
    }
  })
})

test('出库按明细的扫码容器计价，每箱凭据对不上不能扣库存', async t => {
  const prepare = async split => {
    const purchase = await ctx.purchase({ quantity: 3, packages: [2,1] })
    const { product, containers } = purchase
    const [older, newer] = containers
    const common = { productId: product.id, productCode: product.code, productName: product.name, unit: product.unit }
    const pr = await ctx.returnPurchase(purchase, 3, split ? {
      purchaseOrderId: undefined, purchaseOrderNo: undefined,
      items: [{ ...common, quantity: 1, unitPrice: 7 }, { ...common, quantity: 2, unitPrice: 11 }],
    } : {})
    await ctx.ok('POST', '/returns/purchase/' + pr.id + '/confirm', {}, { user: 'approver' })
    const taskId = Number((await ctx.one("SELECT id FROM warehouse_tasks WHERE task_type='purchase_return' AND return_id=?", [pr.id])).id)
    const rows = await ctx.rows('SELECT id, required_qty FROM warehouse_task_items WHERE task_id=? ORDER BY id', [taskId])
    assert.deepEqual(rows.map(r => Number(r.required_qty)), split ? [1,2] : [3])
    for (const [box, qty] of [[newer,1],[older,2]]) {
      await ctx.ok('POST', '/scan-logs', { taskId, itemId: Number(rows[split ? qty - 1 : 0].id), containerId: box.containerId,
        barcode: box.containerCode, productId: product.id, qty, scanMode: '整件' }, { user: 'operator' })
    }
    await ctx.ok('PUT', '/warehouse-tasks/' + taskId + '/ready', {}, { user: 'operator' })
    for (const [i, box] of containers.entries()) {
      const result = await ctx.ok('POST', '/warehouse-tasks/' + taskId + '/verify-return-barcode', { barcode: box.containerCode }, { user: 'operator' })
      assert.equal(result.allVerified, i === containers.length - 1)
    }
    await ctx.uploadShipPhoto(taskId)
    const logs = async () => (await ctx.rows(`SELECT container_id,quantity,unit_price,before_qty,after_qty FROM inventory_logs
      WHERE ref_type='warehouse_task' AND ref_id=? AND type=2 ORDER BY id`, [taskId]))
      .map(row => [Number(row.container_id),Number(row.quantity),Number(row.unit_price),Number(row.before_qty),Number(row.after_qty)])
    return { purchase, older, newer, pr, taskId, logs }
  }
  await t.test('同商品双行倒序拣货，箱号、原行价格与对应实扣量不串行', async () => {
    const { purchase, older, newer, pr, taskId, logs } = await prepare(true)
    await ctx.finishShip(taskId)
    const moved = await logs()
    console.log('同品多行逐箱流水', { older: older.containerId, newer: newer.containerId, moved })
    assert.deepEqual(moved, [[Number(older.containerId),2,11,3,1],[Number(newer.containerId),1,7,1,0]])
    const head = await ctx.one('SELECT status,total_amount FROM purchase_returns WHERE id=?', [pr.id])
    assert.deepEqual([Number(head.status),Number(head.total_amount)], [3,29])
    assert.equal(await ctx.stock(purchase.product.id), 0)
    // 不改退单、总数量或合计金额，只把逐箱单价从 11、7 改成 10、9。
    const { audit } = require('../backend/scripts/audit-business-consistency.cjs')
    const scan = async () => {
      const db = await ctx.pool.getConnection()
      try {
        const { checks } = await audit(db)
        assert.deepEqual(checks.filter(x => x.error), [])
        const result = checks.find(x => x.id === 'shipped_container_evidence')
        return result.samples.filter(row => Number(row.id) === taskId).map(row => [Number(row.container_id),row.reason])
      } finally { db.release() }
    }
    assert.deepEqual(await scan(), [])
    const updatePrices = (p1,p2) => ctx.pool.query(`UPDATE inventory_logs SET unit_price=IF(container_id=?, ?, ?)
      WHERE ref_type='warehouse_task' AND ref_id=? AND type=2`, [older.containerId,p1,p2,taskId])
    try {
      await updatePrices(10,9)
      assert.equal((await logs()).reduce((sum, row) => sum + row[1]*row[2],0),29)
      const findings = await scan()
      console.log('出库账面总额不变，实际错价箱', findings)
      assert.deepEqual(findings, [[Number(older.containerId),'box_price'],[Number(newer.containerId),'box_price']])
    } finally { await updatePrices(11,7) }
    assert.deepEqual(await scan(), [])
  })
  await t.test('锁箱集合、商品及总量均相同，每箱数量被互换时不允许出库，修正后原键可用', async () => {
    const { purchase, older, newer, pr, taskId, logs } = await prepare(false)
    const path = '/warehouse-tasks/' + taskId + '/ship', key = randomUUID()
    const state = async () => ({
      stock: await ctx.stock(purchase.product.id), logs: await logs(),
      task: await ctx.one('SELECT status FROM warehouse_tasks WHERE id=?', [taskId]),
      head: await ctx.one('SELECT status FROM purchase_returns WHERE id=?', [pr.id]),
      payment: await ctx.one('SELECT * FROM payment_records WHERE id=?', [purchase.apId]),
      boxes: await ctx.rows('SELECT id,remaining_qty,status,locked_by_task_id FROM inventory_containers WHERE product_id=? ORDER BY id', [purchase.product.id]),
    })
    const swap = async () => {
      const [change] = await ctx.pool.query('UPDATE scan_logs SET qty=3-qty WHERE task_id=? AND scan_purpose=1 AND container_id IN (?,?)',
        [taskId,older.containerId,newer.containerId])
      assert.equal(change.affectedRows, 2)
    }
    await swap()
    try {
      const before = await state()
      const response = await ctx.put(path, {}, { user: 'operator', key })
      console.log('每箱拣货量互换出库', response.status)
      rejected(response,409,'SHIP_PICK_EVIDENCE_MISMATCH')
      assert.deepEqual(await state(), before)
    } finally { await swap() }
    await ctx.finishShip(taskId, key)
    assert.deepEqual(await logs(), [[Number(older.containerId),2,10,3,1],[Number(newer.containerId),1,10,1,0]])
  })
})
