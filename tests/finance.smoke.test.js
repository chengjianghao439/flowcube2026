#!/usr/bin/env node
'use strict'

/**
 * 财务模块回归测试（收款核销 / 汇总对账单 / 资金账户 / 费用报销）
 *
 * v0.4.33 一次性上了四条新链路，它们都直接改钱：账款余额、账户余额、报销出账。
 * 这类错误和库存的「静默出错」同性质——界面一切正常，钱悄悄对不上，靠点测发现不了。
 * 本测试锁死的是几条**违反即事故**的口径：
 *
 *   1. 账户余额是流水的投影（refreshBalance 全量重算），绝不是「读余额→加减→写回」。
 *      测试直接把 current_balance 篡改成错值，再走一笔真实业务，验证它被重算回来。
 *   2. 对账单 settled_amount 同理，是下属账款核销额的汇总投影。
 *   3. 账款余额是核销的唯一事实源；对账单核销最终必须落到 payment_records 上。
 *   4. 报销**不进 payment_records**——那是往来账款，报销是内部费用，两者只在
 *      finance_account_transactions 层汇合。
 *   5. 核销接 X-Request-Key 幂等：连点两次/断网重试不能重复扣钱。
 *   6. 不能审批自己提交的报销单（一级审批唯一的内控点）。
 *   7. payment_records.settlement_type 是快照，改往来方主数据不追溯改写老账。
 *
 * 运行：node tests/finance.smoke.test.js
 */

const path = require('path')
const { isDeepStrictEqual } = require('node:util')
const {
  createLogger,
  prepareSmokeContext,
  dbQuery,
  login,
  randomRef,
} = require('./helpers/smokeTestKit')

const APPROVER_USER = 'smoke_finance_approver'
const APPROVER_PW = 'SmokeFinance123!'

const today = () => new Date().toISOString().slice(0, 10)
const dateOffset = (days) => { const d = new Date(); d.setDate(d.getDate() + days); return d.toISOString().slice(0, 10) }
const money = n => Number(Number(n).toFixed(2))

/** 审批人：报销的内控要求「审批人 ≠ 申请人」，因此必须有第二个账号 */
async function ensureApprover(pool) {
  const bcrypt = require(path.resolve(__dirname, '../backend/node_modules/bcryptjs'))
  await pool.query(
    `INSERT INTO sys_users (username, password, real_name, role_id, role_name, is_active)
       VALUES (?, ?, 'Smoke财务审批', 1, '管理员', 1)
     ON DUPLICATE KEY UPDATE password=VALUES(password), role_id=1, role_name='管理员',
       is_active=1, deleted_at=NULL`,
    [APPROVER_USER, bcrypt.hashSync(APPROVER_PW, 10)],
  )
  const [u] = await dbQuery(pool, 'SELECT id FROM sys_users WHERE username=? LIMIT 1', [APPROVER_USER])
  return Number(u.id)
}

/** 建一笔账款。settlementType 1=现结（账款页）2=月结（对账页）；手工建单默认已确认 */
async function seedRecord(http, token, pool, { type, partyName, amount, settlementType = 1, confirmStatus = 1 }) {
  const res = await http.post('/api/payments', {
    token,
    json: {
      type,
      orderNo: randomRef(type === 1 ? 'AP' : 'AR'),
      partyName,
      totalAmount: amount,
      // 任务 3b 起手工应付必须指定借方科目（缺科目这笔负债入不了账，只能挂在勾稽里当待处理差异）。
      // 夹具统一给管理费用 6602：本文件测的是收付款与财务确认流程，科目只影响凭证归属，不影响被测路径。
      debitAccountCode: type === 1 ? '6602' : undefined,
      creditAccountCode: type === 2 ? '6051' : undefined,
      remark: 'finance smoke',
    },
  })
  const id = Number(res.data?.data?.id)
  // settlement_type / confirm_status 走建表默认值(2 月结 / 1 已确认)，
  // 测试要覆盖现结与「未确认应付」两种场景，直接落库改——这是造数据，不是绕业务规则
  await pool.query('UPDATE payment_records SET settlement_type=?, confirm_status=? WHERE id=?',
    [settlementType, confirmStatus, id])
  return id
}

async function getRecord(pool, id) {
  const [r] = await dbQuery(pool, 'SELECT * FROM payment_records WHERE id=?', [id])
  return r
}

async function getAccount(pool, id) {
  const [r] = await dbQuery(pool, 'SELECT * FROM finance_accounts WHERE id=?', [id])
  return r
}

const consistencyEndpoint = '/api/finance/accounts/consistency'
const consistencyCounts = consistencyEndpoint + '?resultFormat=counts'

async function scenarioFundCreation({ http, pool, warehouseToken, warehouseUser }, log, token, userId, secondToken) {
  log.section('资金开户、内部互转和其他收支的原请求与账实')
  const { creationFingerprint } = require('../backend/src/utils/operationRequest')
  const key = randomRef('fund')
  const [before] = await dbQuery(pool, 'SELECT COALESCE(MAX(id),0) AS lastId FROM operation_logs WHERE user_id=?', [userId])
  const listed = await http.get('/api/finance/accounts', { token })
  log.assert('账户列表声明首次写入前可验证的回执版本', listed.data.data?.fundRequestVersion === 1)
  const post = (path, json, requestKey = key, actor = token) => http.post('/api/finance/' + path, {
    token: actor, headers: requestKey ? { 'X-Request-Key': requestKey } : {}, json,
  })
  const status = (action, requestKey = key, actor = token) =>
    http.get(`/api/system/request-status/${requestKey}?action=${action}`, { token: actor })
  const missing = await status('finance.account.create')
  log.assert('只有支持原键重试的服务声明资金回执版本', missing.data.data?.status === 'not_found' && missing.data.data.fundRequestVersion === 1)
  async function once(path, action, body, changes) {
    const wrapped = { fundRequestVersion: 1, payload: body }
    const attempts = await Promise.all([post(path, body), post(path, wrapped), post(path, wrapped)])
    const first = attempts.find(r => r.status === 201)
    if (!first) throw Error(action + ' 提交失败 ' + attempts.map(r => r.status).join(','))
    const same = r => r.status === 201 && isDeepStrictEqual(r.data.data, first.data.data)
    log.assert(action + ' 并发只产生一份成功回执', attempts.every(same))
    log.assert(action + ' 新版重放与平铺请求共用回执', same(await post(path, wrapped)))
    for (const [reason, input, requestKey] of [
      ['缺少请求标识', wrapped, null],
      ['空白请求标识', wrapped, '  '],
      ['未知协议版本', { ...wrapped, fundRequestVersion: 2 }, key],
      ['外层夹带普通表单', { ...wrapped, ...body }, key],
      ['只有版本号和平铺表单', { ...body, fundRequestVersion: 1 }, key],
      ['未声明版本且混用表单', { ...body, payload: body }, key],
      ['缺少内层必填项', { ...wrapped, payload: {} }, key],
    ]) {
      log.assert(action + ' 拒绝' + reason, (await post(path, input, requestKey)).status === 400)
    }
    for (const change of changes) {
      const conflict = await post(path, { ...body, ...change })
      log.assert(action + ' 同键修改 ' + Object.keys(change)[0] + ' 拒绝', conflict.status === 409 && conflict.data.code === 'FINANCE_REQUEST_MISMATCH')
    }
    const lookup = await status(action)
    const wrong = await status(action + '&requestFingerprint=' + '0'.repeat(64))
    log.assert(action + ' 拒绝非原正文的核对', wrong.status === 409)
    log.assert(action + ' 冲突后可核对并原样重放', lookup.data.data?.status === 'success'
      && isDeepStrictEqual(lookup.data.data.data, first.data.data) && same(await post(path, body)))
    return first.data.data
  }
  const opening = { name: randomRef('资金开户'), type: 1, openingBalance: 500, accountNo: 'synthetic-number' }
  const from = await once('accounts', 'finance.account.create', opening, [
    { openingBalance: 501 }, { accountNo: 'different' }, { requireInvoice: true }, { holder: '合成户名' },
  ])
  const [count] = await dbQuery(pool, 'SELECT COUNT(*) AS n, SUM(opening_balance) AS total FROM finance_accounts WHERE name=?', [opening.name])
  log.assert('开户 500 仅一个账户且回执不含账号', Number(count.n) === 1 && Number(count.total) === 500 && !JSON.stringify(from).includes(opening.accountNo))
  const hidden = await status('finance.account.create', key, secondToken)
  const another = await post('accounts', { ...opening, name: randomRef('另一个用户') }, key, secondToken)
  log.assert('另一个用户原键独立、查不到前一用户的结果', hidden.data.data?.status === 'not_found' && another.status === 201 && another.data.data.id !== from.id)
  const to = (await post('accounts', { name: randomRef('收款账户'), type: 2 }, null)).data.data
  const transfer = { fromAccountId: from.id, toAccountId: to.id, amount: 100, happenedAt: '2024-02-29', remark: '互转' }
  const pair = await once('transfers', 'finance.transfer.create', transfer, [
    { amount: 101 }, { happenedAt: '2024-03-01' }, { remark: '另一个用途' }, { toAccountId: another.data.data.id },
  ])
  const [out, incoming] = await dbQuery(pool, 'SELECT * FROM finance_account_transactions WHERE account_id IN (?) AND biz_type=7 ORDER BY id', [[from.id, to.id]])
  log.assert('互转两侧流水和关联 ID 正确', out?.id === pair.outTransactionId && incoming?.id === pair.inTransactionId
    && out.transfer_pair_id === incoming.id && incoming.transfer_pair_id === out.id)
  const other = { accountId: to.id, direction: 2, amount: 10.01, counterpartAccountCode: '手续费', happenedAt: '2024-03-01', partyName: '合'.repeat(100), remark: '登记' }
  const txn = await once('other-transactions', 'finance.other.create', other, [
    { amount: 11 }, { direction: 1 }, { partyName: '其他单位' }, { remark: '另一个用途' }, { counterpartAccountCode: '罚息' },
  ])
  const details = await http.get(`/api/finance/accounts/${to.id}/transactions`, { token })
  const row = details.data.data.list.find(item => item.id === txn.id)
  log.assert('其他收支的对方单位完整返回，日期、备注和分类保留', row?.partyName === other.partyName && row.happenedAt === other.happenedAt
    && row.remark === other.remark && row.counterpartAccountCode === other.counterpartAccountCode)
  log.assert('三次并发和修改重试后只有一对互转和一笔支出', details.data.data.pagination.total === 2
    && Number((await getAccount(pool, from.id)).current_balance) === 400 && Number((await getAccount(pool, to.id)).current_balance) === 89.99)

  for (const [path, action, body, oldPayload, receipt] of [
    ['transfers', 'finance.transfer.create', transfer, { fromAccountId: from.id, toAccountId: to.id, amount: '100.0000', happenedAt: transfer.happenedAt }, pair],
    ['other-transactions', 'finance.other.create', other, { accountId: to.id, direction: 2, amount: '10.0100', counterpartAccountCode: '手续费', happenedAt: other.happenedAt }, txn],
  ]) {
    const { requestFingerprint, ...legacy } = receipt
    for (const suffix of ['', '.' + creationFingerprint(oldPayload)]) {
      const oldKey = randomRef('legacy-fund')
      await pool.query('INSERT INTO operation_requests (request_key,action,user_id,status,response_json) VALUES (?,?,?,1,?)',
        [oldKey, action + suffix, userId, JSON.stringify(legacy)])
      const replay = await post(path, body, oldKey)
      log.assert(action + (suffix ? ' 旧指纹' : ' 旧裸动作') + ' 成功回执沿用', replay.status === 201 && isDeepStrictEqual(replay.data.data, legacy))
      if (path === 'other-transactions') {
        const long = { ...body, partyName: '合'.repeat(101) }
        const old = await post(path, long, oldKey)
        log.assert('旧版丢弃的超长对方单位不妨碍原键回放' + (suffix ? '指纹' : '裸动作'), old.status === 201 && isDeepStrictEqual(old.data.data, legacy))
        if (suffix) log.assert('旧版超长对方单位原键改金额仍冲突', (await post(path, { ...long, amount: 8 }, oldKey)).status === 409)
      }
      if (suffix) log.assert(action + ' 已有旧指纹时修改金额不能另入账', (await post(path, { ...body, amount: 8 }, oldKey)).status === 409)
    }
    const next = await post(path, body, randomRef('new-fund'))
    log.assert(action + ' 新键可再次入账', next.status === 201 && !isDeepStrictEqual(next.data.data, receipt))
  }
  const blank = await post('other-transactions', { ...other, partyName: '', amount: 1 }, null)
  const [blankRow] = await dbQuery(pool, 'SELECT party_name FROM finance_account_transactions WHERE id=?', [blank.data.data.id])
  log.assert('无键客户端与空对方单位仍可登记', blank.status === 201 && blankRow.party_name === null)
  const long = { ...other, partyName: '合'.repeat(101) }
  for (const [label, body, requestKey] of [
    ['平铺', long, randomRef('long')], ['无键', long, null], ['新版', { fundRequestVersion: 1, payload: long }, randomRef('long')],
  ]) {
    const invalid = await post('other-transactions', body, requestKey)
    log.assert(label + '新入账拒绝超长对方单位', invalid.status === 400 && invalid.data.code === 'VALIDATION_ERROR'
      && invalid.data.message === '对方单位最多 100 字')
  }
  for (const [path, data] of [
    ['accounts', { ...opening, openingBalance: 1e12 }],
    ['transfers', { ...transfer, amount: 1e12 }],
    ['other-transactions', { ...other, amount: 1e12 }],
    ['transfers', { ...transfer, happenedAt: '2025-02-29' }],
    ['other-transactions', { ...other, happenedAt: '2026-11-31' }],
    ['other-transactions', { ...other, partyName: 101 }],
  ]) {
    log.assert(path + ' 非法金额、业务日或对方单位类型返回明确拒绝', (await post(path, data, randomRef('invalid'))).status === 400)
  }
  log.assert('旧版回执与无效输入未额外入账，新键与无键各执行一次',
    Number((await getAccount(pool, from.id)).current_balance) === 300 && Number((await getAccount(pool, to.id)).current_balance) === 178.98)
  const max = await post('accounts', { ...opening, name: randomRef('上限'), openingBalance: 999999999999.99 }, randomRef('max'))
  const overflowKey = randomRef('overflow')
  const over = await post('transfers', { ...transfer, toAccountId: max.data.data.id, amount: 0.01 }, overflowKey)
  log.assert('最大合法金额允许，转入余额超限时两侧均未写入且可确认失败', max.status === 201 && over.status === 400
    && (await status('finance.transfer.create', overflowKey)).data.data?.status === 'failed'
    && Number((await getAccount(pool, from.id)).current_balance) === 300)
  const largeAccounts = []
  for (const [openingBalance, direction, expected] of [
    [100000000000.01, 1, '100000000000.0200'],
    [100000000000.02, 2, '100000000000.0100'],
  ]) {
    const opened = await post('accounts', { ...opening, name: randomRef('大额核对'), openingBalance }, randomRef('large'))
    const accountId = opened.data.data.id
    const movement = await post('other-transactions', {
      ...other, accountId, direction, amount: 0.01, counterpartAccountCode: direction === 1 ? '银行利息' : '手续费',
    }, randomRef('cent'))
    const [row] = await dbQuery(pool, 'SELECT CAST(current_balance AS CHAR) AS balance FROM finance_accounts WHERE id=?', [accountId])
    log.assert(`大额账户${direction === 1 ? '收入' : '支出'}一分按原值记账`,
      opened.status === 201 && movement.status === 201 && row.balance === expected)
    largeAccounts.push(accountId)
  }
  for (const query of ['', '?resultFormat=legacy', '?resultFormat=counts&resultFormat=legacy']) {
    const old = await http.get(consistencyEndpoint + query, { token })
    log.assert('余额自检拒绝未明确支持服务端计数的请求 ' + (query || '旧页面'),
      old.status === 409 && old.data.code === 'ACCOUNT_CONSISTENCY_CLIENT_UPDATE_REQUIRED'
      && old.data.data == null && /更新客户端/.test(old.data.message))
  }
  for (const url of [consistencyEndpoint, consistencyCounts]) {
    log.assert('自检先校验登录和查看权 ' + url, (await http.get(url, {})).status === 401
      && (await http.get(url, { token: warehouseToken })).status === 403)
  }
  const afterCents = await http.get(consistencyCounts, { token })
  log.assert('余额自检不会把大额账户的分位加减当作账实差异', afterCents.ok
    && afterCents.data.data.checked >= largeAccounts.length
    && !afterCents.data.data.mismatches.some(r => largeAccounts.includes(r.id)))
  const noAccessKey = randomRef('revoked')
  await pool.query('INSERT INTO operation_requests (request_key,action,user_id,status,response_json) VALUES (?,?,?,1,?)',
    [noAccessKey, 'finance.other.create', warehouseUser.id, JSON.stringify(txn)])
  log.assert('权限撤销后宽前缀不能取回本人资金结果', (await status('finance', noAccessKey, warehouseToken)).status === 403)
  const logs = await dbQuery(pool, `SELECT path, COUNT(*) AS n, COUNT(request_body) AS bodies
    FROM operation_logs WHERE user_id=? AND id>? AND method='POST' AND path IN (?) GROUP BY path`,
  [userId, before.lastId, ['/api/finance/accounts', '/api/finance/transfers', '/api/finance/other-transactions']])
  log.assert('三种资金写入成功和拒绝均有操作记录且不存表单', logs.length === 3 && logs.every(r => Number(r.n) >= 10 && Number(r.bodies) === 0))
  const editPath = '/api/Finance/Accounts/' + from.id + '/'
  const valid = await http.put(editPath, { token, json: { ...opening, isActive: true } })
  const invalid = await http.put(editPath, { token, json: { ...opening, type: 99 } })
  const edits = await dbQuery(pool, 'SELECT request_body,status_code FROM operation_logs WHERE user_id=? AND id>? AND method=? AND path=? ORDER BY id',
    [userId, before.lastId, 'PUT', editPath])
  log.assert('编辑账户含大小写及尾斜线的路径也只保存操作结果', valid.status === 200 && invalid.status === 400
    && edits.length === 2 && Number(edits[0].status_code) === 200 && Number(edits[1].status_code) === 400 && edits.every(row => row.request_body == null))
}

