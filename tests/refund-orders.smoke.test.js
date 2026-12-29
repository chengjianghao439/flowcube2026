#!/usr/bin/env node
'use strict'

/**
 * 已收款退货退款单回归（P2-6）：专用红冲退款链路。
 *
 * 退款直接动钱（paid_amount 减回 + 负向 payment_entries + 资金账户出账），
 * 错法和库存的「静默出错」同性质。本测试锁死几条违反即事故的口径：
 *
 *   1. 退款金额 ≤ 该销售单已收金额（paid_amount）——超收拒绝（不能退没收到/已退的钱）；
 *   2. 执行退款：paid_amount 减回、payment_entries 落一条负数流水、资金账户出账（OUT/REFUND）；
 *   3. 幂等：已执行的退款单重复执行被 409 拒绝（不重复退钱）；
 *   4. 退款完成后，销售退货链路的负余额守卫可通过（此前被 returns.helpers 卡死）。
 *
 * 运行：node tests/refund-orders.smoke.test.js
 */

const { createLogger, prepareSmokeContext, dbQuery, login, randomRef } = require('./helpers/smokeTestKit')

const money = n => Number(Number(n).toFixed(2))

/** 造销售单 + 已收账款（直接插 payment_records type=2 且 paid_amount>0，模拟已收款） */
async function seedSaleWithPaid(pool, totalAmount, paidAmount) {
  const orderNo = `SO-${randomRef('R').slice(0, 14)}`
  const [r] = await pool.query(
    `INSERT INTO sale_orders (order_no, customer_id, customer_name, warehouse_id, warehouse_name, status, total_amount, operator_id, operator_name)
     VALUES (?, 1, '退款测试客户', 1, '测试仓', 3, ?, 1, '退款测试')`,
    [orderNo, totalAmount],
  )
  const orderId = r.insertId
  await pool.query(
    `INSERT INTO payment_records (type, order_id, order_no, party_name, total_amount, paid_amount, balance, status, confirm_status)
     VALUES (2, ?, ?, '退款测试客户', ?, ?, ?, ?, 1)`,
    [orderId, orderNo, totalAmount, paidAmount, totalAmount - paidAmount, paidAmount >= totalAmount ? 3 : 2],
  )
  const recRows = await dbQuery(pool, 'SELECT id FROM payment_records WHERE order_id=? AND type=2', [orderId])
  return { orderId, orderNo, paymentRecordId: recRows[0].id }
}

async function readPaid(pool, orderId) {
  const rows = await dbQuery(pool, 'SELECT paid_amount, balance, status FROM payment_records WHERE order_id=? AND type=2', [orderId])
  return rows[0] ? { paid: money(rows[0].paid_amount), balance: money(rows[0].balance), status: Number(rows[0].status) } : null
}

/** 同一真实 SELECT 的列表/计数必须保留不限仓、限仓和空范围语义；本段只读取，不造退款。 */
async function scenarioRefundListScope(ctx, log) {
  const svc = require('../backend/src/modules/refunds/refund-orders.service')
  const [warehouses] = await ctx.pool.query('SELECT DISTINCT warehouse_id FROM sale_orders WHERE deleted_at IS NULL ORDER BY warehouse_id LIMIT 1')
  const warehouseId = Number(warehouses[0]?.warehouse_id || 1)
  const [allRows] = await ctx.pool.query('SELECT ro.id, so.warehouse_id FROM refund_orders ro LEFT JOIN sale_orders so ON so.id = ro.sale_order_id WHERE ro.deleted_at IS NULL ORDER BY ro.created_at DESC, ro.id DESC')
  // 独立批读所有保存行；不能将只核头仓的旧期望继续当整单授权事实。
  const [itemRows] = await ctx.pool.query('SELECT ro.id AS refund_id, soi.warehouse_id FROM refund_orders ro JOIN sale_order_items soi ON soi.order_id=ro.sale_order_id WHERE ro.deleted_at IS NULL')
  const itemWarehouses = new Map()
  for (const item of itemRows) {
    if (!itemWarehouses.has(Number(item.refund_id))) itemWarehouses.set(Number(item.refund_id), [])
    itemWarehouses.get(Number(item.refund_id)).push(item.warehouse_id)
  }
  for (const [label, scope] of [['不限仓', null], ['限仓', [warehouseId]], ['空范围', []]]) {
    try {
      const result = await svc.findAll({ page: 1, pageSize: 200, scopeWarehouseIds: scope })
      // 独立从未过滤行逐条判定授权，不复制被测方法的 WHERE 拼接。
      const expected = allRows.filter(row => scope === null || (scope.includes(Number(row.warehouse_id))
        && (itemWarehouses.get(Number(row.id)) || []).every(warehouseId => scope.includes(Number(warehouseId ?? row.warehouse_id)))))
      log.assert(`退款列表${label}计数与授权集合一致`, result.pagination.total === expected.length)
      log.assert(`退款列表${label}行与授权集合一致`, JSON.stringify(result.list.map(row => Number(row.id))) === JSON.stringify(expected.slice(0, 200).map(row => Number(row.id))))
      const filtered = await svc.findAll({ page: 1, pageSize: 200, keyword: '不存在的退款单号-范围回归', status: 1, startDate: '2040-01-01', endDate: '2040-01-02', scopeWarehouseIds: scope })
      log.assert(`退款列表${label}筛选仍返回真实空结果`, filtered.list.length === 0 && filtered.pagination.total === 0)
    } catch (error) {
      log.assert(`退款列表${label}读取成功`, false, error.code || error.message)
    }
  }
}

