// 受控回归验证读边界与四位金额。真实 SQL、账龄边界与并发提交另见 smoke:finance。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const vm = require('node:vm')

function fixture({ failAt, empty = false } = {}) {
  const calls = [], events = []
  let dates = 0
  async function query(sql, params = []) {
    if (sql.startsWith('SET TRANSACTION') || sql.startsWith('START TRANSACTION')) {
      events.push(sql)
      return []
    }
    calls.push({ sql, params })
    if (calls.length === failAt) throw new Error('合成读取失败')
    if (sql.includes('FROM finance_accounts')) return [[{ current_balance: '0.1000' }, { current_balance: '0.2000' }]]
    if (sql.includes('FROM expense_claim_items')) return [[{ amount: '0.1000' }, { amount: '0.2000' }]]
    if (sql.includes('FROM expense_claims')) return [[{ pendingApproveAmount: 0, pendingApproveCount: 0, pendingPayAmount: 0, pendingPayCount: 0 }]]
    if (sql.includes('FROM finance_account_transactions')) {
      if (empty) return sql.includes('GROUP BY') ? [[]] : [[{ inAmount: '0.0000', outAmount: '0.0000' }]]
      if (sql.includes('GROUP BY month')) return [[
        { month: '2026-01', inAmount: '0.3000', outAmount: '0.1000' },
        { month: '2026-02', inAmount: '0.0067', outAmount: '0.0033' },
      ]]
      return [[{ biz_type: 10, inAmount: '0.3067', outAmount: '0.1033', txCount: 4 }]]
    }
    if (sql.includes('FROM payment_records')) {
      if (sql.includes('GROUP BY party_name')) return [[]]
      return [[
        { type: 2, bucket: 'd1_30', dueBucket: 'overdue', amt: '0.1000', cnt: 1 },
        { type: 2, bucket: 'd1_30', dueBucket: 'unknown', amt: '0.2000', cnt: 2 },
        { type: 2, bucket: 'current', dueBucket: 'next7', amt: '0.0034', cnt: 1 },
        { type: 1, bucket: 'current', dueBucket: null, amt: '0.0067', cnt: 1 },
      ]]
    }
    throw new Error('意外读取 ' + sql)
  }
  const pool = {
    query,
    async getConnection() {
      events.push('borrow')
      return { query, async commit() { events.push('commit') }, async rollback() { events.push('rollback') }, release() { events.push('release') } }
    },
  }
  function load(name) {
    const filename = require.resolve('../backend/src/modules/' + name)
    const local = createRequire(filename), module = { exports: {} }
    vm.runInNewContext(readFileSync(filename, 'utf8'), { module, require(id) {
      if (id === '../../config/db') return { pool }
      if (id === '../../utils/backendTime') return { beijingTodayYmd: () => ++dates === 1 ? '2026-04-01' : '2026-04-02' }
      if (id === './finance-accounts.service') return { BIZ_TYPE_NAME: { 10: '其他收支' } }
      return local(id)
    } }, { filename })
    return module.exports
  }
  return { events, calls, overview: load('finance/finance-dashboard.service').overview, aging: load('payments/payment-aging.service').aging }
}
const snapshot = ['borrow','SET TRANSACTION ISOLATION LEVEL REPEATABLE READ','START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY']
test('资金看板以月度流水汇总，收入支出、费用、净额按四位金额求和', async () => {
  const { overview, calls, events } = fixture()
  const data = await overview()
  assert.equal(data.summary.totalBalance, 0.3)
  assert.equal(data.summary.expenseTotal, 0.3)
  assert.equal(data.summary.inAmount, 0.3067)
  assert.equal(data.summary.outAmount, 0.1033)
  assert.equal(data.summary.netAmount, 0.2034)
  assert.equal(data.monthly[0].netAmount, 0.2)
  assert.equal(data.monthly[1].netAmount, 0.0034)
  assert.equal(data.range.startDate, '2025-11-01')
  assert.equal(data.range.endDate, '2026-04-01')
  assert.deepEqual(events, [...snapshot,'commit','release'])
  assert.equal(calls.filter(c => c.sql.includes('FROM finance_account_transactions')).length, 2)
})
test('空区间不伪造月份或现金流，日期校验在借连接之前完成', async () => {
  const { overview, events } = fixture({ empty: true })
  for (const bad of [{ startDate: '2026-02-29' }, { endDate: '2025-13-01' }, { startDate: ['2026-01-01'] }, { startDate: ' ', endDate: '2020-01-01' }, { startDate: '2026-03-05', endDate: '2026-03-04' }]) {
    await assert.rejects(overview(bad), { statusCode: 400, code: 'INVALID_FINANCE_DATE_RANGE' })
  }
  assert.deepEqual(events, [])
  const data = await overview({ startDate: '2024-02-29', endDate: '2024-02-29' })
  assert.equal(data.monthly.length, 0)
  for (const field of ['inAmount','outAmount','netAmount']) assert.equal(data.summary[field], 0)
})
test('账龄一次取北京业务日，按方向合并同桶，未设到期日仍单列', async () => {
  const { aging, calls, events } = fixture()
  const { receivable, payable, asOf } = await aging()
  assert.equal(receivable.total, 0.3034)
  assert.equal(receivable.totalCount, 4)
  assert.equal(receivable.overdueAmount, 0.3)
  assert.equal(receivable.overdueCount, 3)
  assert.equal(receivable.buckets[1].amount, 0.3)
  assert.equal(receivable.dueDistribution.find(b => b.key === 'unknown').amount, 0.2)
  assert.equal(receivable.dueDistribution.find(b => b.key === 'overdue').amount, 0.1)
  assert.equal(payable.total, 0.0067)
  assert.equal(payable.overdueCount, 0)
  assert.equal(asOf, '2026-04-01')
  assert.ok(calls.every(c => c.params.includes(asOf) && !/CURDATE\(/.test(c.sql)))
  assert.ok(calls.length <= 3)
  assert.deepEqual(events, [...snapshot,'commit','release'])
})
test('账龄名单限制为正整数，拒绝异常上限', async () => {
  const { aging, events } = fixture()
  for (const topLimit of [0, -1, 1.5, Infinity, NaN, 2001, ['8']]) await assert.rejects(aging({ topLimit }), { statusCode: 400 })
  assert.deepEqual(events, [])
})
for (const key of ['aging','overview']) test(key + ' 任一子查询失败释放连接，不返回部分结果', async () => {
  const f = fixture({ failAt: 2 })
  await assert.rejects(f[key](), /合成读取失败/)
  assert.deepEqual(f.events, [...snapshot, 'rollback', 'release'])
  assert.equal(f.calls.length, 2)
})