// ── 1. 资金账户与流水投影 ─────────────────────────────────────────────────────

async function scenarioAccountProjection(ctx, log, token) {
  log.section('资金账户：余额是流水的投影')
  const { http, pool } = ctx

  const created = await http.post('/api/finance/accounts', {
    token,
    json: { name: randomRef('账户').slice(0, 30), type: 2, openingBalance: 1000 },
  })
  log.assert('建资金账户成功', created.ok, `status=${created.status} ${JSON.stringify(created.data?.message || '')}`)
  const accountId = Number(created.data?.data?.id)
  const acc0 = await getAccount(pool, accountId)
  log.assert('期初余额即当前余额', money(acc0.current_balance) === 1000, `current=${acc0.current_balance}`)

  // 一笔收款（应收方向=钱进来）
  const party = randomRef('客户')
  const receipt = await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: { type: 2, partyName: party, amount: 300, paymentDate: today(), accountId, allocations: [] },
  })
  log.assert('收款单登记成功', receipt.ok, `status=${receipt.status} ${JSON.stringify(receipt.data?.message || '')}`)

  const acc1 = await getAccount(pool, accountId)
  log.assert('★ 收款后账户余额 = 期初 + 收入', money(acc1.current_balance) === 1300, `current=${acc1.current_balance}`)

  const txns = await dbQuery(pool,
    'SELECT * FROM finance_account_transactions WHERE account_id=? ORDER BY id DESC LIMIT 1', [accountId])
  log.assert('流水方向为收入(1)且金额一致',
    txns.length === 1 && Number(txns[0].direction) === 1 && money(txns[0].amount) === 300,
    JSON.stringify(txns[0] || null))
  log.assert('流水 balance_after 与账户余额一致',
    money(txns[0].balance_after) === 1300, `balance_after=${txns[0]?.balance_after}`)

  const consistency = await http.get(consistencyCounts, { token })
  log.assert('账户一致性检查无差异',
    consistency.ok && Number(consistency.data?.data?.mismatchCount) === 0,
    JSON.stringify(consistency.data?.data || null))

  // 仅改本测试账户的投影。自检仍须识别小于一分的历史差异，不能放宽阈值。
  await pool.query('UPDATE finance_accounts SET current_balance=1300.0001 WHERE id=?', [accountId])
  const fractional = await http.get(consistencyCounts, { token })
  log.assert('自检能识别四位金额最小单位的差异', fractional.ok && fractional.data.data.mismatches.some(
    r => r.id === accountId && r.recorded === 1300.0001 && r.expected === 1300,
  ))
  // ★ 投影的硬证明：把缓存列篡改成错值，再走一笔真实业务，余额必须被全量重算回来。
  // 若实现是「读余额→加减→写回」，错值会被继承下去（1300→9999→10299）。
  await pool.query('UPDATE finance_accounts SET current_balance=9999 WHERE id=?', [accountId])
  const tampered = await http.get(consistencyCounts, { token })
  log.assert('篡改余额后一致性检查能报出差异',
    Number(tampered.data?.data?.mismatchCount) >= 1,
    JSON.stringify(tampered.data?.data?.mismatches || null))

  await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: { type: 2, partyName: party, amount: 200, paymentDate: today(), accountId, allocations: [] },
  })
  const acc2 = await getAccount(pool, accountId)
  log.assert('★ 余额被全量重算回正确值（而非在错值上累加）',
    money(acc2.current_balance) === 1500,
    `current=${acc2.current_balance}（累加实现会得到 10199）`)

  // 余额调整：补差额流水，不直接改余额
  const adjusted = await http.post(`/api/finance/accounts/${accountId}/adjust`, {
    token, headers: { 'X-Request-Key': randomRef('KEY') },
    json: { expectedBalance: 1500, targetBalance: 1600, remark: 'smoke 调整' },
  })
  log.assert('余额调整成功', adjusted.ok, `status=${adjusted.status}`)
  const adjTxn = await dbQuery(pool,
    'SELECT * FROM finance_account_transactions WHERE account_id=? AND biz_type=4 ORDER BY id DESC LIMIT 1', [accountId])
  log.assert('★ 调整走的是差额流水（biz_type=4，金额=差额100）',
    adjTxn.length === 1 && money(adjTxn[0].amount) === 100 && Number(adjTxn[0].direction) === 1,
    JSON.stringify(adjTxn[0] || null))
  const acc3 = await getAccount(pool, accountId)
  log.assert('调整后余额等于目标值', money(acc3.current_balance) === 1600, `current=${acc3.current_balance}`)

  // 有流水后的两道保护
  const reopen = await http.put(`/api/finance/accounts/${accountId}`, {
    token,
    json: { name: acc3.name, type: 2, openingBalance: 5000, isActive: true },
  })
  log.assert('★ 有流水后不允许改期初余额', reopen.status === 409, `status=${reopen.status}`)
  const removed = await http.delete(`/api/finance/accounts/${accountId}`, { token })
  log.assert('★ 有流水的账户不允许删除', removed.status === 409, `status=${removed.status}`)

  return { accountId }
}

// ── 2. 收款核销：一笔汇款冲多单 / 部分核销 / 预收款 ───────────────────────────

async function scenarioReceiptAllocation(ctx, log, token, accountId) {
  log.section('收款核销：一笔汇款冲多单、部分核销、预收款')
  const { http, pool } = ctx
  const party = randomRef('客户')

  const r1 = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 100 })
  const r2 = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 200 })
  const r3 = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 500 })

  // 汇款 400：r1 全额 100 + r2 全额 200 + r3 部分 50，剩 50 挂在单上（预收款）
  const res = await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: {
      type: 2, partyName: party, amount: 400, paymentDate: today(), accountId,
      allocations: [
        { recordId: r1, amount: 100 },
        { recordId: r2, amount: 200 },
        { recordId: r3, amount: 50 },
      ],
    },
  })
  log.assert('一笔汇款核销三单成功', res.ok, `status=${res.status} ${JSON.stringify(res.data?.message || '')}`)
  const receiptId = Number(res.data?.data?.id)

  const [a, b, c] = [await getRecord(pool, r1), await getRecord(pool, r2), await getRecord(pool, r3)]
  log.assert('★ 全额核销的两单已收清(status=3)、余额为 0',
    Number(a.status) === 3 && money(a.balance) === 0 && Number(b.status) === 3 && money(b.balance) === 0,
    `r1=${a.status}/${a.balance} r2=${b.status}/${b.balance}`)
  log.assert('★ 部分核销的单为部分收(status=2)、余额 450',
    Number(c.status) === 2 && money(c.balance) === 450 && money(c.paid_amount) === 50,
    `r3 status=${c.status} paid=${c.paid_amount} balance=${c.balance}`)

  const [rec] = await dbQuery(pool, 'SELECT * FROM payment_receipts WHERE id=?', [receiptId])
  log.assert('★ 汇款单为部分核销(status=2)、余额 50（即预收款）',
    Number(rec.status) === 2 && money(rec.settled_amount) === 350 && money(rec.balance) === 50,
    `status=${rec.status} settled=${rec.settled_amount} balance=${rec.balance}`)

  const entries = await dbQuery(pool, 'SELECT * FROM payment_entries WHERE receipt_id=?', [receiptId])
  log.assert('三条核销明细各自落到对应账款', entries.length === 3, `entries=${entries.length}`)
  const traced = await http.get(`/api/payments/${r1}/entries?trace=1`, { token })
  const originalEntries = traced.data?.data
  log.assert('收款追查按原账款返回同一收款单中仅属于该账款的分录',
    traced.ok && originalEntries?.length === 1 && originalEntries[0].recordId === r1
      && originalEntries[0].receiptId === receiptId && originalEntries[0].receiptNo === rec.receipt_no && originalEntries[0].amount === 100,
    `status=${traced.status}`)

  // 预收款余额继续核销
  const settled = await http.post(`/api/payments/receipts/${receiptId}/settle`, {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: { allocations: [{ recordId: r3, amount: 50 }] },
  })
  log.assert('用预收余额继续核销成功', settled.ok, `status=${settled.status} ${JSON.stringify(settled.data?.message || '')}`)
  const [rec2] = await dbQuery(pool, 'SELECT * FROM payment_receipts WHERE id=?', [receiptId])
  log.assert('★ 汇款单核销完毕(status=3)、余额归零',
    Number(rec2.status) === 3 && money(rec2.balance) === 0,
    `status=${rec2.status} balance=${rec2.balance}`)
  const c2 = await getRecord(pool, r3)
  log.assert('账款累计已收 100、仍为部分收', money(c2.paid_amount) === 100 && Number(c2.status) === 2,
    `paid=${c2.paid_amount} status=${c2.status}`)

  // 核销完的单不能再核销
  const over = await http.post(`/api/payments/receipts/${receiptId}/settle`, {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: { allocations: [{ recordId: r3, amount: 10 }] },
  })
  log.assert('★ 已核销完的汇款单不能再核销', over.status === 400, `status=${over.status}`)

  return { party, openRecordId: r3 }
}

async function seedGuardedReceiptTargets(ctx, settlementType, totals) {
  const { pool, warehouse, customer } = ctx
  const targets = []
  for (const total of totals) {
    // 核销测试需要已有的销售来源。模拟历史应收时沿用其空 cash_policy，独立于实际出库金额的冻结流程。
    const orderNo = randomRef('ARSALE')
    const [sale] = await pool.query(
      `INSERT INTO sale_orders(order_no,customer_id,customer_name,warehouse_id,warehouse_name,status,total_amount,operator_id,operator_name,cash_policy)
         VALUES (?,?,?,?,?,3,?,1,'核销测试',NULL)`,
      [orderNo, customer.id, customer.name, warehouse.id, warehouse.name, total],
    )
    const orderId = sale.insertId
    const [record] = await pool.query(
      'INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,paid_amount,balance,status,settlement_type) VALUES (2,?,?,?,?,0,?,1,?)',
      [orderId, orderNo, customer.name, total, total, settlementType],
    )
    targets.push({ recordId: record.insertId, orderId, orderNo, balanceCents: total * 100, paidCents: 0, totalCents: total * 100 })
  }
  return targets
}

