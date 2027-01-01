'use strict'

const { pool } = require('../../config/db')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { moneyUnits, moneyNumber } = require('../../utils/decimalMoney')
const AppError = require('../../utils/AppError')

// 账龄跨现结、月结，1 应付、2 应收。历史未设到期日时仅账龄用创建日估算。
const BUCKETS = [
  { key: 'current', label: '未到期' },
  { key: 'd1_30', label: '逾期 1–30 天' },
  { key: 'd31_60', label: '逾期 31–60 天' },
  { key: 'd61_90', label: '逾期 61–90 天' },
  { key: 'd90p', label: '逾期 91 天及以上' },
]
const DUE_BUCKETS = [
  { key: 'overdue', label: '已逾期' }, { key: 'today', label: '今日到期' },
  { key: 'next7', label: '未来 7 天' }, { key: 'later', label: '7 天以后' },
  { key: 'unknown', label: '未设置到期日' },
]

// 明细、导出和看板沿用各自的小名单。保留原有批量核对所需的 2000 条。
function partyLimit(value) {
  const limit = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000) {
    throw new AppError('账龄名单条数须为 1 至 2000 的整数', 400, 'INVALID_AGING_LIMIT')
  }
  return limit
}

const OPEN_BALANCES = `
  SELECT type, party_name, balance, due_date, DATEDIFF(?, COALESCE(due_date, DATE(created_at))) AS days_late
    FROM payment_records
   WHERE type IN (?) AND status <> 3 AND balance > 0`

async function readBuckets(conn, asOf, types) {
  const [rows] = await conn.query(
    `SELECT type,
            CASE WHEN days_late <= 0 THEN 'current'
                 WHEN days_late <= 30 THEN 'd1_30'
                 WHEN days_late <= 60 THEN 'd31_60'
                 WHEN days_late <= 90 THEN 'd61_90'
                 ELSE 'd90p' END AS bucket,
            CASE WHEN due_date IS NULL THEN 'unknown'
                 WHEN days_late > 0 THEN 'overdue'
                 WHEN days_late = 0 THEN 'today'
                 WHEN days_late >= -7 THEN 'next7'
                 ELSE 'later' END AS dueBucket,
            COUNT(*) AS cnt, SUM(balance) AS amt
       FROM (${OPEN_BALANCES}) AS open_records
      GROUP BY type, bucket, dueBucket`, [asOf, types],
  )
  return rows
}

function sum(rows) {
  let amount = 0n, count = 0
  for (const row of rows) {
    amount += moneyUnits(row.amt)
    count += Number(row.cnt)
  }
  return { amount: moneyNumber(amount), count }
}

function distribution(rows, definitions, field) {
  return definitions.map(b => ({ ...b, ...sum(rows.filter(r => r[field] === b.key)) }))
}

function exposure(rows) {
  const all = sum(rows), overdue = sum(rows.filter(r => r.bucket !== 'current'))
  return {
    buckets: distribution(rows, BUCKETS, 'bucket'),
    total: all.amount, totalCount: all.count,
    overdueAmount: overdue.amount, overdueCount: overdue.count,
  }
}

async function topParties(type, limit = 8, conn = pool, asOf = beijingTodayYmd()) {
  const [rows] = await conn.query(
    `SELECT party_name AS partyName, COUNT(*) AS cnt, SUM(balance) AS amt,
            SUM(CASE WHEN days_late > 0 THEN balance ELSE 0 END) AS overdueAmt,
            MAX(days_late) AS maxOverdue
       FROM (${OPEN_BALANCES}) AS open_records
      GROUP BY party_name
      ORDER BY amt DESC, party_name
      LIMIT ?`,
    [asOf, [type], partyLimit(limit)],
  )
  return rows.map(r => ({
    partyName: r.partyName, count: Number(r.cnt), amount: Number(r.amt),
    overdueAmount: Number(r.overdueAmt), maxOverdueDays: Math.max(0, Number(r.maxOverdue)),
  }))
}

async function dueDistribution(type, conn = pool) {
  return distribution(await readBuckets(conn, beijingTodayYmd(), [type]), DUE_BUCKETS, 'dueBucket')
}

async function aging({ topLimit = 8 } = {}) {
  const limit = partyLimit(topLimit)
  return withReadSnapshot(pool, async conn => {
    const asOf = beijingTodayYmd()
    const rows = await readBuckets(conn, asOf, [1, 2])
    const ar = rows.filter(r => Number(r.type) === 2)
    const ap = rows.filter(r => Number(r.type) === 1)
    return {
      asOf,
      receivable: {
        ...exposure(ar), dueDistribution: distribution(ar, DUE_BUCKETS, 'dueBucket'),
        topParties: await topParties(2, limit, conn, asOf),
      },
      payable: { ...exposure(ap), topParties: await topParties(1, limit, conn, asOf) },
    }
  })
}

module.exports = { aging, topParties, dueDistribution }