async function scenarioRefundExecutes(ctx, log, token) {
  const { http, pool } = ctx
  const { orderId, orderNo, paymentRecordId } = await seedSaleWithPaid(pool, 1000, 800)

  // 建账户（退款出账目标）
  const acc = await http.post('/api/finance/accounts', { token, json: { name: randomRef('退款账户').slice(0, 30), type: 2, openingBalance: 500 } })
  const accountId = Number(acc.data?.data?.id)
  log.assert('建退款账户成功', Number.isInteger(accountId), `status=${acc.status}`)

  // 1. 退款 300（≤已收 800）→ 草稿
  const create = await http.post('/api/refunds', {
    token,
    json: { saleOrderId: orderId, amount: 300, accountId, refundDate: '2026-08-09', remark: '退货退款测试' },
  })
  const refundId = create.data?.data?.id
  log.assert('创建退款单 300 成功', create.status === 200 && Number.isInteger(refundId), `status=${create.status} msg=${create.message}`)

  // 2. 超收被拒：退款 900 > 已收 800
  const over = await http.post('/api/refunds', { token, json: { saleOrderId: orderId, amount: 900, accountId } })
  log.assert('退款超已收被拒（900>800）', over.status === 400 && over.data?.code === 'REFUND_EXCEED_PAID', `status=${over.status} code=${over.data?.code} msg=${over.message}`)

  // 3. 内控：默认禁止制单人自行确认（403 SELF_APPROVAL_DENIED），授权自批后确认 → 执行
  const selfSub = await http.post(`/api/refunds/${refundId}/submit`, { token })
  log.assert('内控：默认禁止制单人自行确认退款单（403）', selfSub.status === 403 && selfSub.data?.code === 'SELF_APPROVAL_DENIED', `status=${selfSub.status} code=${selfSub.data?.code}`)
  await pool.query("UPDATE sys_users SET allow_self_approve=1 WHERE username='smoke_admin'")
  const sub = await http.post(`/api/refunds/${refundId}/submit`, { token })
  log.assert('开启自批授权后确认退款 200', sub.status === 200, `status=${sub.status}`)
  const detail = await http.get(`/api/refunds/${refundId}?trace=1`, { token })
  const expectations = { refundNo: create.data.data.refundNo, saleOrderNo: orderNo, saleOrderId: orderId, paymentRecordId,
    accountId, amountCents: 30000, effectiveDate: detail.data.data.trace.effectiveDate, totalCents: 100000, paidCents: 80000,
    balanceCents: 20000, statement: null }
  const endpoint = `/api/refunds/${refundId}/execute`
  const stale = await http.post(endpoint, { token, headers: { 'X-Request-Key': randomRef('RF') },
    json: { expectedPreview: { ...expectations, paidCents: 79999, balanceCents: 20001 } } })
  const accountBefore = await dbQuery(pool, 'SELECT id FROM finance_account_transactions WHERE account_id=? AND biz_type=5 AND biz_id=?', [accountId, refundId])
  log.assert('退款原应收预览失效时返回409，零出账',
    stale.status === 409 && stale.data?.code === 'REFUND_PREVIEW_CONFLICT' && accountBefore.length === 0
      && (await readPaid(pool, orderId)).paid === 800, `status=${stale.status}`)
  const opts = { token, headers: { 'X-Request-Key': randomRef('RF') }, json: { expectedPreview: expectations } }
  const exec = await http.post(endpoint, opts)
  log.assert('执行退款 200', exec.status === 200, `status=${exec.status} msg=${exec.message}`)
  const replay = await http.post(endpoint, opts)
  const issued = await http.get(`/api/refunds/${refundId}?trace=1`, { token })
  log.assert('同键退款回放沿原回执，一笔可核出账',
    replay.ok && JSON.stringify(exec.data?.data) === JSON.stringify(replay.data?.data)
      && JSON.stringify(issued.data?.data?.trace?.outgoing) === '[300]', `status=${replay.status}`)

  // 4. 已收 800 → 500；余额 200 → 500；状态重算
  const after = await readPaid(pool, orderId)
  log.assert('已收 800→500', after.paid === 500, `paid=${after.paid}`)
  log.assert('余额 200→500', after.balance === 500, `balance=${after.balance}`)

  // 5. payment_entries 负向流水
  const prRows = await dbQuery(pool, 'SELECT id FROM payment_records WHERE order_id=? AND type=2', [orderId])
  const entries = await dbQuery(pool, 'SELECT amount, method FROM payment_entries WHERE record_id=? ORDER BY id DESC LIMIT 1', [prRows[0].id])
  log.assert('退款落负向 payment_entries', entries.length === 1 && money(entries[0].amount) === -300 && entries[0].method === 'refund',
    JSON.stringify(entries))

  // 6. 资金账户出账：余额 500 → 200，流水 OUT/REFUND
  const txns = await dbQuery(pool, 'SELECT direction, biz_type, amount FROM finance_account_transactions WHERE account_id=? ORDER BY id DESC LIMIT 1', [accountId])
  log.assert('资金账户出账 OUT/REFUND 300', txns.length === 1 && Number(txns[0].direction) === 2 && Number(txns[0].biz_type) === 5 && money(txns[0].amount) === 300,
    JSON.stringify(txns))
  const accAfter = await dbQuery(pool, 'SELECT current_balance FROM finance_accounts WHERE id=?', [accountId])
  log.assert('账户余额 500→200', money(accAfter[0].current_balance) === 200, `balance=${accAfter[0].current_balance}`)

  // 7. 幂等：重复执行被拒（状态已是 3 已完成，assertStatusAction 抛 400）
  const dup = await http.post(`/api/refunds/${refundId}/execute`, { token })
  log.assert('重复执行被拒', dup.status === 400 || dup.status === 409, `status=${dup.status}`)
  const afterDup = await readPaid(pool, orderId)
  log.assert('重复执行未再次扣款', afterDup.paid === 500, `paid=${afterDup.paid}`)
}