async function scenarioConflictingReceiptParty(ctx, log, token, accountId) {
  log.section('原单归属冲突不能向其他客户登记并核销')
  const { http, pool, customer } = ctx
  const [other] = await pool.query('INSERT INTO sale_customers(code,name) VALUES(LEFT(UUID(),30),?)', [customer.name])
  const [{ recordId }] = await seedGuardedReceiptTargets(ctx, 1, [12])
  const before = money((await getAccount(pool, accountId)).current_balance)
  const create = () => http.post('/api/payments/receipts', options)
  const options = { token, headers: { 'X-Request-Key': randomRef('KEY') },
    json: { type: 2, partyName: customer.name, amount: 4.02, paymentDate: today(), accountId, allocations: [{ recordId, amount: 4.02 }] } }
  await pool.query('UPDATE payment_records SET party_id=? WHERE id=?', [other.insertId, recordId])
  try {
    const blocked = await create()
    const [[entries]] = await pool.query('SELECT COUNT(*) n FROM payment_entries WHERE record_id=?', [recordId])
    log.assert('同名客户与销售来源编号冲突时整次拒绝，账户和原账款不动',
      blocked.status === 409 && blocked.data?.code === 'PAYMENT_PARTY_CONFLICT' && Number(entries.n) === 0
      && money((await getRecord(pool, recordId)).balance) === 12
      && money((await getAccount(pool, accountId)).current_balance) === before, 'status=' + blocked.status)
  } finally { await pool.query('UPDATE payment_records SET party_id=NULL WHERE id=?', [recordId]) }
  const accepted = await create()
  const replayed = await create()
  const [rows] = await pool.query(
    'SELECT r.party_id FROM payment_receipts r JOIN payment_entries e ON e.receipt_id=r.id WHERE e.record_id=?', [recordId])
  log.assert('恢复来源后原请求可重试，重放只核销一笔到正确客户',
    accepted.ok && replayed.ok && rows.length === 1 && Number(rows[0].party_id) === Number(customer.id)
    && money((await getRecord(pool, recordId)).balance) === 7.98
    && money((await getAccount(pool, accountId)).current_balance) === money(before + 4.02))
}

async function scenarioGuardedReceiptAllocation(ctx, log, token, accountId) {
  log.section('原收款单核销预览：锁内验证目标与回执重放')
  const { http, pool, customer } = ctx
  const targets = await seedGuardedReceiptTargets(ctx, 1, [20, 30])
  const registered = await http.post('/api/payments/receipts', { token, headers: { 'X-Request-Key': randomRef('KEY') },
    json: { type: 2, partyId: customer.id, partyName: customer.name, amount: 10, paymentDate: today(), accountId } })
  if (!registered.ok) throw new Error('无法登记带客户编号的收款夹具')
  const { id, receiptNo } = registered.data.data
  const endpoint = '/api/payments/receipts/' + id + '/settle'
  const json = { allocations: targets.map(({ recordId }) => ({ recordId, amount: 2.01 })),
    expectedAllocation: { partyId: customer.id, receiptNo, receiptBalanceCents: 1000, settledCents: 0, targets } }
  const mismatched = { ...json, expectedAllocation: { ...json.expectedAllocation,
    targets: [targets[0], { ...targets[1], balanceCents: 2900, paidCents: 100 }] } }
  const stale = await http.post(endpoint, { token, headers: { 'X-Request-Key': randomRef('KEY') }, json: mismatched })
  const readReceipt = () => http.get('/api/payments/receipts/' + id, { token })
  const before = (await readReceipt()).data?.data
  const firstRecord = await getRecord(pool, targets[0].recordId)
  log.assert('第二笔预览过期时整次核销回滚',
    stale.status === 409 && stale.data?.code === 'RECEIPT_ALLOCATION_PREVIEW_CONFLICT'
    && before?.balance === 10 && before?.settlements?.length === 0 && money(firstRecord.paid_amount) === 0,
    `status=${stale.status}`)
  const options = { token, headers: { 'X-Request-Key': randomRef('KEY') }, json }
  const succeeded = await http.post(endpoint, options)
  const replayed = await http.post(endpoint, options)
  const after = (await readReceipt()).data?.data
  log.assert('最新逐单预览提交并按原键重放只写两个分录',
    succeeded.ok && replayed.ok && JSON.stringify(succeeded.data?.data) === JSON.stringify(replayed.data?.data)
    && after?.settledAmount === 4.02 && after?.balance === 5.98 && after?.settlements?.length === 2,
    `status=${succeeded.status}/${replayed.status}, balance=${after?.balance}`)
}

async function scenarioGuardedMonthlyAllocation(ctx, log, token, accountId) {
  log.section('月结原对账单核销预览：完整明细约束和同键回放')
  const { http, customer } = ctx
  const targets = await seedGuardedReceiptTargets(ctx, 2, [11, 27])
  const created = await http.post('/api/payments/statements', { token,
    json: { type: 2, partyName: customer.name, recordIds: targets.map(row => row.recordId) } })
  if (!created.ok) throw new Error('无法创建合成月结对账单')
  const endpoint = '/api/payments/statements/' + created.data.data.id
  const locked = await http.post(endpoint + '/confirm', { token })
  if (!locked.ok) throw new Error('无法确认合成月结对账单')
  const detail = () => http.get(endpoint + '?trace=1', { token })
  const before = (await detail()).data.data
  const registered = await http.post('/api/payments/receipts', { token, headers: { 'X-Request-Key': randomRef('KEY') },
    json: { type: 2, partyId: customer.id, partyName: customer.name, amount: 18, paymentDate: today(), accountId } })
  if (!registered.ok) throw new Error('无法登记月结核销夹具收款')
  const receipt = registered.data.data
  const settle = (json, key = randomRef('KEY')) => http.post('/api/payments/receipts/' + receipt.id + '/settle',
    { token, headers: { 'X-Request-Key': key }, json })
  const snapshot = { partyId: customer.id, receiptNo: receipt.receiptNo, receiptBalanceCents: 1800, settledCents: 0,
    statement: { id: before.id, no: before.statementNo, totalCents: 3800, paidCents: 0, balanceCents: 3800,
      confirmedAt: new Date(before.confirmedAt).toISOString() }, targets }
  const stale = await settle({ allocations: [{ statementId: before.id, amount: 1 }], expectedAllocation: {
    ...snapshot, targets: [targets[0], { ...targets[1], balanceCents: 2600, paidCents: 100 }],
  } })
  log.assert('月结第二笔应收过期，即使本次只冲第一笔，也拒绝并保持零明细',
    stale.status === 409 && stale.data?.code === 'RECEIPT_ALLOCATION_PREVIEW_CONFLICT'
    && (await detail()).data.data.trace.entries.length === 0, `status=${stale.status}`)
  const orderConflict = await settle({ allocations: [{ statementId: before.id, amount: 1 }],
    expectedAllocation: { ...snapshot, targets: [...targets].reverse() } })
  log.assert('月结预览核销顺序与当前老账顺序不符时拒绝',
    orderConflict.status === 409 && orderConflict.data?.code === 'RECEIPT_ALLOCATION_PREVIEW_CONFLICT'
    && (await detail()).data.data.trace.entries.length === 0, `status=${orderConflict.status}`)
  const key = randomRef('KEY')
  const payload = { allocations: [{ statementId: before.id, amount: 12.34 }], expectedAllocation: snapshot }
  const success = await settle(payload, key)
  const replay = await settle(payload, key)
  const after = (await detail()).data.data
  const applied = success.data?.data?.applied
  log.assert('月结分配按老账顺序落明细，同键只返回原结果',
    success.ok && replay.ok && JSON.stringify(replay.data?.data) === JSON.stringify(success.data?.data)
      && applied?.length === 2 && applied[0].amount === 11 && applied[1].amount === 1.34
      && after.balance === 25.66 && after.trace.entries.length === 2
      && after.trace.entries.every(row => row.statementId === before.id && row.receiptId === receipt.id),
    `status=${success.status}/${replay.status}, balance=${after.balance}`)
}

async function scenarioAllocationGuards(ctx, log, token, accountId) {
  log.section('核销的四道闸门：超额 / 往来方 / 类型 / 未确认应付')
  const { http, pool } = ctx
  const party = randomRef('客户')
  const other = randomRef('别家')

  const rec = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 100 })
  const otherRec = await seedRecord(http, token, pool, { type: 2, partyName: other, amount: 100 })
  const payable = await seedRecord(http, token, pool, { type: 1, partyName: party, amount: 100, confirmStatus: 0 })

  const overAmount = await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: {
      type: 2, partyName: party, amount: 500, paymentDate: today(), accountId,
      allocations: [{ recordId: rec, amount: 300 }],
    },
  })
  log.assert('★ 核销额超出账款余额被拒', overAmount.status === 400,
    `status=${overAmount.status} ${JSON.stringify(overAmount.data?.message || '')}`)

  const wrongParty = await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: {
      type: 2, partyName: party, amount: 100, paymentDate: today(), accountId,
      allocations: [{ recordId: otherRec, amount: 100 }],
    },
  })
  log.assert('★ 核销到别家往来方的账款被拒', wrongParty.status === 400,
    `status=${wrongParty.status} ${JSON.stringify(wrongParty.data?.message || '')}`)

  const wrongType = await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: {
      type: 2, partyName: party, amount: 100, paymentDate: today(), accountId,
      allocations: [{ recordId: payable, amount: 100 }],
    },
  })
  log.assert('★ 收款单核销到应付账款被拒（类型不符）', wrongType.status === 400,
    `status=${wrongType.status} ${JSON.stringify(wrongType.data?.message || '')}`)

  const unconfirmed = await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: {
      type: 1, partyName: party, amount: 100, paymentDate: today(), accountId,
      allocations: [{ recordId: payable, amount: 100 }],
    },
  })
  log.assert('★ 未经财务确认的应付不允许出款核销', unconfirmed.status === 409,
    `status=${unconfirmed.status} ${JSON.stringify(unconfirmed.data?.message || '')}`)

  // 闸门拒绝后不应留下任何副作用（整个事务回滚）
  const after = await getRecord(pool, rec)
  log.assert('被拒的核销没有留下痕迹（账款未动）',
    money(after.paid_amount) === 0 && Number(after.status) === 1,
    `paid=${after.paid_amount} status=${after.status}`)
}

// 两个汇款入口共用核销事务。故意让现结行的主键较小，验证后续月结拒绝会回滚前一行和资金流水。
async function scenarioMonthlyReceiptRoute(ctx, log, token, accountId, userId) {
  const { http, pool } = ctx
  const { creationFingerprint } = require('../backend/src/utils/operationRequest')
  const post = (path, json, key = randomRef('KEY')) =>
    http.post('/api/payments/' + path, { token, headers: { 'X-Request-Key': key }, json })
  const rows = (sql, ...args) => dbQuery(pool, sql, args)
  for (const type of [1, 2]) {
    const label = type === 1 ? '应付' : '应收'
    log.section(label + '月结账款经对账单分配，禁止直接指定账款')
    const partyName = randomRef('月结' + label)
    const cashId = await seedRecord(http, token, pool, { type, partyName, amount: 1 })
    const monthlyId = await seedRecord(http, token, pool, { type, partyName, amount: 5, settlementType: 2 })
    const ids = [cashId, monthlyId]
    const base = { type, partyName, amount: 3, paymentDate: today(), accountId }
    const advance = await post('receipts', base)
    const receiptId = Number(advance.data?.data?.id)
    log.assert('空分配可登记，现结行先于月结行取得锁', advance.status === 201 && receiptId > 0 && cashId < monthlyId)
    const continuation = 'receipts/' + receiptId + '/settle'
    const snapshot = () => Promise.all([
      rows('SELECT current_balance FROM finance_accounts WHERE id=?', accountId),
      rows('SELECT id,amount,balance_after FROM finance_account_transactions WHERE account_id=? ORDER BY id', accountId),
      rows('SELECT id,status,settlement_type,paid_amount,balance FROM payment_records WHERE id IN (?) ORDER BY id', ids),
      rows('SELECT id,settled_amount,balance,status FROM payment_receipts WHERE type=? AND party_name=? ORDER BY id', type, partyName),
      rows('SELECT id,amount,statement_id FROM payment_entries WHERE record_id IN (?) ORDER BY id', ids),
      rows('SELECT id FROM payment_record_events WHERE payment_record_id IN (?) ORDER BY id', ids),
      rows('SELECT id,delta FROM party_ledger_events WHERE type=? AND party_name=? ORDER BY id', type, partyName),
      rows('SELECT id,status,settled_amount,balance FROM reconciliation_statements WHERE type=? AND party_name=? ORDER BY id', type, partyName),
    ])
    async function rejectBare(stage, code) {
      const allocations = [{ recordId: monthlyId, amount: 1 }, { recordId: cashId, amount: 1 }]
      for (const [path, body] of [['receipts', base], [continuation, {}]]) {
        const before = await snapshot()
        const key = randomRef('KEY')
        const res = await post(path, { ...body, allocations }, key)
        const action = path === 'receipts' ? '新建' : '继续'
        log.assert(stage + action + '按账款核销被拒', res.status === 409 && res.data?.code === code)
        const changes = await rows('SELECT id FROM operation_requests WHERE request_key=? AND user_id=?', key, userId)
        log.assert(stage + action + '原子回滚资金、明细、往来、事件及请求记录', changes.length === 0 && isDeepStrictEqual(await snapshot(), before))
      }
    }
    await rejectBare('未对账', 'MONTHLY_PAYMENT_REQUIRES_STATEMENT')
    const draft = await post('statements', { type, partyName, recordIds: [monthlyId] })
    const statementId = Number(draft.data?.data?.id)
    log.assert('月结生成草稿', draft.status === 201 && statementId > 0)
    await rejectBare('草稿', 'STATEMENT_DRAFT_NOT_SETTLEABLE')
    log.assert('月结对账确认', (await post('statements/' + statementId + '/confirm', {})).ok)
    await rejectBare('已确认', 'MONTHLY_PAYMENT_REQUIRES_STATEMENT')
    const first = await post('receipts', { ...base, allocations: [
      { recordId: cashId, amount: 1 }, { statementId, amount: 2, itemAllocations: [{ recordId: monthlyId, amount: 2 }] },
    ] })
    const second = await post(continuation, { allocations: [{ statementId, amount: 3 }] })
    log.assert('现结与合法月结自选明细可同批，继续按对账单顺序核清', first.status === 201 && second.status === 200
      && first.data.data.balance === 0 && second.data.data.balance === 0)
    const links = await rows('SELECT record_id,statement_id,amount FROM payment_entries WHERE record_id IN (?) ORDER BY id', ids)
    log.assert('现结无对账单，两笔月结都指向原对账单', isDeepStrictEqual(
      links.map(r => [Number(r.record_id), r.statement_id == null ? null : Number(r.statement_id), Number(r.amount)]),
      [[cashId, null, 1], [monthlyId, statementId, 2], [monthlyId, statementId, 3]]))
    const settled = await post('receipts', { ...base, allocations: [{ recordId: monthlyId, amount: 1 }] })
    log.assert('已结清账款保留原拒绝原因', settled.status === 400 && /已结清/.test(settled.data.message))
    // 仅合成旧版本成功回执。模拟历史按账款请求重送，不能把回放当成本次重新核销。
    const oldBody = { ...base, allocations: [{ recordId: cashId, amount: 1 }, { recordId: monthlyId, amount: 2 }] }
    const beforeReplay = await snapshot()
    for (const [path, action, suffix, body, result] of [
      ['receipts', 'payment.receipt.create', creationFingerprint(oldBody), oldBody, first],
      [continuation, 'payment.receipt.settle', receiptId, { allocations: [{ recordId: monthlyId, amount: 3 }] }, second],
    ]) {
      for (const originalAction of [action, action + '.' + suffix]) {
        const key = randomRef('KEY')
        const original = result.data.data
        await pool.query('INSERT INTO operation_requests (request_key,action,user_id,status,response_json,resource_type,resource_id) VALUES (?,?,?,1,?,?,?)',
          [key, originalAction, userId, JSON.stringify(original), 'payment_receipt', original.id])
        const replay = await post(path, body, key)
        log.assert(action + ' 旧成功键仅返回原回执', replay.status === result.status
          && isDeepStrictEqual(replay.data.data, original) && isDeepStrictEqual(await snapshot(), beforeReplay))
      }
    }
  }
}

