'use strict'

const assert = require('node:assert/strict')
const { randomRef } = require('./smokeTestKit')

// 只包本次借出的读连接。第一次指定的 SELECT 已取回后，另一个请求提交真实变更。
// 不用延时猜测读写顺序，不改 SQL、返回值、事务或底层的连接对象。
async function interleave(match, read, write) {
  const { pool } = require('../../backend/src/config/db')
  const original = pool.getConnection
  let fired = false
  pool.getConnection = async function (...args) {
    const conn = await original.apply(pool, args)
    if (fired) return conn
    return new Proxy(conn, {
      get(target, key) {
        if (key !== 'query') {
          const value = target[key]
          return typeof value === 'function' ? value.bind(target) : value
        }
        return async (sql, ...params) => {
          const result = await target.query(sql, ...params)
          if (!fired && match.test(sql)) {
            fired = true
            await write()
          }
          return result
        }
      },
    })
  }
  try {
    const result = await read()
    assert.ok(fired, '必须实际交错执行两个请求')
    return result
  } finally {
    pool.getConnection = original
  }
}

async function checkFinanceSnapshot({ http }, log, token, accountId) {
  log.section('资金看板与账龄使用同一请求内的真实数据库快照')
  const get = async path => {
    const r = await http.get('/api/' + path, { token })
    assert.equal(r.status, 200, path)
    return r.data.data
  }
  const post = async (path, json) => {
    const r = await http.post('/api/' + path, { token, headers: { 'X-Request-Key': randomRef('SNAP') }, json })
    assert.ok(r.ok, path)
  }
  const day = '2024-02-29'
  const dashboard = () => get('finance/dashboard?startDate=' + day + '&endDate=' + day)
  const before = await dashboard()
  const during = await interleave(/FROM finance_accounts\s+WHERE deleted_at IS NULL/, dashboard, () =>
    post('finance/other-transactions', { accountId, direction: 1, amount: 0.1, happenedAt: day, counterpartAccountCode: '利息收入' }))
  assert.deepEqual(during, before)
  const after = await dashboard()
  const cents = value => Math.round(value * 100)
  for (const key of ['totalBalance','inAmount','netAmount']) assert.equal(cents(after.summary[key]) - cents(before.summary[key]), 10, key)
  assert.equal(cents(after.monthly[0].inAmount), cents(after.summary.inAmount))
  assert.equal(after.range.startDate, day)
  assert.equal(after.range.endDate, day)
  log.assert('新收款在下一次读取中同时反映到余额和流水', true)

  const aging = () => get('payments/aging?topLimit=2000')
  const old = await aging()
  const partyName = randomRef('快照')
  const current = await interleave(/FROM payment_records[\s\S]*GROUP BY (?:type, )?bucket/, aging, () =>
    post('payments', { type: 2, orderNo: randomRef('SNAP'), partyName, totalAmount: 0.2, dueDate: old.asOf, creditAccountCode: '6051' }))
  assert.deepEqual(current, old)
  const next = await aging()
  const due = data => data.receivable.dueDistribution.find(row => row.key === 'today')
  assert.equal(cents(due(next).amount) - cents(due(old).amount), 20)
  assert.equal(cents(next.receivable.total) - cents(old.receivable.total), 20)
  assert.equal(next.receivable.totalCount - old.receivable.totalCount, 1)
  assert.equal(next.receivable.topParties.find(row => row.partyName === partyName).overdueAmount, 0)
  assert.deepEqual(next.payable, old.payable)
  log.assert('新增应收不会只出现在催收名单中，当日到期未计逾期', true)
  for (const path of ['payments/aging?topLimit=2.5','payments/aging?topLimit=0','finance/dashboard?startDate=2026-02-29','finance/dashboard?startDate=2026-05-02&endDate=2026-05-01']) {
    assert.equal((await http.get('/api/' + path, { token })).status, 400)
  }
}

module.exports = { checkFinanceSnapshot, interleave }