async function scenarioRefundInput({ http, pool }, log, token) {
  log.section('退款单号和业务日期严格识别，异常请求不写入')
  const sale = await seedSaleWithPaid(pool, 100, 80)
  const account = await http.post('/api/finance/accounts', {
    token, json: { name: randomRef('退款日期').slice(0, 26), type: 2, openingBalance: 100 },
  })
  const accountId = Number(account.data.data.id)
  const base = '/api/refunds'
  const create = (refundDate, key = randomRef('RF')) => http.post(base, {
    token, headers: { 'X-Request-Key': key }, json: { saleOrderId: sale.orderId, amount: 1.02, accountId, refundDate },
  })
  const key = randomRef('RF')
  for (const day of ['2026-02-29', '2026-04-31', '2026-08-01 12:00:00', '20261230', '0000-00-00', '0999-12-31']) {
    const bad = await create(day, key)
    log.assert('非法退款日期被拒 ' + day, bad.status === 400 && bad.data?.code === 'VALIDATION_ERROR', 'status=' + bad.status)
  }
  const created = await create('2028-02-29', key)
  const again = await create('2028-02-29', key)
  const id = created.data?.data?.id
  if (!id) throw new Error('闰日创建退款单失败')
  const drafts = await dbQuery(pool, 'SELECT id,DATE_FORMAT(refund_date,"%Y-%m-%d") AS day FROM refund_orders WHERE sale_order_id=?', [sale.orderId])
  log.assert('纠正到合法闰日后原键重试仅创建一张', again.data?.data?.id === id && drafts.length === 1
    && Number(drafts[0].id) === id && drafts[0].day === '2028-02-29', 'count=' + drafts.length)
  const invalid = ['status=unknown', 'status=5', 'status=1&status=2', 'saleOrderNo=A&saleOrderNo=B', 'keyword=A&keyword=B',
    'startDate=2026-02-29', 'endDate=2026-12-32', 'startDate=2026-08-12&endDate=2026-08-11', 'startDate=2026-10-31&startDate=2026-11-01']
  for (const query of invalid) {
    const bad = await http.get(base + '?' + query, { token })
    log.assert('退款筛选无效时不放宽为全量 ' + query, bad.status === 400 && !bad.data?.data?.list, 'status=' + bad.status)
  }
  const match = await http.get(base + '?saleOrderNo=' + encodeURIComponent(sale.orderNo) + '&status=1&startDate=&endDate=', { token })
  log.assert('按原单和草稿精确过滤，空日期不限制', match.status === 200 && match.data.data.list.length === 1
    && match.data.data.list[0].id === id && Number(match.data.data.pagination.total) === 1)
  for (const alias of [id + 'e0', '0x' + id.toString(16), id + '.0', '0' + id, '9007199254740993']) {
    const bad = await http.get(base + '/' + alias + '?trace=1', { token })
    log.assert('详情拒绝非规范编号 ' + alias, bad.status === 400 && bad.data?.code === 'INVALID_ID', 'status=' + bad.status)
  }
  const post = (suffix, action) => http.post(base + '/' + suffix + '/' + action, { token, headers: { 'X-Request-Key': randomRef('RF') } })
  const submitted = await post(id + 'e0', 'submit')
  const draftStatus = await dbQuery(pool, 'SELECT status FROM refund_orders WHERE id=?', [id])
  log.assert('非规范编号不能确认草稿', submitted.status === 400 && submitted.data?.code === 'INVALID_ID' && Number(draftStatus[0].status) === 1)
  if (Number(draftStatus[0].status) === 1 && !(await post(id, 'submit')).ok) throw new Error('确认闰日退款单失败')
  const out = await post(id + '.0', 'execute')
  const cancel = await post('0' + id, 'cancel')
  const rows = await dbQuery(pool, 'SELECT status FROM refund_orders WHERE id=?', [id])
  const tx = await dbQuery(pool, 'SELECT id FROM finance_account_transactions WHERE account_id=? AND biz_id=?', [accountId, id])
  const entries = await dbQuery(pool, 'SELECT id FROM payment_entries WHERE record_id=?', [sale.paymentRecordId])
  log.assert('非规范编号不能执行或取消，资金和应收未变',
    out.status === 400 && cancel.status === 400 && out.data?.code === 'INVALID_ID' && cancel.data?.code === 'INVALID_ID'
    && Number(rows[0].status) === 2 && !tx.length && !entries.length && (await readPaid(pool, sale.orderId)).paid === 80,
    'execute=' + out.status + ' cancel=' + cancel.status + ' outgoing=' + tx.length)
  const valid = await post(id, 'cancel')
  log.assert('规范编号仍可取消', valid.status === 200)
}