async function scenarioConfirmationPreview(ctx, log, token) {
  log.section('应付确认核对当前金额和明细')
  const { http, pool } = ctx
  const partyName = randomRef('核对供应商')
  const ids = []
  for (const amount of [10, 20, 30]) {
    ids.push(await seedRecord(http, token, pool, { type: 1, partyName, amount, confirmStatus: 0 }))
  }
  const list = async () => {
    const r = await http.get('/api/payments?type=1&includeConfirmation=1&partyName=' + encodeURIComponent(partyName), { token })
    return ids.map(id => ({ id, ...r.data.data.list.find(x => x.id === id).confirmationPreview }))
  }
  const single = async id => (await http.get('/api/payments/' + id + '/settlement-detail', { token })).data.data.record.confirmationPreview
  const post = (id, expectedConfirmation) => http.post('/api/payments/' + id + '/confirm', { token, json: { expectedConfirmation } })
  const batch = expectedConfirmations => http.post('/api/payments/batch-confirm', { token, json: { ids, expectedConfirmations } })
  const initial = await list()
  const last = ids[2]
  const before = await single(last)
  log.assert('页面和明细采用同一份四位金额和版本', before.totalAmount === '30.0000'
    && /^[a-f0-9]{64}$/.test(before.version) && initial[2].version === before.version)
  // 仅调整合成待确认记录的历史小数。实际分次采购入库另走完整业务接口验收。
  await pool.query("UPDATE payment_records SET total_amount='30.0001',balance='30.0001' WHERE id=?", [last])
  for (const preview of [null, { ...before, totalAmount: 30 }, { ...before, totalAmount: '30.00001' }, { ...before, version: 'bad' }]) {
    log.assert('损坏的单条确认信息不能降级成旧版请求', (await post(last, preview)).status === 400)
  }
  for (const preview of [null, [], initial.slice(1), [...initial, initial[0]], [initial[0], initial[0], initial[2]]]) {
    log.assert('缺项或重复绑定的批量确认无效', (await batch(preview)).status === 400)
  }
  for (const res of [await post(last, before), await batch(initial)]) {
    log.assert('同一账款历史金额即使只变化万分之一也要重核', res.status === 409 && res.data?.code === 'PAYMENT_CONFIRMATION_CHANGED')
  }
  const counts = async () => {
    const [[r]] = await pool.query(`SELECT SUM(confirm_status) AS approvals,
        (SELECT COUNT(*) FROM payment_record_events WHERE payment_record_id IN (?)
          AND title IN ('应付结算批量确认','应付结算已财务确认')) AS events,
        (SELECT COUNT(*) FROM payment_entries WHERE record_id IN (?)) AS entries
      FROM payment_records WHERE id IN (?)`, [ids, ids, ids])
    return [Number(r.approvals), Number(r.events), Number(r.entries)].join(',')
  }
  log.assert('末笔冲突没有先提交前两笔、确认事件或资金明细', await counts() === '0,0,0')
  const latest = await single(last)
  log.assert('刷新后可明确确认原历史金额', latest.totalAmount === '30.0001' && latest.version !== before.version && (await post(last, latest)).ok)
  const fresh = await list()
  const result = await batch([fresh[0], fresh[1], { id: last, ...latest }])
  log.assert('跳过同事已经确认的应付，其余两笔同批提交', result.ok && result.data.data.requested === 3 && result.data.data.confirmed === 2)
  log.assert('每笔仅一次确认且没有资金出入', await counts() === '3,3,0')
}

async function scenarioMonthlyPayableConfirmation(ctx, log, adminToken) {
  log.section('月结应付财务确认：后端权限与重复确认')
  const { http, pool } = ctx
  const recordId = await seedRecord(http, adminToken, pool, {
    type: 1, partyName: randomRef('月结供应商'), amount: 50,
    settlementType: 2, confirmStatus: 0,
  })
  const { token: limitedToken } = await login(http, 'smoke_limited', 'SmokeLimited123!')
  log.assert('受限账号登录成功', !!limitedToken)
  const denied = await http.post(`/api/payments/${recordId}/confirm`, { token: limitedToken })
  log.assert('★ 无 payment.confirm 的账号直调确认接口返回 403', denied.status === 403, `status=${denied.status}`)
  const [before] = await dbQuery(pool, 'SELECT confirm_status FROM payment_records WHERE id=?', [recordId])
  log.assert('越权尝试不改变确认状态', Number(before.confirm_status) === 0)
  const confirmed = await http.post(`/api/payments/${recordId}/confirm`, { token: adminToken })
  log.assert('有权账号可确认月结应付', confirmed.ok, `status=${confirmed.status}`)
  const repeated = await http.post(`/api/payments/${recordId}/confirm`, { token: adminToken })
  log.assert('★ 重复确认返回 409', repeated.status === 409, `status=${repeated.status}`)
  const [[after]] = await pool.query('SELECT confirm_status, COUNT(*) AS n FROM payment_records WHERE id=?', [recordId])
  log.assert('确认后状态唯一且无重复账款', Number(after.confirm_status) === 1 && Number(after.n) === 1)
}

// ── 3. 幂等重放 ───────────────────────────────────────────────────────────────

async function scenarioIdempotency(ctx, log, token, accountId) {
  log.section('幂等：连点两次 / 断网重试不重复扣钱')
  const { http, pool } = ctx
  const party = randomRef('客户')
  const recordId = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 300 })
  const balanceBefore = money((await getAccount(pool, accountId)).current_balance)

  const key = randomRef('KEY')
  // 汇款 150 只核销 100，故意留 50 预收余额——下面 settle 的重放要用它。
  // 汇款单核销满后 settle 会被「已核销完的汇款单不能再核销」拦成 400（见场景 2），
  // 那是另一条规则，会把这里要验的幂等盖掉。
  const body = {
    type: 2, partyName: party, amount: 150, paymentDate: today(), accountId,
    allocations: [{ recordId, amount: 100 }],
  }
  const first = await http.post('/api/payments/receipts', { token, headers: { 'X-Request-Key': key }, json: body })
  const replay = await http.post('/api/payments/receipts', { token, headers: { 'X-Request-Key': key }, json: body })

  log.assert('首次登记成功', first.ok, `status=${first.status}`)
  log.assert('重放请求同样返回成功（返回原响应）', replay.ok, `status=${replay.status}`)
  log.assert('★ 重放返回的是同一张汇款单',
    Number(first.data?.data?.id) === Number(replay.data?.data?.id),
    `first=${first.data?.data?.id} replay=${replay.data?.data?.id}`)

  const rec = await getRecord(pool, recordId)
  log.assert('★ 账款只被核销了一次（paid=100 而非 200）',
    money(rec.paid_amount) === 100 && money(rec.balance) === 200,
    `paid=${rec.paid_amount} balance=${rec.balance}`)

  const receipts = await dbQuery(pool,
    'SELECT COUNT(*) AS n FROM payment_receipts WHERE party_name=?', [party])
  log.assert('★ 只落了一张汇款单', Number(receipts[0].n) === 1, `count=${receipts[0].n}`)

  const entries = await dbQuery(pool,
    'SELECT COUNT(*) AS n FROM payment_entries WHERE record_id=?', [recordId])
  log.assert('★ 只落了一条核销明细', Number(entries[0].n) === 1, `count=${entries[0].n}`)

  const balanceAfter = money((await getAccount(pool, accountId)).current_balance)
  log.assert('★ 账户只入账一次（余额只 +150）',
    balanceAfter === money(balanceBefore + 150),
    `before=${balanceBefore} after=${balanceAfter}`)

  // settle 的重放
  const receiptId = Number(first.data?.data?.id)
  const r2 = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 300 })
  const settleKey = randomRef('KEY')
  const settleBody = { allocations: [{ recordId: r2, amount: 50 }] }
  await http.post(`/api/payments/receipts/${receiptId}/settle`, {
    token, headers: { 'X-Request-Key': settleKey }, json: settleBody,
  })
  const settleReplay = await http.post(`/api/payments/receipts/${receiptId}/settle`, {
    token, headers: { 'X-Request-Key': settleKey }, json: settleBody,
  })
  log.assert('核销重放返回成功', settleReplay.ok, `status=${settleReplay.status}`)
  const settleAgain = json => http.post(`/api/payments/receipts/${receiptId}/settle`, {
    token, headers: { 'X-Request-Key': settleKey }, json,
  })
  for (const [change, payload] of [
    ['金额', { allocations: [{ recordId: r2, amount: 49.99 }] }],
    ['账款', { allocations: [{ recordId, amount: 50 }] }],
    ['日期', { ...settleBody, settleDate: '2025-01-01' }],
    ['核销方式', { allocations: [{ statementId: r2, amount: 50 }] }],
  ]) {
    const mismatch = await settleAgain(payload)
    log.assert('继续核销同键变更' + change + '不能误报成功',
      mismatch.status === 409 && mismatch.data?.code === 'REQUEST_BODY_CONFLICT', `status=${mismatch.status}`)
  }
  const same = await settleAgain({ allocations: [{ amount: 50, recordId: r2 }] })
  log.assert('冲突后核销原键且字段顺序不同仍回放原回执', same.ok && isDeepStrictEqual(same.data.data, settleReplay.data.data))
  const rec2 = await getRecord(pool, r2)
  log.assert('★ 核销重放没有重复扣（paid=50）', money(rec2.paid_amount) === 50, `paid=${rec2.paid_amount}`)
}

// ── 4. 汇总对账单 ─────────────────────────────────────────────────────────────

async function scenarioStatement(ctx, log, token, accountId) {
  log.section('汇总对账单：确认闸门 / 解锁闸门 / 核销投影')
  const { http, pool } = ctx
  const party = randomRef('月结客户')

  const m1 = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 300, settlementType: 2 })
  const m2 = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 700, settlementType: 2 })
  const cashRec = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 100, settlementType: 1 })

  const cand = await http.get(`/api/payments/statements/candidates?type=2&partyName=${encodeURIComponent(party)}`, { token })
  const candIds = (cand.data?.data || []).map(x => Number(x.id))
  log.assert('★ 待对账候选只含月结账款，不含现结',
    candIds.includes(m1) && candIds.includes(m2) && !candIds.includes(cashRec),
    `候选=${JSON.stringify(candIds)} 现结=${cashRec}`)

  const cashOnly = await http.post('/api/payments/statements', {
    token, json: { type: 2, partyName: party, recordIds: [cashRec] },
  })
  log.assert('★ 现结账款不允许进对账单', cashOnly.status === 400,
    `status=${cashOnly.status} ${JSON.stringify(cashOnly.data?.message || '')}`)

  const created = await http.post('/api/payments/statements', {
    token, json: { type: 2, partyName: party, recordIds: [m1, m2] },
  })
  log.assert('生成对账单成功', created.ok, `status=${created.status} ${JSON.stringify(created.data?.message || '')}`)
  const stId = Number(created.data?.data?.id)
  const [st0] = await dbQuery(pool, 'SELECT * FROM reconciliation_statements WHERE id=?', [stId])
  log.assert('对账单合计 = 下属账款合计、状态为草稿',
    money(st0.total_amount) === 1000 && Number(st0.status) === 1,
    `total=${st0.total_amount} status=${st0.status}`)

  const dup = await http.post('/api/payments/statements', {
    token, json: { type: 2, partyName: party, recordIds: [m1] },
  })
  log.assert('★ 同一笔账款不能进两张对账单', dup.status === 409,
    `status=${dup.status} ${JSON.stringify(dup.data?.message || '')}`)

  // 草稿单不能核销：明细还能改，此时收钱会对不上账
  const draftSettle = await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: {
      type: 2, partyName: party, amount: 100, paymentDate: today(), accountId,
      allocations: [{ statementId: stId, amount: 100 }],
    },
  })
  log.assert('★ 草稿态对账单不允许核销', draftSettle.status === 409,
    `status=${draftSettle.status} ${JSON.stringify(draftSettle.data?.message || '')}`)

  const confirmed = await http.post(`/api/payments/statements/${stId}/confirm`, { token })
  log.assert('确认对账单成功', confirmed.ok, `status=${confirmed.status}`)

  const removeLocked = await http.delete(`/api/payments/statements/${stId}/items/${m1}`, { token })
  log.assert('★ 已确认的对账单不能改明细', removeLocked.status === 409, `status=${removeLocked.status}`)

  const unlocked = await http.post(`/api/payments/statements/${stId}/unlock`, { token })
  log.assert('未核销时可以解锁回草稿', unlocked.ok, `status=${unlocked.status}`)
  await http.post(`/api/payments/statements/${stId}/confirm`, { token })

  // 部分核销 400：按账款创建时间从早到晚填满，m1(300) 全清 + m2 补 100
  const part = await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: {
      type: 2, partyName: party, amount: 400, paymentDate: today(), accountId,
      allocations: [{ statementId: stId, amount: 400 }],
    },
  })
  log.assert('对账单部分核销成功', part.ok, `status=${part.status} ${JSON.stringify(part.data?.message || '')}`)

  const [rm1, rm2] = [await getRecord(pool, m1), await getRecord(pool, m2)]
  log.assert('★ 对账单核销最终落到账款上（先清老账）',
    Number(rm1.status) === 3 && money(rm1.paid_amount) === 300 && money(rm2.paid_amount) === 100,
    `m1 paid=${rm1.paid_amount}/${rm1.status} m2 paid=${rm2.paid_amount}`)

  const [st1] = await dbQuery(pool, 'SELECT * FROM reconciliation_statements WHERE id=?', [stId])
  log.assert('★ 对账单已核销额是下属账款的汇总投影',
    money(st1.settled_amount) === 400 && money(st1.balance) === 600 && Number(st1.status) === 2,
    `settled=${st1.settled_amount} balance=${st1.balance} status=${st1.status}`)

  const unlockAfter = await http.post(`/api/payments/statements/${stId}/unlock`, { token })
  log.assert('★ 已有核销记录的对账单不允许解锁', unlockAfter.status === 409,
    `status=${unlockAfter.status} ${JSON.stringify(unlockAfter.data?.message || '')}`)

  // 核销剩余 600 → 对账单进入已核销
  const rest = await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: {
      type: 2, partyName: party, amount: 600, paymentDate: today(), accountId,
      allocations: [{ statementId: stId, amount: 600 }],
    },
  })
  log.assert('核销剩余额成功', rest.ok, `status=${rest.status} ${JSON.stringify(rest.data?.message || '')}`)
  const [st2] = await dbQuery(pool, 'SELECT * FROM reconciliation_statements WHERE id=?', [stId])
  log.assert('★ 全部核销后对账单进入已核销(status=3)、余额为 0',
    Number(st2.status) === 3 && money(st2.balance) === 0,
    `status=${st2.status} balance=${st2.balance}`)

  const overSettle = await http.post('/api/payments/receipts', {
    token,
    headers: { 'X-Request-Key': randomRef('KEY') },
    json: {
      type: 2, partyName: party, amount: 100, paymentDate: today(), accountId,
      allocations: [{ statementId: stId, amount: 100 }],
    },
  })
  log.assert('★ 已核销完的对账单不能再核销', overSettle.status === 400,
    `status=${overSettle.status} ${JSON.stringify(overSettle.data?.message || '')}`)

  // 月结快照不能通过旧直付接口绕过对账单，拒绝后仍可正常核销。
  const dpParty = randomRef('月结客户')
  const dp1 = await seedRecord(http, token, pool, { type: 2, partyName: dpParty, amount: 500, settlementType: 2 })
  const dpCreated = await http.post('/api/payments/statements', { token, json: { type: 2, partyName: dpParty, recordIds: [dp1] } })
  const dpStId = Number(dpCreated.data?.data?.id)
  await http.post(`/api/payments/statements/${dpStId}/confirm`, { token })
  for (const amount of [200, 300]) {
    const directPay = await http.post(`/api/payments/${dp1}/pay`, { token, headers: { 'X-Request-Key': randomRef('KEY') }, json: { amount, paymentDate: today(), accountId } })
    log.assert(`★ 月结直付${amount}明确拒绝`, directPay.status === 409 && directPay.data?.code === 'MONTHLY_PAYMENT_REQUIRES_STATEMENT', JSON.stringify(directPay.data))
  }
  const [unchanged] = await dbQuery(pool, 'SELECT paid_amount,balance FROM payment_records WHERE id=?', [dp1])
  const [noEntries] = await dbQuery(pool, 'SELECT COUNT(*) AS n FROM payment_entries WHERE record_id=?', [dp1])
  log.assert('月结拒绝直付后账款和付款明细不变', money(unchanged.paid_amount) === 0 && money(unchanged.balance) === 500 && Number(noEntries.n) === 0)
  const monthlyReceipt = await http.post('/api/payments/receipts', { token, headers: { 'X-Request-Key': randomRef('KEY') }, json: { type: 2, partyName: dpParty, amount: 500, paymentDate: today(), accountId, allocations: [{ statementId: dpStId, amount: 500 }] } })
  log.assert('★ 月结仍可通过对账单核销', monthlyReceipt.ok, JSON.stringify(monthlyReceipt.data))
  const [dpSt] = await dbQuery(pool, 'SELECT * FROM reconciliation_statements WHERE id=?', [dpStId])
  log.assert('★ 月结对账单核销后汇总与状态刷新', money(dpSt.settled_amount) === 500 && money(dpSt.balance) === 0 && Number(dpSt.status) === 3)

}

// ── 4b. 对账单口径：投影过期时四处必须同源 ────────────────────────────────────

async function scenarioStatementProjection(ctx, log, token) {
  log.section('对账单口径：投影过期时列表 / 详情抬头 / 详情明细 / 状态必须同源')
  const { http, pool } = ctx
  const party = randomRef('口径客户')

  const rec = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 800, settlementType: 2 })
  const created = await http.post('/api/payments/statements', { token, json: { type: 2, partyName: party, recordIds: [rec] } })
  log.assert('建单成功（口径用例夹具）', created.ok, `status=${created.status}`)
  const stId = Number(created.data?.data?.id)
  await http.post(`/api/payments/statements/${stId}/confirm`, { token })

  // 模拟「别的路径改了下属账款但没回刷对账单」——退货冲减应收、运费应付重算、直付都会这样。
  // 此时 reconciliation_statements 上的 total_amount/settled_amount/status 全是过期投影。
  await dbQuery(pool, 'UPDATE payment_records SET total_amount=1500, paid_amount=1500, balance=0 WHERE id=?', [rec])

  const detail = await http.get(`/api/payments/statements/${stId}`, { token })
  const head = detail.data?.data || {}
  const items = head.items || []
  const sumTotal = money(items.reduce((a, x) => a + Number(x.totalAmount || 0), 0))
  const sumPaid = money(items.reduce((a, x) => a + Number(x.paidAmount || 0), 0))
  // 修复前：抬头读存储投影（800/0/CONFIRMED），明细读实时值（1500/1500）——同一个响应自相矛盾
  log.assert('★ 详情抬头金额与自身明细实时值一致（修复前抬头读过期投影）',
    money(head.totalAmount) === sumTotal && money(head.settledAmount) === sumPaid,
    `抬头 total=${head.totalAmount} settled=${head.settledAmount} 明细合计=${sumTotal}/${sumPaid}`)
  log.assert('★ 已全额收回时状态必须是已核销(3)，不能与「余额 0」矛盾',
    money(head.balance) === 0 && Number(head.status) === 3,
    `balance=${head.balance} status=${head.status}`)

  const list = await http.get(`/api/payments/statements?keyword=${encodeURIComponent(head.statementNo || '')}`, { token })
  const row = (list.data?.data?.list || []).find(x => Number(x.id) === stId)
  log.assert('★ 列表行与详情抬头同源（金额 + 状态）',
    !!row && money(row.totalAmount) === money(head.totalAmount) && money(row.settledAmount) === money(head.settledAmount)
      && Number(row.status) === Number(head.status),
    `列表=${JSON.stringify(row && { t: row.totalAmount, s: row.settledAmount, st: row.status })} `
      + `详情=${JSON.stringify({ t: head.totalAmount, s: head.settledAmount, st: head.status })}`)
  await checkStatementStatusFilters(ctx, log, token, party, head.statementNo)
}

async function checkStatementStatusFilters({ http, pool }, log, token, party, firstNo) {
  const { Workbook } = require('../backend/node_modules/exceljs')
  // 上一张 800/0 的已确认单实时已结清。其余均为本轮独占的滞后快照，直接模拟历史数据，不执行资金动作。
  const expected = [[firstNo, 3]]
  const fixtures = [
    // 存储状态、展示状态、有效明细的总额/实付/余额。
    [3, 2, [[300, 100, 200]]],
    [1, 1, [[100, 100, 0]]],
    [3, 2, []],
    [2, 3, [[0, 0, 0]]],
    [2, 3, [[20, 21, 0]]],
    [3, 2, [['12.3456', '12.3455', '0.0001']]],
    [2, 3, [[5, 7, 0], [7, 5, 2]]],
  ]
  for (const [stored, displayed, records] of fixtures) {
    const number = randomRef('Stage')
    const statement = await dbQuery(pool,
      'INSERT INTO reconciliation_statements(statement_no,type,party_name,total_amount,settled_amount,balance,status) VALUES (?,2,?,100,?,?,?)',
      [number, party, stored === 3 ? 100 : 0, stored === 3 ? 0 : 100, stored])
    for (const [total, paid, balance] of records) {
      const orderNo = randomRef('StageAR')
      const record = await dbQuery(pool,
        'INSERT INTO payment_records(type,order_no,party_name,total_amount,paid_amount,balance,status,settlement_type) VALUES (2,?,?,?,?,?,?,2)',
        [orderNo, party, total, paid, balance, Number(balance) === 0 ? 3 : 2])
      await dbQuery(pool,
        'INSERT INTO reconciliation_statement_items(statement_id,record_id,order_no,total_amount) VALUES (?,?,?,?)',
        [statement.insertId, record.insertId, orderNo, total])
    }
    expected.unshift([number, displayed])
  }
  const base = '/api/payments/statements?type=2&partyName=' + encodeURIComponent(party)
  const names = { 1: '草稿', 2: '已确认', 3: '已核销' }
  for (const status of [null, 1, 2, 3]) {
    const url = base + (status ? '&status=' + status : '')
    const wanted = expected.filter(([, phase]) => !status || status === phase)
    for (let page = 1; page <= Math.ceil(wanted.length / 2) + 1; page++) {
      const res = await http.get(url + '&pageSize=2&page=' + page, { token })
      const got = res.data?.data
      log.assert('对账单实时状态、分页与总数 ' + (names[status] || '全部') + ' 第' + page + '页',
        res.ok && Number(got.pagination.total) === wanted.length
        && isDeepStrictEqual(got.list.map(r => [r.statementNo, r.status]), wanted.slice((page - 1) * 2, page * 2)))
    }
    const file = await http.get(url.replace('/api/payments/', '/api/export/'), { token, expectBinary: true })
    if (!file.ok) throw new Error('对账单状态筛选导出失败 ' + file.status)
    const book = new Workbook()
    await book.xlsx.load(file.data)
    const sheet = book.worksheets[0]
    const values = sheet.getSheetValues().slice(2).map(row => [row[1], row[8]])
    log.assert('导出与列表筛选、排序及状态一致 ' + (names[status] || '全部'),
      isDeepStrictEqual(values, wanted.map(([number, phase]) => [number, names[phase]])))
  }
  const storedAmount = await http.get(base + '&minAmount=1000', { token })
  log.assert('金额筛选仍按入单时存储值，展示 1500 的 800 元快照不命中',
    storedAmount.ok && Number(storedAmount.data.data.pagination.total) === 0)
}

// ── 5. 结算方式快照 ───────────────────────────────────────────────────────────

async function scenarioSettlementSnapshot(ctx, log, token) {
  log.section('结算方式是账款上的快照，不回溯往来方主数据')
  const { http, pool } = ctx
  const party = randomRef('切换客户')

  const [cust] = await dbQuery(pool,
    'SELECT id FROM sale_customers WHERE name=? AND deleted_at IS NULL LIMIT 1', [party])
  if (!cust) {
    await pool.query('INSERT INTO sale_customers (code, name, settlement_type) VALUES (?,?,1)',
      [randomRef('CUS').slice(0, 30), party])
  }
  const oldRecord = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 100, settlementType: 1 })

  // 把客户主数据从现结改成月结——老账款不能跟着搬家
  await pool.query('UPDATE sale_customers SET settlement_type=2 WHERE name=?', [party])

  const after = await getRecord(pool, oldRecord)
  log.assert('★ 改客户结算方式后，老账款的快照列不变',
    Number(after.settlement_type) === 1, `settlement_type=${after.settlement_type}`)

  const cashPage = await http.get(`/api/payments?type=2&settlementTypes=1&partyName=${encodeURIComponent(party)}`, { token })
  const cashIds = (cashPage.data?.data?.list || []).map(x => Number(x.id))
  log.assert('★ 老账款仍留在账款页（现结）分流下，未整批换页',
    cashIds.includes(oldRecord), `列表=${JSON.stringify(cashIds)}`)

  const monthlyPage = await http.get(`/api/payments?type=2&settlementTypes=2&partyName=${encodeURIComponent(party)}`, { token })
  const monthlyIds = (monthlyPage.data?.data?.list || []).map(x => Number(x.id))
  log.assert('老账款不会出现在对账页（月结）分流下',
    !monthlyIds.includes(oldRecord), `列表=${JSON.stringify(monthlyIds)}`)
}

// ── 6. 费用报销 ───────────────────────────────────────────────────────────────