async function scenarioRefundConfirmation({ pool, http }, log, token) {
  log.section('执行退款须与经办人核对的单据、日期、账户和金额一致')
  const sale = await seedSaleWithPaid(pool, 50, 30)
  const accountName = randomRef('确认账户').slice(0, 26)
  const account = await http.post('/api/finance/accounts', {
    token, json: { name: accountName, type: 2, openingBalance: 100 },
  })
  const accountId = Number(account.data.data.id)
  const created = await http.post('/api/refunds', { token, json: {
    saleOrderId: sale.orderId, amount: 10.01, accountId, refundDate: '2026-08-10',
  } })
  const id = created.data.data.id
  const path = '/api/refunds/' + id
  const detail = async () => (await http.get(path + '?trace=1', { token })).data.data
  const pending = await detail()
  const submit = await http.post(path + '/submit', { token })
  if (!submit.ok) throw new Error('退款确认夹具未提交')
  const ready = await detail()
  const original = ready.trace.confirmationVersion
  log.assert('草稿无执行版本，已确认单据才提供版本，普通详情不扩大资金查询',
    pending.trace.confirmationVersion == null && ready.trace.fundState === 'ready' && /^[a-f0-9]{64}$/.test(original)
      && !(await http.get(path, { token })).data.data.trace)

  const key = randomRef('RT')
  const execute = (version, withKey = true) => http.post(path + '/execute', {
    token, headers: withKey ? { 'X-Request-Key': key } : {}, json: { expectedVersion: version },
  })
  const update = (amount, date = '2026-08-10') =>
    pool.query('UPDATE refund_orders SET amount=?,refund_date=? WHERE id=?', [amount, date, id])
  await update(10.02)
  const changed = await detail()
  const stale = await execute(original ?? '0'.repeat(64))
  log.assert('确认后多一分不能按新金额执行，资金与原账都不变',
    stale.status === 409 && stale.data?.code === 'REFUND_CONFIRMATION_CHANGED'
      && original !== changed.trace.confirmationVersion && (await readPaid(pool, sale.orderId)).paid === 30,
    'status=' + stale.status)
  await update(10.01, '2026-08-11')
  const dateChanged = await execute(original)
  await update(10.01)
  await pool.query('UPDATE finance_accounts SET name=? WHERE id=?', [accountName+'乙',accountId])
  const renamed = await execute(original)
  await pool.query('UPDATE finance_accounts SET name=?,is_active=0 WHERE id=?', [accountName,accountId])
  const inactive = await detail()
  const disabled = await execute(original)
  await pool.query('UPDATE finance_accounts SET is_active=1 WHERE id=?', [accountId])
  log.assert('日期改变、账户更名或停用均须重新核对，停用时不提供执行版本',
    dateChanged.data?.code === 'REFUND_CONFIRMATION_CHANGED' && renamed.data?.code === 'REFUND_CONFIRMATION_CHANGED'
      && disabled.status === 409 && inactive.trace.fundState === 'account_unavailable' && !inactive.trace.confirmationVersion)
  await update('1.002')
  const fractional = await detail()
  await update(10.01)
  const malformed = await execute('invalid')
  const missing = await execute(original, false)
  const funds = () => dbQuery(pool, 'SELECT amount FROM finance_account_transactions WHERE account_id=? AND biz_id=?', [accountId, id])
  log.assert('非分金额可读但不能确认，非法版本和缺请求键均不落钱',
    fractional.trace.fundState === 'invalid_amount' && !fractional.trace.confirmationVersion
      && malformed.status === 400 && missing.status === 400 && !(await funds()).length)
  const done = await execute(original)
  const replay = await execute(original)
  const conflict = await execute(changed.trace.confirmationVersion)
  const completed = await detail()
  log.assert('原版本办理后可回原回执，换版本不能复用回执，已完成只显示匹配的一笔出账',
    done.ok && replay.ok && conflict.status === 409 && conflict.data?.code === 'REQUEST_BODY_CONFLICT'
      && completed.trace.fundState === 'issued' && !completed.trace.confirmationVersion
      && (await funds()).length === 1 && (await readPaid(pool, sale.orderId)).paid === 19.99)
  await pool.query('UPDATE refund_orders SET status=2 WHERE id=?', [id])
  const duplicate = await detail()
  const blockedCancel = await http.post(path + '/cancel', { token })
  await pool.query('UPDATE refund_orders SET status=1 WHERE id=?', [id])
  const blockedSubmit = await http.post(path + '/submit', { token })
  const [[unchanged]] = await pool.query('SELECT status FROM refund_orders WHERE id=?', [id])
  log.assert('已发生出账的异常单据不能被取消或重新确认',
    [blockedCancel,blockedSubmit].every(item => item.status === 409 && item.data?.code === 'REFUND_FUND_CONFLICT')
      && Number(unchanged.status) === 1 && (await funds()).length === 1,
    'cancel=' + blockedCancel.status + ' submit=' + blockedSubmit.status)
  await pool.query('UPDATE refund_orders SET status=3 WHERE id=?', [id])
  log.assert('状态待退但已有出账，核对后不提供可执行版本',
    duplicate.trace.fundState === 'fund_conflict' && !duplicate.trace.confirmationVersion)
  const draft = await http.post('/api/refunds', { token, json: { saleOrderId: sale.orderId, amount: 1, accountId } })
  const draftId = draft.data.data.id
  await pool.query('UPDATE refund_orders SET amount=0.004 WHERE id=?', [draftId])
  const approve = await http.post('/api/refunds/' + draftId + '/submit', { token })
  const cancel = await http.post('/api/refunds/' + draftId + '/cancel', { token })
  log.assert('历史非分草稿不能确认，未出账的异常单可取消并保留原金额',
    approve.status === 409 && approve.data?.code === 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED' && cancel.ok
      && (await dbQuery(pool, 'SELECT id FROM refund_orders WHERE id=? AND status=4 AND amount=0.004', [draftId])).length === 1,
    'submit=' + approve.status + ' cancel=' + cancel.status)
}

async function scenarioRefundSnapshot({ pool, http }, log, token) {
  const { interleave } = require('./helpers/interleaved-read')
  const service = require('../backend/src/modules/refunds/refund-orders.service')
  log.section('退款列表、详情、资金追溯与整单仓权限按同一个读取时点判断')
  const sale = await seedSaleWithPaid(pool, 50, 30)
  const account = await http.post('/api/finance/accounts', {
    token, json: { name: randomRef('退款快照').slice(0, 30), type: 2, openingBalance: 100 },
  })
  const accountId = Number(account.data.data.id)
  const actor = { userId: 1, realName: '合成财务' }
  const { id } = await service.create({ saleOrderId: sale.orderId, amount: 10.01, accountId }, actor, [1], randomRef('RF'))
  const list = () => service.findAll({ saleOrderNo: sale.orderNo, status: 1, scopeWarehouseIds: [1] })
  const before = await interleave(/COUNT\(\*\) AS total FROM refund_orders ro/i, list, () => service.submit(id, {userId:2}, [1]))
  const after = await list()
  log.assert('计数后确认退款，当前页仍有原草稿，刷新后列表与计数同时归零',
    before.pagination.total === 1 && before.list.length === 1 && Number(before.list[0].status) === 1
      && !after.pagination.total && !after.list.length, 'total=' + before.pagination.total + ' rows=' + before.list.length)

  const move = warehouseId => pool.query('UPDATE sale_orders SET warehouse_id=? WHERE id=?', [warehouseId, sale.orderId])
  await move(2)
  const original = await interleave(/FROM refund_orders ro[\s\S]*WHERE ro\.id\s*=\s*\?/i,
    () => service.findById(id, [1]).then(() => null, e => e), () => move(1))
  log.assert('详情先读到外仓原单时，稍后换回本仓不能使这份旧数据通过权限检查',
    original?.code === 'WAREHOUSE_SCOPE_DENIED' && original.statusCode === 403 && (await service.findById(id, [1])).id === id)
  const trace = () => service.findById(id, [1], { trace: true })
  const starting = await interleave(/FROM refund_orders ro[\s\S]*WHERE ro\.id\s*=\s*\?/i, trace,
    () => service.execute(id, actor, [1], randomRef('RF')))
  const issued = await trace()
  log.assert('详情读到已确认后并发出账，本次不混入新流水，刷新后单据与支出同步完成',
    Number(starting.status) === 2 && !starting.trace.outgoing.length && Number(issued.status) === 3
      && JSON.stringify(issued.trace.outgoing) === '[10.01]')
}