async function scenarioExpenseClaim(ctx, log, token, approverToken, accountId, applicantId) {
  log.section('费用报销：状态机 / 内控 / 与往来账款隔离')
  const { http, pool } = ctx

  const cats = await http.get('/api/finance/expense-categories', { token })
  let categoryId = Number((cats.data?.data || [])[0]?.id)
  if (!categoryId) {
    const made = await http.post('/api/finance/expense-categories', { token, json: { name: 'Smoke差旅' } })
    categoryId = Number(made.data?.data?.id)
  }
  log.assert('取到费用类别', categoryId > 0, `categoryId=${categoryId}`)

  const created = await http.post('/api/finance/expense-claims', {
    token,
    json: {
      title: 'Smoke 报销单',
      items: [
        { categoryId, amount: 120.5, happenedAt: today(), description: '高铁' },
        { categoryId, amount: 79.5, happenedAt: today(), description: '住宿' },
      ],
    },
  })
  log.assert('建报销单成功', created.ok, `status=${created.status} ${JSON.stringify(created.data?.message || '')}`)
  const claimId = Number(created.data?.data?.id)
  const [claim0] = await dbQuery(pool, 'SELECT * FROM expense_claims WHERE id=?', [claimId])
  log.assert('单头金额 = 明细合计', money(claim0.total_amount) === 200, `total=${claim0.total_amount}`)
  log.assert('新建为草稿(status=1)', Number(claim0.status) === 1, `status=${claim0.status}`)

  const earlyPay = await http.post(`/api/finance/expense-claims/${claimId}/pay`, {
    token, json: { accountId },
  })
  log.assert('★ 草稿单不能直接付款', earlyPay.status === 409 || earlyPay.status === 400, `status=${earlyPay.status}`)

  const earlyApprove = await http.post(`/api/finance/expense-claims/${claimId}/approve`, { token: approverToken })
  log.assert('★ 未提交的单不能审批', earlyApprove.status === 409 || earlyApprove.status === 400, `status=${earlyApprove.status}`)

  const submitted = await http.post(`/api/finance/expense-claims/${claimId}/submit`, { token })
  log.assert('提交审批成功', submitted.ok, `status=${submitted.status}`)

  const editAfterSubmit = await http.put(`/api/finance/expense-claims/${claimId}`, {
    token, json: { title: '改一下', items: [{ categoryId, amount: 999, happenedAt: today() }] },
  })
  log.assert('★ 已提交的单不能改明细', editAfterSubmit.status === 409 || editAfterSubmit.status === 400,
    `status=${editAfterSubmit.status}`)

  // ★ 内控：申请人不能审批自己的单
  const selfApprove = await http.post(`/api/finance/expense-claims/${claimId}/approve`, { token })
  log.assert('★ 不能审批自己提交的报销单', selfApprove.status === 403,
    `status=${selfApprove.status} ${JSON.stringify(selfApprove.data?.message || '')}`)
  const selfReject = await http.post(`/api/finance/expense-claims/${claimId}/reject`, {
    token, json: { reason: '自己驳回自己' },
  })
  log.assert('★ 也不能驳回自己提交的报销单', selfReject.status === 403, `status=${selfReject.status}`)

  const [stillPending] = await dbQuery(pool, 'SELECT status FROM expense_claims WHERE id=?', [claimId])
  log.assert('被内控拦下后单据仍是待审批', Number(stillPending.status) === 2, `status=${stillPending.status}`)

  const approved = await http.post(`/api/finance/expense-claims/${claimId}/approve`, { token: approverToken })
  log.assert('他人审批通过', approved.ok, `status=${approved.status} ${JSON.stringify(approved.data?.message || '')}`)

  const cancelApproved = await http.post(`/api/finance/expense-claims/${claimId}/cancel`, { token })
  log.assert('★ 已批准的单不能直接取消（需先驳回）', cancelApproved.status === 409 || cancelApproved.status === 400,
    `status=${cancelApproved.status}`)

  const payableBefore = await dbQuery(pool, 'SELECT COUNT(*) AS n FROM payment_records')
  const balanceBefore = money((await getAccount(pool, accountId)).current_balance)

  const paid = await http.post(`/api/finance/expense-claims/${claimId}/pay`, {
    token: approverToken, json: { accountId, remark: 'smoke 付款' },
  })
  log.assert('付款成功', paid.ok, `status=${paid.status} ${JSON.stringify(paid.data?.message || '')}`)

  const [claim1] = await dbQuery(pool, 'SELECT * FROM expense_claims WHERE id=?', [claimId])
  log.assert('单据进入已付款(status=4)并记下付款账户',
    Number(claim1.status) === 4 && Number(claim1.paid_account_id) === Number(accountId),
    `status=${claim1.status} account=${claim1.paid_account_id}`)

  const balanceAfter = money((await getAccount(pool, accountId)).current_balance)
  log.assert('★ 报销付款从账户扣钱（余额 -200）',
    balanceAfter === money(balanceBefore - 200), `before=${balanceBefore} after=${balanceAfter}`)

  const expTxn = await dbQuery(pool,
    'SELECT * FROM finance_account_transactions WHERE biz_type=3 AND biz_id=? ORDER BY id DESC LIMIT 1', [claimId])
  log.assert('账户流水记为费用报销支出(biz_type=3, direction=2)',
    expTxn.length === 1 && Number(expTxn[0].direction) === 2 && money(expTxn[0].amount) === 200,
    JSON.stringify(expTxn[0] || null))

  const payableAfter = await dbQuery(pool, 'SELECT COUNT(*) AS n FROM payment_records')
  log.assert('★ 报销不写进 payment_records（不污染应付应收口径）',
    Number(payableAfter[0].n) === Number(payableBefore[0].n),
    `before=${payableBefore[0].n} after=${payableAfter[0].n}`)

  const payAgain = await http.post(`/api/finance/expense-claims/${claimId}/pay`, {
    token: approverToken, json: { accountId },
  })
  log.assert('★ 已付款的单不能重复付款', payAgain.status === 409 || payAgain.status === 400, `status=${payAgain.status}`)
  const balanceFinal = money((await getAccount(pool, accountId)).current_balance)
  log.assert('重复付款被拒后余额未变', balanceFinal === balanceAfter, `balance=${balanceFinal}`)

  // 撤回与驳回两条支线
  const c2 = await http.post('/api/finance/expense-claims', {
    token, json: { items: [{ categoryId, amount: 50, happenedAt: today() }] },
  })
  const claim2 = Number(c2.data?.data?.id)
  await http.post(`/api/finance/expense-claims/${claim2}/submit`, { token })
  const withdrawn = await http.post(`/api/finance/expense-claims/${claim2}/withdraw`, { token })
  log.assert('待审批单可由本人撤回', withdrawn.ok, `status=${withdrawn.status}`)
  const [c2row] = await dbQuery(pool, 'SELECT status FROM expense_claims WHERE id=?', [claim2])
  log.assert('撤回后回到草稿', Number(c2row.status) === 1, `status=${c2row.status}`)

  await http.post(`/api/finance/expense-claims/${claim2}/submit`, { token })
  const noReason = await http.post(`/api/finance/expense-claims/${claim2}/reject`, {
    token: approverToken, json: { reason: '' },
  })
  log.assert('驳回必须填原因', noReason.status === 400, `status=${noReason.status}`)
  const rejected = await http.post(`/api/finance/expense-claims/${claim2}/reject`, {
    token: approverToken, json: { reason: '发票缺失' },
  })
  log.assert('他人驳回成功', rejected.ok, `status=${rejected.status}`)
  const [c2row2] = await dbQuery(pool, 'SELECT status, reject_reason FROM expense_claims WHERE id=?', [claim2])
  log.assert('驳回后状态=已驳回并记下原因',
    Number(c2row2.status) === 5 && c2row2.reject_reason === '发票缺失',
    `status=${c2row2.status} reason=${c2row2.reject_reason}`)
  const cancelled = await http.post(`/api/finance/expense-claims/${claim2}/cancel`, { token })
  log.assert('已驳回的单可以取消', cancelled.ok, `status=${cancelled.status}`)

  // 申请人字段确实记的是提交人（内控判定的依据）
  log.assert('报销单申请人 = 建单人', Number(claim0.applicant_id) === Number(applicantId),
    `applicant=${claim0.applicant_id} expected=${applicantId}`)

  // ── 用户级「允许自行审批」（迁移 227）：默认关闭时上面两条 ★ 内控断言成立；授予后可自批 ──
  // 单人/小团队场景下禁止自批会让报销单永远卡在待审批、走不到付款（账户选择器也就不出现）。
  // 该豁免是 sys_users.allow_self_approve 的用户属性，测完必须收回（finally），否则污染后续运行。
  const c3 = await http.post('/api/finance/expense-claims', {
    token, json: { items: [{ categoryId, amount: 30, happenedAt: today() }] },
  })
  const claim3 = Number(c3.data?.data?.id)
  await http.post(`/api/finance/expense-claims/${claim3}/submit`, { token })
  // 用户更新接口要求全量传 realName/isActive，先读回当前值，避免测试把账号资料改坏
  const [applicantRow] = await dbQuery(pool, 'SELECT real_name, is_active FROM sys_users WHERE id=?', [applicantId])
  const selfApprovePayload = (allow) => ({
    realName: applicantRow.real_name, isActive: !!applicantRow.is_active, allowSelfApprove: allow,
  })
  try {
    const grant = await http.put(`/api/users/${applicantId}`, { token, json: selfApprovePayload(true) })
    log.assert('超管可授予「允许自行审批」', grant.ok, `status=${grant.status} ${JSON.stringify(grant.data?.message || '')}`)
    const selfOk = await http.post(`/api/finance/expense-claims/${claim3}/approve`, { token })
    log.assert('★ 授予后申请人可自批', selfOk.ok, `status=${selfOk.status} ${JSON.stringify(selfOk.data?.message || '')}`)
    const [c3row] = await dbQuery(pool, 'SELECT status FROM expense_claims WHERE id=?', [claim3])
    log.assert('自批后状态=已批准（可进入付款）', Number(c3row.status) === 3, `status=${c3row.status}`)
  } finally {
    await http.put(`/api/users/${applicantId}`, { token, json: selfApprovePayload(false) })
  }
  const [swRow] = await dbQuery(pool,
    'SELECT allow_self_approve FROM sys_users WHERE id=?', [applicantId])
  log.assert('自批豁免已收回（不污染后续运行）', Number(swRow?.allow_self_approve) === 0, `value=${swRow?.allow_self_approve}`)

  const c4 = await http.post('/api/finance/expense-claims', {
    token, json: { items: [{ categoryId, amount: 30, happenedAt: today() }] },
  })
  const claim4 = Number(c4.data?.data?.id)
  await http.post(`/api/finance/expense-claims/${claim4}/submit`, { token })
  const selfDenied = await http.post(`/api/finance/expense-claims/${claim4}/approve`, { token })
  log.assert('★ 关关后自批重新被拒（内控恢复）', selfDenied.status === 403, `status=${selfDenied.status}`)
}

// ── 6b. 登记付款：浮点尾款结清 / 幂等去重 ─────────────────────────────────────

async function scenarioRecordPayment(ctx, log, token, accountId) {
  log.section('登记付款：浮点尾款结清 / 幂等去重')
  const { http, pool } = ctx
  const party = randomRef('直付客户')

  // 浮点尾款：299.70 分两笔 199.80 + 99.90。JS 里 199.80+99.90=299.70000000000005，
  // 严格 > 会把合法尾款误拒；容差修复(+1e-6)后应能结清。同时验证缺 accountId 被 400 PAYMENT_ACCOUNT_REQUIRED 拒绝。
  const rec = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 299.70 })
  const pNoAcct = await http.post(`/api/payments/${rec}/pay`, { token, json: { amount: 10, paymentDate: today() } })
  log.assert('★ 缺资金账户按单收款被 400 拒绝（封堵无账户资金绕过）', pNoAcct.status === 400, `status=${pNoAcct.status}`)
  const p1 = await http.post(`/api/payments/${rec}/pay`, { token, json: { amount: 199.80, paymentDate: today(), accountId } })
  log.assert('首笔部分收款成功', p1.ok, `status=${p1.status} ${JSON.stringify(p1.data?.message || '')}`)
  const p2 = await http.post(`/api/payments/${rec}/pay`, { token, json: { amount: 99.90, paymentDate: today(), accountId } })
  log.assert('★ 浮点尾款 99.90 能被接受（严格 > 会误拒）', p2.ok, `status=${p2.status} ${JSON.stringify(p2.data?.message || '')}`)
  const r0 = await getRecord(pool, rec)
  log.assert('★ 尾款付清后 status=已收清、balance=0（不卡在部分付）',
    Number(r0.status) === 3 && money(r0.balance) === 0, `status=${r0.status} balance=${r0.balance}`)

  // 幂等：同一 X-Request-Key 连发两次，只登记一次
  const rec2 = await seedRecord(http, token, pool, { type: 2, partyName: party, amount: 500 })
  const key = randomRef('KEY')
  const body = { amount: 200, paymentDate: today(), accountId }
  const f1 = await http.post(`/api/payments/${rec2}/pay`, { token, headers: { 'X-Request-Key': key }, json: body })
  const f2 = await http.post(`/api/payments/${rec2}/pay`, { token, headers: { 'X-Request-Key': key }, json: body })
  log.assert('首次登记成功', f1.ok, `status=${f1.status}`)
  log.assert('重放请求返回成功（原响应）', f2.ok, `status=${f2.status}`)
  const payAgain = (change, requestKey = key) => http.post(`/api/payments/${rec2}/pay`, {
    token, headers: { 'X-Request-Key': requestKey }, json: { ...body, ...change },
  })
  for (const change of [{ amount: 199.99 }, { accountId: accountId + 1 }, { paymentDate: '2025-01-01' }, { method: '另一个方式' }, { remark: '另外一笔' }]) {
    const mismatch = await payAgain(change)
    log.assert('按单登记同键变更 ' + Object.keys(change)[0] + ' 不能冒充本次成功',
      mismatch.status === 409 && mismatch.data?.code === 'REQUEST_BODY_CONFLICT', `status=${mismatch.status}`)
  }
  const replay = await payAgain({ accountId: String(accountId), method: '', remark: '' })
  log.assert('变更被拒后原内容可重放，空值与账户数字串等价', replay.ok && isDeepStrictEqual(replay.data?.data, f1.data?.data))
  const r1 = await getRecord(pool, rec2)
  log.assert('★ 幂等：连发两次只登记一次（paid=200 而非 400）',
    money(r1.paid_amount) === 200 && money(r1.balance) === 300, `paid=${r1.paid_amount} balance=${r1.balance}`)
  const entries = await dbQuery(pool, 'SELECT COUNT(*) AS n FROM payment_entries WHERE record_id=?', [rec2])
  log.assert('★ 只落一条付款流水', Number(entries[0].n) === 1, `entries=${entries[0].n}`)

  // 在本套件专属库复制本次确定结果，分别覆盖上线前未保存摘要的裸动作和资源动作。
  for (const action of ['payment.record.pay', 'payment.record.pay.' + rec2]) {
    const legacy = randomRef('KEY')
    const [saved] = await pool.query(
      `INSERT INTO operation_requests(request_key,action,user_id,status,response_json,resource_type,resource_id)
       SELECT ?,?,user_id,status,response_json,resource_type,resource_id FROM operation_requests
        WHERE request_key=? AND action=? AND request_fingerprint IS NOT NULL`,
      [legacy, action, key, 'payment.record.pay.' + rec2],
    )
    const previous = await payAgain({}, legacy)
    const changed = await payAgain({ amount: 200.01 }, legacy)
    log.assert('历史登记按分录核验同键重试 ' + action, saved.affectedRows === 1 && previous.ok
      && isDeepStrictEqual(previous.data.data, f1.data.data)
      && changed.status === 409 && changed.data?.code === 'REQUEST_BODY_CONFLICT')
  }
  // 两个有效金额同时占同一个请求键，只能有一笔成功。另一笔必须显示冲突，不能收到第一笔的成功。
  const raceKey = randomRef('KEY')
  const race = await Promise.all([payAgain({ amount: 0.11 }, raceKey), payAgain({ amount: 0.22 }, raceKey)])
  const winner = race.findIndex(r => r.ok)
  const paid = winner === 0 ? 200.11 : 200.22
  const raceRecord = await getRecord(pool, rec2)
  log.assert('不同金额同键并发只有一个成功、另一个必须明确冲突',
    winner >= 0 && race[1 - winner].status === 409 && race[1 - winner].data?.code === 'REQUEST_BODY_CONFLICT'
    && money(raceRecord.paid_amount) === paid && money(raceRecord.balance) === money(500 - paid))
  const exactReplay = await Promise.all([payAgain({ amount: paid === 200.11 ? 0.11 : 0.22 }, raceKey), payAgain({ amount: paid === 200.11 ? 0.11 : 0.22 }, raceKey)])
  log.assert('并发同键同内容核对两次都返回该笔流水', winner >= 0
    && exactReplay.every(r => r.ok && isDeepStrictEqual(r.data.data, race[winner].data.data))
    && money((await getRecord(pool, rec2)).paid_amount) === paid)

  // ★ 业务决策1(2026-07-29)：按单登记付款/收款传 accountId 时必须写资金账户流水，
  //   否则账户余额静默少记（此前 recordPayment 只写 payment_entries、不碰 finance_account_transactions）。
  const accBefore = money((await getAccount(pool, accountId)).current_balance)
  const rec3 = await seedRecord(http, token, pool, { type: 1, partyName: randomRef('直付供应商'), amount: 120 })
  const p3 = await http.post(`/api/payments/${rec3}/pay`, { token, json: { amount: 120, paymentDate: today(), accountId } })
  log.assert('带账户的按单付款成功', p3.ok, `status=${p3.status} ${JSON.stringify(p3.data?.message || '')}`)
  const accAfter = money((await getAccount(pool, accountId)).current_balance)
  log.assert('★ 按单付款(应付)写了账户流水：余额减少 120',
    money(accBefore - accAfter) === 120, `before=${accBefore} after=${accAfter}`)
  const payTxn = await dbQuery(pool,
    'SELECT * FROM finance_account_transactions WHERE account_id=? AND biz_type=2 ORDER BY id DESC LIMIT 1', [accountId])
  log.assert('★ 流水为付款方向(OUT=2)、金额一致、biz_type=PAYMENT(2)',
    payTxn.length === 1 && Number(payTxn[0].direction) === 2 && money(payTxn[0].amount) === 120,
    JSON.stringify(payTxn[0] || null))
  const ent3 = await dbQuery(pool, 'SELECT account_id FROM payment_entries WHERE record_id=? ORDER BY id DESC LIMIT 1', [rec3])
  log.assert('★ payment_entries 留存了所用账户', Number(ent3[0]?.account_id) === Number(accountId),
    `entry.account_id=${ent3[0]?.account_id} expected=${accountId}`)
}