async function scenarioIndependentRefunds({ pool, http }, log, token) {
  log.section('两张销售单分别从不同资金账户首次出账')
  const accounts = require('../backend/src/modules/finance/finance-accounts.service')
  const refunds = require('../backend/src/modules/refunds/refund-orders.service')
  const actor = { userId: 1, realName: '合成财务' }
  const ids = []
  for (const label of ['甲', '乙']) {
    const account = await http.post('/api/finance/accounts', {
      token, json: { name: randomRef('退款' + label).slice(0, 30), type: 2, openingBalance: 500 },
    })
    const accountId = Number(account.data.data.id)
    const sale = await seedSaleWithPaid(pool, 50, 40)
    const input = { saleOrderId: sale.orderId, accountId, amount: 10.01, refundDate: '2026-08-11' }
    const { id, refundNo } = await refunds.create(input, actor, null, randomRef('RF'))
    await refunds.submit(id, { userId: 2 })
    const preview = { refundNo, saleOrderNo: sale.orderNo, saleOrderId: sale.orderId, paymentRecordId: sale.paymentRecordId,
      accountId, amountCents: 1001, effectiveDate: input.refundDate, totalCents: 5000, paidCents: 4000, balanceCents: 1000, statement: null }
    ids.push({ id, accountId, sale, preview })
  }
  // 仅控制进入真实出账的顺序，两个不同的退款单都已经完成流水查重。
  const ready = Promise.withResolvers()
  const record = accounts.recordTransaction
  const arrived = new Set()
  let limit
  accounts.recordTransaction = async (...args) => {
    arrived.add(args[1].accountId)
    if (arrived.size === 1) limit = setTimeout(() => ready.reject(new Error('第二笔退款未进入出账')), 6000)
    if (arrived.size === 2) ready.resolve()
    await ready.promise
    return record(...args)
  }
  let results
  try {
    results = await Promise.allSettled(ids.map(({ id, preview }) =>
      refunds.execute(id, actor, null, randomRef('RF'), { expectedPreview: preview })))
  } finally {
    clearTimeout(limit)
    accounts.recordTransaction = record
  }
  const balances = await dbQuery(pool, 'SELECT current_balance FROM finance_accounts WHERE id IN (?,?)',
    ids.map(row => row.accountId))
  log.assert('两笔独立退款同时查重后均可提交，各账户只退10.01元',
    arrived.size === 2 && results.every(item => item.status === 'fulfilled') && balances.length === 2
      && balances.every(row => money(row.current_balance) === 489.99)
      && (await readPaid(pool, ids[0].sale.orderId)).paid === 29.99 && (await readPaid(pool, ids[1].sale.orderId)).paid === 29.99,
    results.map(item => item.reason?.code || item.status).join(','))

  const sale = await seedSaleWithPaid(pool, 50, 40)
  const { id } = await refunds.create({ saleOrderId: sale.orderId, accountId: ids[0].accountId,
    amount: 10.01, refundDate: '2026-08-11' }, actor, null, randomRef('RF'))
  await refunds.submit(id, { userId: 2 })
  const keys = [randomRef('DX'), randomRef('DY')]
  const concurrent = await Promise.allSettled(keys.map(key => refunds.execute(id, actor, null, key)))
  const winner = concurrent.findIndex(item => item.status === 'fulfilled')
  const replay = winner >= 0 && await refunds.execute(id, actor, null, keys[winner])
  const funds = await dbQuery(pool, 'SELECT amount FROM finance_account_transactions WHERE biz_type=5 AND biz_id=?', [id])
  log.assert('同一退款单两把不同请求键并发执行，成功一笔且原键可重放',
    concurrent.filter(item => item.status === 'fulfilled').length === 1
      && [400,409].includes(concurrent[1 - winner].reason?.statusCode)
      && replay.id === id && funds.length === 1 && money(funds[0].amount) === 10.01
      && (await readPaid(pool, sale.orderId)).paid === 29.99)
}

async function scenarioRefundFundOrigin({ pool, http }, log, token) {
  log.section('客户退货退款与预收退款共用流水类型，同号时逐笔证明来源')
  const receipts = require('../backend/src/modules/payments/payment-receipts.service')
  const account = await http.post('/api/finance/accounts', {
    token, json: { name: randomRef('退款来源').slice(0, 30), type: 2, openingBalance: 500 },
  })
  const accountId = Number(account.data.data.id)
  const sale = await seedSaleWithPaid(pool, 50, 40)
  const [[next]] = await pool.query(
    'SELECT GREATEST((SELECT COALESCE(MAX(id),0) FROM refund_orders),(SELECT COALESCE(MAX(id),0) FROM payment_receipts))+1 AS id',
  )
  const id = Number(next.id)
  const refundNo = randomRef('RF').slice(0, 25)
  const receiptNo = randomRef('RC').slice(0, 25)
  const date = '2026-08-09'
  await pool.query(
    `INSERT INTO refund_orders (id,refund_no,sale_order_id,sale_order_no,customer_name,amount,status,payment_record_id,account_id,refund_date)
     VALUES (?,?,?,?,'退款测试客户',10.01,2,?,?,?)`,
    [id, refundNo, sale.orderId, sale.orderNo, sale.paymentRecordId, accountId, date],
  )
  await pool.query(
    `INSERT INTO payment_receipts (id,receipt_no,type,party_id,party_name,amount,balance,payment_date)
     VALUES (?,?,2,1,'退款测试客户',40,40,?)`, [id, receiptNo, date],
  )
  const advance = amount => receipts.refundAdvance(id, { amount, accountId, refundDate: date }, { operatorId: 1 }, randomRef('RA'))
  await advance(10.01)
  await advance(0.02)
  const endpoint = '/api/refunds/' + id
  const trace = async () => (await http.get(endpoint + '?trace=1', { token })).data.data.trace
  const preview = { refundNo, saleOrderNo: sale.orderNo, saleOrderId: sale.orderId, paymentRecordId: sale.paymentRecordId,
    accountId, amountCents: 1001, effectiveDate: date, totalCents: 5000, paidCents: 4000, balanceCents: 1000, statement: null }
  const execute = (key, expectedPreview) => http.post(endpoint + '/execute', {
    token, headers: { 'X-Request-Key': key }, json: expectedPreview ? { expectedPreview } : {},
  })
  const state = async () => JSON.stringify([
    await readPaid(pool, sale.orderId),
    await dbQuery(pool, 'SELECT current_balance FROM finance_accounts WHERE id=?', [accountId]),
    await dbQuery(pool, 'SELECT status FROM refund_orders WHERE id=?', [id]),
    await dbQuery(pool, 'SELECT id,amount FROM finance_account_transactions WHERE account_id=? ORDER BY id', [accountId]),
    await dbQuery(pool, 'SELECT id,amount FROM payment_entries WHERE record_id=? ORDER BY id', [sale.paymentRecordId]),
  ])
  const proven = await trace()
  log.assert('同编号、同账户、同金额的真实预收退款不应污染退货退款预览',
    !proven.fundConflict && !proven.outgoing.length && !proven.fundTransactions.length)
  const [[event]] = await pool.query(
    "SELECT id, baseline_key FROM party_ledger_events WHERE event_type='CUSTOMER_ADVANCE_REFUND' AND receipt_id=? ORDER BY id LIMIT 1", [id])
  const key = randomRef('RF')
  const before = await state()
  const changeProof = (paid, party, proof) => pool.query(
    'UPDATE party_ledger_events SET delta=?,party_id=?,baseline_key=? WHERE id=?', [paid, party, proof, event.id])
  for (const [label, paid, party, proof] of [
    ['尾缀相同但缺少预收凭据', 10.01, 1, null], ['凭据客户不符', 10.01, 2, event.baseline_key], ['凭据相差一分', 10, 1, event.baseline_key],
  ]) {
    await changeProof(paid, party, proof)
    const current = await trace()
    const result = await execute(key, preview)
    log.assert(label + '时预览与执行均停止', current.fundConflict && !current.outgoing.length
      && result.status === 409 && result.data?.code === 'REFUND_PREVIEW_CONFLICT' && before === await state())
  }
  const direct = await execute(randomRef('RD'))
  log.assert('不带预览也拦截无法核实的同编号资金流水', direct.status === 409
    && direct.data?.code === 'REFUND_FUND_CONFLICT' && before === await state(), 'status=' + direct.status)
  await changeProof(10.01, 1, event.baseline_key)
  const ok = await execute(key, preview)
  const replay = await execute(key, preview)
  const completed = await trace()
  log.assert('预收凭据齐全后可执行退货退款，追溯只列本单一笔资金',
    ok.ok && replay.ok && !completed.fundConflict && JSON.stringify(completed.outgoing) === '[10.01]'
      && completed.fundTransactions.length === 1 && (await readPaid(pool, sale.orderId)).paid === 29.99,
    'status=' + ok.status)
  // 模拟旧库单据仍为已确认而出账确已发生。不同请求键不能再支出。
  await pool.query('UPDATE refund_orders SET status=2 WHERE id=?', [id])
  const issued = await state()
  const duplicate = await execute(randomRef('RD'))
  log.assert('存在原单实际支出时无预览的新键也不重复退款', duplicate.status === 409
    && duplicate.data?.code === 'REFUND_FUND_CONFLICT' && issued === await state(), 'status=' + duplicate.status)
  await pool.query('UPDATE refund_orders SET status=3 WHERE id=?', [id])
}