// ── 6c. 账龄分析 ──────────────────────────────────────────────────────────────

async function scenarioAging(ctx, log, token) {
  log.section('账龄分析：分桶敞口 / Top 往来方')
  const { http } = ctx
  const party = randomRef('账龄客户')

  const before = await http.get('/api/payments/aging?topLimit=2000', { token })
  log.assert('账龄接口可访问', before.ok, `status=${before.status}`)
  const b0 = before.data?.data?.receivable
  const bucketAmt = (d, key) => Number((d.buckets.find(x => x.key === key) || {}).amount || 0)
  const total0 = Number(b0.total)
  const d90_0 = bucketAmt(b0, 'd90p')
  const cur_0 = bucketAmt(b0, 'current')

  // 逾期 100 天 1000 元 + 未到期(+10天) 500 元
  await http.post('/api/payments', { token, json: { type: 2, orderNo: randomRef('AR'), partyName: party, totalAmount: 1000, dueDate: dateOffset(-100), creditAccountCode: '6051' } })
  await http.post('/api/payments', { token, json: { type: 2, orderNo: randomRef('AR'), partyName: party, totalAmount: 500, dueDate: dateOffset(10), creditAccountCode: '6051' } })

  const after = await http.get('/api/payments/aging?topLimit=2000', { token })
  const b1 = after.data?.data?.receivable
  log.assert('★ 账龄总敞口增加 1500', money(Number(b1.total) - total0) === 1500, `Δtotal=${Number(b1.total) - total0}`)
  log.assert('★ 逾期 90+ 桶增加 1000（100 天逾期落对桶）', money(bucketAmt(b1, 'd90p') - d90_0) === 1000, `Δd90p=${bucketAmt(b1, 'd90p') - d90_0}`)
  log.assert('★ 未到期桶增加 500', money(bucketAmt(b1, 'current') - cur_0) === 500, `Δcurrent=${bucketAmt(b1, 'current') - cur_0}`)

  const sumBuckets = b1.buckets.reduce((s, x) => s + Number(x.amount), 0)
  log.assert('★ 分桶合计 == total（无遗漏、无重复）', money(sumBuckets) === money(Number(b1.total)), `sum=${sumBuckets} total=${b1.total}`)

  const p = (b1.topParties || []).find(x => x.partyName === party)
  log.assert('★ Top 往来方含本客户：敞口 1500 / 逾期 1000 / 最长逾期≈100 天',
    p && money(p.amount) === 1500 && money(p.overdueAmount) === 1000 && Number(p.maxOverdueDays) >= 99,
    JSON.stringify(p || null))
}

// ── 7. 账户一致性收尾 ─────────────────────────────────────────────────────────

async function scenarioReturnCredit(ctx, log, userId, approverId) {
  log.section('实付、实际退货冲减、分次回款与转预付不能重复使用信用余额')
  const { randomUUID } = require('node:crypto')
  const { beijingTodayYmd } = require('../backend/src/utils/backendTime')
  const { adjustPaymentRecordForReturn } = require('../backend/src/modules/returns/returns.helpers')
  const { getOrderInvoiceTracking } = require('../backend/src/modules/accounting/accounting.invoice.service')
  const payments = require('../backend/src/modules/payments/payments.service')
  const receipts = require('../backend/src/modules/payments/payment-receipts.service')
  const statements = require('../backend/src/modules/payments/reconciliation-statements.service')
  const refunds = require('../backend/src/modules/refunds/supplier-refunds.service')
  const customers = require('../backend/src/modules/refunds/refund-orders.service')
  const { supplier, warehouse, product, pool } = ctx
  const operator = { operatorId: userId, operatorName: '退款测试' }
  const actor = { userId, realName: operator.operatorName }
  const confirmer = { userId: approverId, realName: '复核测试' }
  const day = beijingTodayYmd()
  const orderNo = randomRef('AP-PO'), returnNo = randomRef('AP-PR')
  const options = (id = userId) => ({ userId: id, requestKey: randomUUID() })
  const conn = await pool.getConnection()
  let accountId, orderId, recordId, purchaseReturnId
  try {
    await conn.beginTransaction()
    const insert = async (sql, params) => (await conn.query(sql, params))[0].insertId
    accountId = await insert("INSERT INTO finance_accounts(company_id,code,name,type,require_invoice) VALUES(1,?,'实收付退款测试',1,1)", [randomRef('AF')])
    orderId = await insert(
      "INSERT INTO purchase_orders(order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,total_amount,status,operator_id,operator_name) VALUES(?,?,?,?,?,30,3,?,'退款测试')",
      [orderNo, supplier.id, supplier.name, warehouse.id, warehouse.name, userId])
    const itemId = await insert(
      "INSERT INTO purchase_order_items(order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES(?,?,?,?,'个',10,3,30)",
      [orderId, product.id, product.code, product.name])
    recordId = await insert(
      'INSERT INTO payment_records(type,order_id,order_no,party_id,party_name,total_amount,paid_amount,balance,status,settlement_type,confirm_status) VALUES(1,?,?,?,?,30,0,30,1,1,1)',
      [orderId, orderNo, supplier.id, supplier.name])
    purchaseReturnId = await insert(
      "INSERT INTO purchase_returns(return_no,supplier_id,supplier_name,warehouse_id,warehouse_name,purchase_order_id,purchase_order_no,total_amount,status,operator_id,operator_name) VALUES(?,?,?,?,?,?,?,6,2,?,'退款测试')",
      [returnNo, supplier.id, supplier.name, warehouse.id, warehouse.name, orderId, orderNo, userId])
    await insert(
      "INSERT INTO purchase_return_items(return_id,purchase_item_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES(?,?,?,?,?,'个',2,3,6)",
      [purchaseReturnId, itemId, product.id, product.code, product.name])
    await conn.commit()
    const { entryId } = await payments.recordPayment(recordId, { amount: 18, accountId, paymentDate: day }, operator, randomUUID())
    const payment = await receipts.create({
      type: 1, partyId: supplier.id, partyName: supplier.name, amount: 12, accountId, paymentDate: day, allocations: [{ recordId, amount: 12 }],
    }, operator, randomUUID())
    const [allocation] = await dbQuery(pool, 'SELECT id FROM payment_entries WHERE record_id=? AND receipt_id=?', [recordId, payment.id])
    await conn.beginTransaction()
    const { peekPurchaseReturn, lockPurchaseReturn } = require('../backend/src/modules/returns/returns.purchase-lock')
    const { syncPurchaseReturnShipped } = require('../backend/src/modules/returns/returns.shipment-command')
    const lockedPurchaseReturn = await lockPurchaseReturn(conn, await peekPurchaseReturn(conn, purchaseReturnId), null, { cashProof: true })
    await conn.query('UPDATE payment_records SET party_id=? WHERE id=?', [Number(supplier.id) + 100, recordId])
    let conflict
    try {
      await syncPurchaseReturnShipped(conn, purchaseReturnId, { operator: actor, lockedPurchaseReturn })
    } catch (error) { conflict = error }
    const [[beforeRollback]] = await conn.query(
      'SELECT pr.status,r.total_amount FROM purchase_returns pr JOIN payment_records r ON r.type=1 AND r.order_id=pr.purchase_order_id WHERE pr.id=?',
      [purchaseReturnId],
    )
    await conn.rollback()
    log.assert('采购退货核对原供应商，错配时不冲减应付且不推进退货状态',
      conflict?.statusCode === 409 && conflict.code === 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED'
        && Number(beforeRollback.status) === 2 && Number(beforeRollback.total_amount) === 30, conflict?.code)
    // 退货已获批后旧账才出现差异，不能在仓库执行时直接覆盖。
    await conn.beginTransaction()
    try {
      const source = await lockPurchaseReturn(conn, await peekPurchaseReturn(conn, purchaseReturnId), null, { cashProof: true })
      await conn.query('UPDATE payment_records SET balance=0.01 WHERE id=?', [recordId])
      let rejected
      try {
        await syncPurchaseReturnShipped(conn, purchaseReturnId, { operator: actor, lockedPurchaseReturn: source })
      } catch (error) { rejected = error }
      const [[after]] = await conn.query(
        'SELECT pr.status,r.total_amount,r.balance,r.paid_amount FROM purchase_returns pr JOIN payment_records r ON r.type=1 AND r.order_id=pr.purchase_order_id WHERE pr.id=?',
        [purchaseReturnId],
      )
      log.assert('付款 30 元后原应付余额多一分，采购退货不冲账且不推进状态',
        rejected?.statusCode === 409 && rejected.code === 'PAYMENT_BALANCE_REVIEW_REQUIRED'
          && +after.status === 2 && +after.total_amount === 30 && +after.paid_amount === 30 && +after.balance === 0.01,
        '拦截=' + rejected?.code + ' 原账=' + after.total_amount + ' 余额=' + after.balance)
    } finally { await conn.rollback() }
    await conn.beginTransaction()
    await conn.query('UPDATE purchase_returns SET status=3 WHERE id=? AND status=2', [purchaseReturnId])
    const projected = await adjustPaymentRecordForReturn(conn, {
      recordType: 1, orderId, orderNo, returnNo, returnType: 'purchase', amount: 6, operator: actor,
    })
    await conn.commit()
    log.assert('采购退货冲减应付 6 元形成同额信用余额', projected.excessPaidAmount === 6 && projected.newBalance === 0)
    const prepare = async (amount, sourceId) => {
      const { id } = await refunds.create({
        operationUuid: randomUUID(), purchaseReturnId, incomeAccountId: accountId, refundDate: day, amount, allocations: [{ entryId: sourceId, amount }],
      }, options())
      await refunds.confirm(id, { operationUuid: randomUUID() }, options(approverId))
      return id
    }
    const first = await prepare('4.00', entryId), rest = await prepare('2.00', Number(allocation.id))
    const checkNet = async (direction, keyword, expected, label, selectedAccount = accountId) => {
      const tracking = await getOrderInvoiceTracking({ direction, accountId: selectedAccount, keyword })
      const net = tracking.list.find(r => r.orderNo === keyword)?.designatedPaid
      log.assert(label, net === expected, 'net=' + net)
    }
    await checkNet('purchase', orderNo, 30, '供应商待收退款未改变指定账户实付金额')
    const raw = { operationUuid: randomUUID() }, owned = options()
    const run = () => refunds.receive(first, raw, owned)
    for (const [label, statement] of [
      ['应付归属', 'UPDATE payment_records SET party_id=? WHERE id=?'],
      ['退货冲减事件归属', "UPDATE party_ledger_events SET party_id=? WHERE record_id=? AND event_type='RETURN'"],
    ]) {
      const [changed] = await pool.query(statement, [supplier.id + 10000, recordId])
      let reason
      try {
        await run()
      } catch (err) {
        reason = err.code
      } finally {
        await pool.query(statement, [supplier.id, recordId])
      }
      const [entry] = await dbQuery(pool, 'SELECT COUNT(*) n FROM finance_account_transactions WHERE account_id=? AND biz_type=6', [accountId])
      log.assert(label + '与原采购不符时拒绝新回款，纠正后原键可重试',
        changed.affectedRows === 1 && reason === 'SUPPLIER_REFUND_BUDGET_EXCEEDED' && Number(entry.n) === 0, reason)
    }
    const [a, b] = await Promise.all([run(), run()])
    const partial = await getRecord(pool, recordId)
    log.assert('分次收回 4 元并发同键只产生一笔入账，应付 24、实付 26、余额 0',
      a.fundTransactionId === b.fundTransactionId && Number(partial.total_amount) === 24 && Number(partial.paid_amount) === 26 &&
      Number(partial.balance) === 0 && Number(partial.status) === 3 && Number(partial.confirm_status) === 0)
    await checkNet('purchase', orderNo, 26, '供应商实际收到部分退款后按资金账户计算实付净额')
    const advance = await payments.convertExcessToAdvance(recordId, { businessDate: day }, operator, randomUUID())
    const [receipt] = await dbQuery(pool, 'SELECT amount,balance FROM payment_receipts WHERE id=?', [advance.receiptId])
    log.assert('仅剩 2 元可转预付，无额外资金流水', advance.amount === 2 && advance.remainingExcess === 0 &&
      Number(receipt.amount) === 2 && Number(receipt.balance) === 2)
    let code
    try { await refunds.receive(rest, { operationUuid: randomUUID() }, options()) } catch (e) { code = e.code }
    const [received] = await dbQuery(pool, 'SELECT COUNT(*) n,SUM(amount) amt FROM finance_account_transactions WHERE account_id=? AND biz_type=6', [accountId])
    const [ledger] = await dbQuery(pool, "SELECT COUNT(*) n,SUM(delta) amt FROM party_ledger_events WHERE record_id=? AND event_type='SUPPLIER_REFUND_IN'", [recordId])
    const final = await getRecord(pool, recordId)
    log.assert('转预付后同源现金退款拒收，已收回执、往来、资金、应付均保持一致',
      code === 'SUPPLIER_REFUND_BUDGET_EXCEEDED' && (await run()).fundTransactionId === a.fundTransactionId &&
      Number(received.n) === 1 && Number(received.amt) === 4 && Number(ledger.n) === 1 && Number(ledger.amt) === 4 &&
      Number(final.paid_amount) === 24 && Number(final.balance) === 0 && Number((await getAccount(pool, accountId)).current_balance) === -26, code)
    await refunds.cancel(rest, { operationUuid: randomUUID() }, options())
    await checkNet('purchase', orderNo, 26, '已取消供应商退款和非现金转预付不改变指定账户净额')
    let reversal
    try { await receipts.unallocate(payment.id, { entryId: allocation.id, reason: '测试已取消退款的分配保护' }, operator) } catch (e) { reversal = e }
    log.assert('已取消供应商退款仍有冻结分配凭据，反核销须返回可解释的冲突并保留原始分录',
      reversal?.statusCode === 409 && reversal.code === 'SUPPLIER_REFUND_ALLOCATION_LINKED' &&
      (await dbQuery(pool, 'SELECT id FROM payment_entries WHERE id=?', [allocation.id])).length === 1,
      reversal?.code)
    const [sale] = await seedGuardedReceiptTargets(ctx, 2, [40])
    const statement = await statements.create({
      type: 2, partyId: ctx.customer.id, partyName: ctx.customer.name, recordIds: [sale.recordId],
      periodStart: '2026-01-01', periodEnd: '2026-01-31',
    }, operator)
    await statements.confirm(statement.id, operator)
    for (const amount of [12, 28]) {
      await receipts.create({
        type: 2, partyId: ctx.customer.id, partyName: ctx.customer.name, amount, accountId,
        paymentDate: '2026-01-31', allocations: [{ statementId: statement.id, amount }],
      }, operator, randomUUID())
    }
    await conn.beginTransaction()
    const credit = await adjustPaymentRecordForReturn(conn, {
      recordType: 2, orderId: sale.orderId, orderNo: sale.orderNo, returnNo: randomRef('AR-SR'), returnType: 'sale', amount: 9, operator: actor,
    })
    await conn.commit()
    log.assert('月结分两笔核销后退货 9 元形成客户信用余额', credit.excessPaidAmount === 9 && credit.newBalance === 0)
    const createCustomer = amount => customers.create({ saleOrderId: sale.orderId, amount, accountId, refundDate: '2026-02-01' }, actor, null, randomUUID())
    const cancelled = await createCustomer(3)
    await customers.cancel(cancelled.id)
    const refund = await createCustomer(7)
    await customers.submit(refund.id, confirmer)
    await checkNet('sale', sale.orderNo, 40, '已取消与仅确认的客户退款不改变指定账户实收金额')
    const key = randomUUID()
    await customers.execute(refund.id, actor, null, key)
    await customers.execute(refund.id, actor, null, key)
    log.assert('客户退款 7 元重复执行只出账一次', Number((await getRecord(pool, sale.recordId)).paid_amount) === 33 &&
      Number((await getAccount(pool, accountId)).current_balance) === 7)
    const [monthly] = await dbQuery(pool, 'SELECT total_amount,settled_amount,balance,status FROM reconciliation_statements WHERE id=?', [statement.id])
    log.assert('跨月退回 7 元，原对账单总额和已结金额均为 31 元，保持结清',
      Number(monthly.total_amount) === 31 && Number(monthly.settled_amount) === 31 && Number(monthly.balance) === 0 && Number(monthly.status) === 3)
    await checkNet('sale', sale.orderNo, 33, '客户退款重复执行后按指定账户实收净额跟踪')
    const [other] = await pool.query("INSERT INTO finance_accounts(company_id,code,name,type,require_invoice) VALUES(1,?,'退款测试备选账户',1,1)", [randomRef('AF')])
    const secondaryId = other.insertId
    await checkNet('sale', sale.orderNo, undefined, '指定其他账户时不返回该销售单', secondaryId)
    await checkNet('purchase', orderNo, undefined, '指定其他账户时不返回该采购单', secondaryId)
    const [mixed] = await seedGuardedReceiptTargets(ctx, 1, [50])
    await payments.recordPayment(mixed.recordId, { amount: 20, accountId, paymentDate: day }, operator, randomUUID())
    await receipts.create({
      type: 2, partyId: ctx.customer.id, partyName: ctx.customer.name, amount: 30, accountId: secondaryId, paymentDate: day,
      allocations: [{ recordId: mixed.recordId, amount: 30 }],
    }, operator, randomUUID())
    const second = await customers.create({ saleOrderId: mixed.orderId, amount: 9, accountId: secondaryId, refundDate: day }, actor, null, randomUUID())
    await customers.submit(second.id, confirmer)
    await customers.execute(second.id, actor, null, randomUUID())
    await checkNet('sale', mixed.orderNo, 20, '多账户退款不影响另一账户的直接收款')
    await checkNet('sale', mixed.orderNo, 21, '汇款核销账户收到 30 退 9 后净额 21', secondaryId)
    await checkNet('sale', mixed.orderNo, 41, '多账户合计只计一次退款', null)
    try {
      await pool.query("UPDATE payment_entries SET account_id=? WHERE record_id=? AND method='refund'", [secondaryId, mixed.recordId])
      await checkNet('sale', mixed.orderNo, 21, '退款负分录即使已有账户也不重复扣减', secondaryId)
    } finally {
      await pool.query("UPDATE payment_entries SET account_id=NULL WHERE record_id=? AND method='refund'", [mixed.recordId])
    }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function scenarioFreightMembership(ctx, log, userId) {
  const { pool } = ctx
  const { interleave } = require('./helpers/interleaved-read')
  const freight = require('../backend/src/modules/logistics/logistics.freight')
  const statements = require('../backend/src/modules/payments/reconciliation-statements.service')
  const partyName = randomRef('月结承运商')
  const [sale] = await seedGuardedReceiptTargets(ctx, 2, [20])
  const [carrier] = await pool.query("INSERT INTO carriers (code,name,type) VALUES (?,?,'express')", [randomRef('CAR'), partyName])
  const carrierId = carrier.insertId, billPeriod = '2099-03'
  const numbers = [randomRef('REP'), randomRef('SUB'), randomRef('EXT')]
  await pool.query(
    `INSERT INTO logistics_waybills (waybill_no,sale_order_id,carrier_id,tracking_no,tracking_numbers,status,freight_type)
      VALUES (?,?,?,?,?,3,1)`, [randomRef('WB'), sale.orderId, carrierId, numbers[0], JSON.stringify(numbers)],
  )
  const generate = () => freight.generateSettlement({ carrierId, billPeriod })
  await freight.createFreightBill({ carrierId, billPeriod, trackingNo: numbers[0], actualFreight: 0.10 })
  const original = await generate()
  await freight.createFreightBill({ carrierId, billPeriod, trackingNo: numbers[1], actualFreight: 0.20 })
  let draft
  const collision = await interleave(
    /SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = \?/i,
    () => generate().then(() => null, e => e),
    async () => {
      draft = await statements.create({ type: 1, partyName, recordIds: [original.paymentRecordId] },
        { operatorId: userId, operatorName: '运费月结回归' })
    },
  )
  const snapshot = async () => {
    const [[row]] = await pool.query(
      `SELECT f.total_freight, f.bill_count, p.total_amount AS payable, s.total_amount, s.balance,
          (SELECT COUNT(*) FROM logistics_freight_bills WHERE settlement_id=f.id AND reconciled=1) AS included
        FROM logistics_freight_settlements f JOIN payment_records p ON p.id=f.payment_record_id
        JOIN reconciliation_statements s ON s.id=? WHERE f.payment_record_id=?`, [draft.id, original.paymentRecordId],
    )
    return [row.total_freight, row.bill_count, row.payable, row.total_amount, row.balance, row.included].map(Number)
  }
  const before = await snapshot()
  log.assert('运费重算期间应付加入月结，原汇总、应付与账单关联全部保留',
    collision?.code === 'PAYMENT_STATEMENT_CHANGED' && collision.statusCode === 409
      && before.join() === '0.1,1,0.1,0.1,0.1,1', `facts=${before.join()}`)
  const result = await generate()
  const after = await snapshot()
  log.assert('核对后重算两张运费账单，原应付和月结单一起变更为三角',
    result.paymentRecordId === original.paymentRecordId && after.join() === '0.3,2,0.3,0.3,0.3,2',
    `facts=${after.join()}`)

  const payments = require('../backend/src/modules/payments/payments.service')
  const operator = { operatorId: userId, operatorName: '运费月结回归' }
  for (const amount of [0.01, 0.02]) {
    await payments.createAdjustment(original.paymentRecordId, { amount, reason: '运费折让' }, operator, randomRef('ADJ'))
  }
  await payments.confirmRecord(original.paymentRecordId, operator)
  const confirmation = async () => (await pool.query('SELECT confirm_status FROM payment_records WHERE id=?', [original.paymentRecordId]))[0][0]
  await generate()
  const confirmed = await confirmation(), repeated = await snapshot()
  log.assert('原月结运费重算不加回两笔折让，保留财务确认',
    repeated.join() === '0.3,2,0.27,0.27,0.27,2' && Number(confirmed.confirm_status) === 1,
    `facts=${repeated.join()} confirmed=${confirmed.confirm_status}`)
  await freight.createFreightBill({ carrierId, billPeriod, trackingNo: numbers[2], actualFreight: 0.40 })
  await generate()
  const increased = await snapshot()
  log.assert('新添四角运费按实增额，月结应付扣原折让一次并重新待确认',
    increased.join() === '0.7,3,0.67,0.67,0.67,3' && Number((await confirmation()).confirm_status) === 0,
    `facts=${increased.join()}`)
}

async function scenarioFinalConsistency(ctx, log, token) {
  log.section('收尾：全部账户余额与流水一致')
  const { http } = ctx
  const res = await http.get(consistencyCounts, { token })
  log.assert('★ 跑完全部财务动作后账户无一漂移',
    res.ok && Number(res.data?.data?.mismatchCount) === 0,
    JSON.stringify(res.data?.data?.mismatches || null))
}

async function main() {
  const log = createLogger()
  const ctx = await prepareSmokeContext()
  try {
    const { token, user } = await login(ctx.http, 'smoke_admin', 'SmokeAdmin123!')
    if (!token) throw new Error('管理员登录失败')

    const approverId = await ensureApprover(ctx.pool)
    const { token: approverToken } = await login(ctx.http, APPROVER_USER, APPROVER_PW)
    if (!approverToken) throw new Error('审批人登录失败')

    const { accountId } = await scenarioAccountProjection(ctx, log, token)
    for (const [path, filter] of [
      ['payments/receipts', 'type=2&partyId=1&partyId=2'],
      ['export/payment-receipts', 'type=1&partyId=bad'],
      ['payments/receipts', 'partyId=1'],
      ['payments', 'type=2&partyId=1e2'],
      ['export/payments', 'type=2&partyId=1.0'],
      ['payments/statements', 'type=1&partyId=9007199254740992'],
      ['export/statements', 'type=1&recordId=0x10'],
      ['payments/party-ledger', 'type=2&partyId=1.0'],
    ]) {
      const response = await ctx.http.get('/api/' + path + '?' + filter, { token })
      log.assert('编号或方向不明确时不得放宽查询 ' + path, response.status === 400, response.status)
    }
    await scenarioReceiptAllocation(ctx, log, token, accountId)
    await scenarioConflictingReceiptParty(ctx, log, token, accountId)
    await scenarioGuardedReceiptAllocation(ctx, log, token, accountId)
    await scenarioGuardedMonthlyAllocation(ctx, log, token, accountId)
    await scenarioAllocationGuards(ctx, log, token, accountId)
    await scenarioMonthlyPayableConfirmation(ctx, log, token)
    await scenarioConfirmationPreview(ctx, log, token)
    await scenarioIdempotency(ctx, log, token, accountId)
    await scenarioStatement(ctx, log, token, accountId)
    await scenarioMonthlyReceiptRoute(ctx, log, token, accountId, Number(user.id))
    await scenarioStatementProjection(ctx, log, token)
    await scenarioSettlementSnapshot(ctx, log, token)
    await scenarioExpenseClaim(ctx, log, token, approverToken, accountId, Number(user?.id))
    await scenarioRecordPayment(ctx, log, token, accountId)
    await scenarioAging(ctx, log, token)
    await require('./helpers/finance-snapshot').checkFinanceSnapshot(ctx, log, token, accountId)
    await scenarioFundCreation(ctx, log, token, Number(user.id), approverToken)
    await scenarioReturnCredit(ctx, log, Number(user.id), approverId)
    await scenarioFreightMembership(ctx, log, Number(user.id))
    await scenarioFinalConsistency(ctx, log, token)
  } finally {
    await ctx.close()
  }
  const counts = log.summary()
  process.exit(counts.failed > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('[FINANCE] 未捕获异常：', e)
  process.exit(1)
})