async function scenarioRefundCents({ pool, http }, log, token) {
  log.section('在途退款逐笔校验分，异常原单不释放额度')
  const account = await http.post('/api/finance/accounts', {
    token, json: { name: randomRef('退款分值').slice(0, 30), type: 2, openingBalance: 500 },
  })
  const accountId = Number(account.data.data.id)
  const create = (sale, amount, key) => http.post('/api/refunds', {
    token, headers: { 'X-Request-Key': key }, json: { saleOrderId: sale.orderId, amount, accountId },
  })
  for (const [value, code] of [[-1, 'REFUND_AMOUNT_REVIEW_REQUIRED'], [0, 'REFUND_AMOUNT_REVIEW_REQUIRED'],
    ['0.0040', 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED']]) {
    const sale = await seedSaleWithPaid(pool, 50, 30)
    const draft = await create(sale, 0.01, randomRef('RF'))
    const id = draft.data.data.id
    const endpoint = '/api/refunds/' + id
    const set = amount => pool.query('UPDATE refund_orders SET amount=? WHERE id=?', [amount, id])
    const confirmed = await http.post(endpoint + '/submit', { token })
    if (!confirmed.ok) throw new Error('退款分值夹具确认失败')
    await set(value)
    const key = randomRef('RF')
    const bad = await create(sale, 30, key)
    const execute = () => http.post(endpoint + '/execute', { token, headers: { 'X-Request-Key': key + 'E' } })
    const blocked = await execute()
    const drafts = await dbQuery(pool, 'SELECT status FROM refund_orders WHERE sale_order_id=?', [sale.orderId])
    const entries = await dbQuery(pool, 'SELECT id FROM payment_entries WHERE record_id=?', [sale.paymentRecordId])
    log.assert('异常在途金额 ' + value + ' 不允许创建、执行或写入分录',
      bad.status === 409 && bad.data?.code === code && blocked.status === 409 && blocked.data?.code === code
        && drafts.length === 1 && Number(drafts[0].status) === 2 && !entries.length
        && (await readPaid(pool, sale.orderId)).paid === 30, 'create=' + bad.status + ' execute=' + blocked.status)
    await set(0.01)
    const over = await create(sale, 30, key)
    const exact = await create(sale, 29.99, key)
    const ok = await execute()
    const replay = await execute()
    log.assert('核清 ' + value + ' 后保留在途一分，剩余29.99可建单，一分执行一次',
      over.status === 400 && over.data?.code === 'REFUND_EXCEED_PAID' && exact.ok && ok.ok && replay.ok
        && (await readPaid(pool, sale.orderId)).paid === 29.99)
  }
}

async function scenarioRefundIdentity({ pool, http }, log, token) {
  log.section('客户退款在无预览和带预览时都要匹配原销售及应收')
  const account = await http.post('/api/finance/accounts', { token,
    json: { name: randomRef('原单复核').slice(0, 30), type: 2, openingBalance: 500 } })
  const accountId = Number(account.data.data.id)
  const draft = sale => http.post('/api/refunds', { token,
    json: { saleOrderId: sale.orderId, amount: 10.01, accountId, refundDate: '2026-08-10' } })
  const other = await seedSaleWithPaid(pool, 50, 30)
  const party = (sale, id) => pool.query('UPDATE payment_records SET party_id=? WHERE id=?', [id, sale.paymentRecordId])
  const mismatch = await http.post('/api/refunds', { token, json: {
    saleOrderId: other.orderId, saleOrderNo: other.orderNo + 'X', amount: 10.01, accountId,
  } })
  log.assert('传入销售编号和单号时两者必须一致', mismatch.status === 409 && mismatch.data?.code === 'REFUND_SOURCE_MISMATCH')
  await party(other, 111)
  const invalid = await draft(other)
  log.assert('原应收与销售客户编号冲突不能创建退款单',
    invalid.status === 409 && invalid.data?.code === 'PAYMENT_PARTY_CONFLICT', 'status=' + invalid.status)
  await party(other, null)
  for (const kind of ['错应收', '错原单号', '错客户', '错余额', '预览错客户']) {
    const sale = await seedSaleWithPaid(pool, 50, 30)
    const created = await draft(sale)
    const { id, refundNo } = created.data.data
    const endpoint = '/api/refunds/' + id
    const confirmed = await http.post(endpoint + '/submit', { token })
    if (!confirmed.ok) throw new Error('退款夹具确认失败')
    const header = recordId => pool.query('UPDATE refund_orders SET payment_record_id=? WHERE id=?', [recordId, id])
    const orderNo = no => pool.query('UPDATE refund_orders SET sale_order_no=? WHERE id=?', [no, id])
    const balance = value => pool.query('UPDATE payment_records SET balance=? WHERE id=?', [value, sale.paymentRecordId])
    if (kind === '错应收') await header(other.paymentRecordId)
    if (kind === '错原单号') await orderNo(other.orderNo)
    if (kind.endsWith('错客户')) await party(sale, 111)
    if (kind === '错余额') await balance(20.01)
    const json = kind.startsWith('预览') ? { expectedPreview: {
      refundNo, saleOrderNo: sale.orderNo, saleOrderId: sale.orderId, paymentRecordId: sale.paymentRecordId,
      accountId, amountCents: 1001, effectiveDate: '2026-08-10', totalCents: 5000, paidCents: 3000, balanceCents: 2000, statement: null,
    } } : {}
    const options = { token, headers: { 'X-Request-Key': randomRef('RF') }, json }
    const execute = () => http.post(endpoint + '/execute', options)
    const state = async () => JSON.stringify([
      await readPaid(pool, sale.orderId), await readPaid(pool, other.orderId),
      await dbQuery(pool, 'SELECT current_balance FROM finance_accounts WHERE id=?', [accountId]),
      await dbQuery(pool, 'SELECT id FROM finance_account_transactions WHERE account_id=? AND biz_id=?', [accountId,id]),
      await dbQuery(pool, 'SELECT status FROM refund_orders WHERE id=?', [id]),
    ])
    const before = await state()
    const blocked = await execute()
    const expected = kind.endsWith('错客户') ? 'PAYMENT_PARTY_CONFLICT'
      : kind === '错余额' ? 'PAYMENT_BALANCE_REVIEW_REQUIRED' : 'REFUND_SOURCE_MISMATCH'
    log.assert(kind + '时拒绝出账，原单、其他应收和资金不变',
      blocked.status === 409 && blocked.data?.code === expected && await state() === before, 'status=' + blocked.status)
    await header(sale.paymentRecordId)
    await orderNo(sale.orderNo)
    await party(sale, null)
    await balance(20)
    const success = await execute()
    const replay = await execute()
    const txns = await dbQuery(pool, 'SELECT amount FROM finance_account_transactions WHERE account_id=? AND biz_id=?', [accountId,id])
    log.assert(kind + '核清后原键执行和重放合计只出账一次',
      success.ok && replay.ok && txns.length === 1 && money(txns[0].amount) === 10.01
        && (await readPaid(pool, sale.orderId)).paid === 19.99 && (await readPaid(pool, other.orderId)).paid === 30)
  }
}

async function scenarioRefundThenReturnPasses(ctx, log, token) {
  const { http, pool } = ctx
  const { orderId, paymentRecordId } = await seedSaleWithPaid(pool, 1000, 800)
  await pool.query('UPDATE payment_records SET settlement_type=2 WHERE id=?', [paymentRecordId])

  // 退款前：退货守卫应拦截（paid 800 > 退货冲减后总额）。这里直接用 returns.helpers 的守卫函数验证
  const { assertReturnPaymentHeadroom } = require('../backend/src/modules/returns/returns.helpers')
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // 模拟退货冲减 300：总额 1000→700，已收 800 > 700 → 应抛错
    let threw = false
    try {
      await assertReturnPaymentHeadroom(conn, { recordType: 2, orderId, amount: 300 })
    } catch (e) {
      threw = e.statusCode === 409
    }
    log.assert('退款前退货守卫拦截（已收800>冲减后700）', threw, '守卫未拦截')
    await conn.rollback()
  } finally {
    conn.release()
  }

  // 执行退款 200：已收 800→600
  const acc = await http.post('/api/finance/accounts', { token, json: { name: randomRef('退款账户2').slice(0, 30), type: 2, openingBalance: 0 } })
  const accountId = Number(acc.data?.data?.id)
  const refund = await http.post('/api/refunds', { token, json: { saleOrderId: orderId, amount: 200, accountId } })
  const refundId = refund.data?.data?.id
  await http.post(`/api/refunds/${refundId}/submit`, { token })
  const { interleave } = require('./helpers/interleaved-read')
  const statementSvc = require('../backend/src/modules/payments/reconciliation-statements.service')
  const requestKey = randomRef('RF')
  const execute = () => http.post(`/api/refunds/${refundId}/execute`, { token, headers: { 'X-Request-Key': requestKey } })
  let statement
  const collision = await interleave(
    /SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = \?/i,
    execute,
    async () => {
      statement = await statementSvc.create({ type: 2, partyName: '退款测试客户', recordIds: [paymentRecordId] },
        { operatorId: 1, operatorName: '月结回归' })
    },
  )
  async function projection() {
    const [[state]] = await pool.query(
      `SELECT s.settled_amount AS paid, s.balance, p.paid_amount AS actual, p.balance AS actual_balance,
          (SELECT COUNT(*) FROM finance_account_transactions WHERE account_id=? AND biz_type=5 AND biz_id=?) AS transfers,
          (SELECT COUNT(*) FROM payment_entries WHERE record_id=? AND amount<0) AS negatives,
          (SELECT COUNT(*) FROM operation_requests WHERE request_key=? AND status=1) AS receipts
        FROM reconciliation_statements s JOIN payment_records p ON p.id=? WHERE s.id=?`,
      [accountId, refundId, paymentRecordId, requestKey, paymentRecordId, statement.id],
    )
    return [state.paid, state.balance, state.actual, state.actual_balance, state.transfers, state.negatives, state.receipts].map(Number)
  }
  const beforeRetry = await projection()
  log.assert('旧端无预览退款遇到并发入月结，中止后原收款、月结和现金不动',
    collision.status === 409 && collision.data?.code === 'PAYMENT_STATEMENT_CHANGED'
      && beforeRetry.join() === '800,200,800,200,0,0,0', `status=${collision.status} facts=${beforeRetry.join()}`)
  const retry = await execute(), replay = await execute()
  const afterRetry = await projection()
  log.assert('原键重试退款只出账一次，单头和应收都跟随已收额变化',
    retry.ok && replay.ok && afterRetry.join() === '600,400,600,400,1,1,1', `facts=${afterRetry.join()}`)

  // 退款后：同一守卫放行（已收 600 ≤ 冲减后 700）
  const conn2 = await pool.getConnection()
  try {
    await conn2.beginTransaction()
    let passed = true
    try {
      await assertReturnPaymentHeadroom(conn2, { recordType: 2, orderId, amount: 300 })
    } catch (e) {
      passed = false
    }
    log.assert('退款后退货守卫放行（已收600≤冲减后700）', passed, '守卫仍拦截')
    await conn2.rollback()
  } finally {
    conn2.release()
  }
}

async function main() {
  const log = createLogger()
  const ctx = await prepareSmokeContext()
  try {
    await ctx.pool.query("UPDATE sys_users SET allow_self_approve=0 WHERE username='smoke_admin'")
    const { token } = await login(ctx.http, 'smoke_admin', 'SmokeAdmin123!')
    if (!token) throw new Error('登录失败，无法执行退款单回归')

    await scenarioRefundExecutes(ctx, log, token)
    await scenarioRefundThenReturnPasses(ctx, log, token)
    await scenarioRefundIdentity(ctx, log, token)
    await scenarioRefundCents(ctx, log, token)
    await scenarioRefundFundOrigin(ctx, log, token)
    await scenarioIndependentRefunds(ctx, log, token)
    await scenarioRefundSnapshot(ctx, log, token)
    await scenarioRefundConfirmation(ctx, log, token)
    await scenarioRefundInput(ctx, log, token)
    await scenarioRefundListScope(ctx, log)
  } finally {
    await ctx.pool.query("UPDATE sys_users SET allow_self_approve=0 WHERE username='smoke_admin'").catch(() => {})
    await ctx.close()
  }
  const counts = log.summary()
  process.exit(counts.failed > 0 ? 1 : 0)
}

module.exports = { scenarioRefundListScope }
if (require.main === module) {
  main().catch((e) => {
    console.error('[REFUND-ORDERS] 未捕获异常：', e)
    process.exit(1)
  })
}
