'use strict'

// 只使用 configureTestEnvironment 指向的独立 MySQL 测试库；SQL 钩子仅控制真实查询时序。
require('./helpers/testEnvironment').configureTestEnvironment()
const assert = require('node:assert/strict')
const { prepareSmokeContext, randomRef } = require('./helpers/smokeTestKit')
const { pool } = require('../backend/src/config/db')
const accounts = require('../backend/src/modules/finance/finance-accounts.service')
const receipts = require('../backend/src/modules/payments/payment-receipts.service')
const { generateContainerCode } = require('../backend/src/utils/codeGenerator')
const op = { userId: 1, realName: 'Finance regression', operatorId: 1, operatorName: 'Finance regression' }
const failures = []
let passed = 0
const createdAccounts = []
const q = (...args) => pool.query(...args)
async function test(name, run) {
  try { await run(); passed++; console.log('[PASS]', name) }
  catch (e) { failures.push(name); console.error('[FAIL]', name, e.message) }
}
async function account(openingBalance = 0) {
  const a = await accounts.create({ name: 'Prelaunch regression', type: 1, openingBalance }, op)
  createdAccounts.push(a.id)
  return a
}
function deferred() { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
function timeout(promise) { return Promise.race([promise, new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('SQL timing hook timed out')), 5000); t.unref() })]) }

async function main() {
  const ctx = await prepareSmokeContext()
  try {
    await test('F01 concurrent receipts retain both committed amounts despite prior RR snapshot', async () => {
      const a = await account()
      const ready = deferred(), resume = deferred()
      const get = pool.getConnection.bind(pool)
      let intercepted = false
      pool.getConnection = async () => {
        const conn = await get()
        if (!intercepted) {
          intercepted = true
          const query = conn.query.bind(conn)
          conn.query = async (...args) => {
            const result = await query(...args)
            if (String(args[0]).startsWith('SELECT value FROM sys_settings')) { ready.resolve(); await resume.promise }
            return result
          }
        }
        return conn
      }
      const second = receipts.create({ type: 2, partyName: 'Regression', amount: 20, paymentDate: '2026-09-05', accountId: a.id }, op)
      try {
        await timeout(ready.promise)
        await receipts.create({ type: 2, partyName: 'Regression', amount: 10, paymentDate: '2026-09-05', accountId: a.id }, op)
      } finally { resume.resolve(); pool.getConnection = get }
      await second
      assert.equal((await accounts.findById(a.id)).currentBalance, 30)
      const tx = await accounts.findTransactions({ accountId: a.id })
      assert.deepEqual(tx.list.map(r => r.balanceAfter).sort((a, b) => a - b), [10, 30])
      assert.equal(tx.list[0].happenedAt, '2026-09-05')
    })
    await test('两个独立账户同时写入首笔流水均成功，原键重放各保留一笔', async () => {
      const entries = [
        { id: (await account(500)).id, expectedBalance: 500, targetBalance: 505, key: randomRef('first-a') },
        { id: (await account()).id, expectedBalance: 0, targetBalance: 1, key: randomRef('first-b') },
      ]
      const insert = deferred(), waiting = new Set()
      const get = pool.getConnection
      pool.getConnection = async () => {
        const conn = await get.call(pool)
        const query = conn.query.bind(conn)
        conn.query = async (...args) => {
          if (/^INSERT INTO finance_account_transactions/.test(args[0])) {
            conn.query = query
            waiting.add(args[1][0])
            if (waiting.size === 2) insert.resolve()
            await timeout(insert.promise)
          }
          return query(...args)
        }
        return conn
      }
      const adjust = ({ id, expectedBalance, targetBalance, key }) => accounts.adjust(id, { expectedBalance, targetBalance }, op, key)
      let results
      try { results = await Promise.allSettled(entries.map(adjust)) }
      finally { pool.getConnection = get }
      assert.equal(waiting.size, 2)
      for (const [i, result] of results.entries()) {
        if (result.status === 'rejected') throw result.reason
        const { id, targetBalance } = entries[i]
        assert.equal(result.value.balance, targetBalance)
        assert.deepEqual(await adjust(entries[i]), result.value)
        assert.equal((await accounts.findById(id)).currentBalance, targetBalance)
        const tx = await accounts.findTransactions({ accountId: id })
        assert.deepEqual(tx.list.map(row => row.balanceAfter), [targetBalance])
      }
    })
    await test('并发倒序收支按最新已提交流水重算逐笔余额，原键核对仍返回本笔余额', async () => {
      const { id } = await account(500)
      const earlier = { accountId: id, amount: 100, direction: 1, happenedAt: '2026-11-20' }
      const key = randomRef('retro-fund')
      const ready = deferred(), resume = deferred()
      const get = pool.getConnection
      pool.getConnection = async () => {
        const conn = await get.call(pool)
        pool.getConnection = get
        const query = conn.query.bind(conn)
        conn.query = async (...args) => {
          const result = await query(...args)
          if (/^SELECT[\s\S]*FROM operation_requests/.test(args[0])) {
            conn.query = query
            ready.resolve()
            await resume.promise
          }
          return result
        }
        return conn
      }
      const pending = accounts.createOtherTransaction(earlier, op, key)
      try {
        await timeout(ready.promise)
        await accounts.createOtherTransaction({ ...earlier, amount: 50, happenedAt: '2026-11-25' }, op)
      } finally {
        pool.getConnection = get
        resume.resolve()
      }
      const ack = await pending
      const replay = await accounts.createOtherTransaction(earlier, op, key)
      const tx = await accounts.findTransactions({ accountId: id })
      assert.equal((await accounts.findById(id)).currentBalance, 650)
      assert.deepEqual(tx.list.map(r => [r.happenedAt, r.balanceAfter]), [['2026-11-25', 650], ['2026-11-20', 600]])
      assert.equal(ack.balanceAfter, 600)
      assert.deepEqual(replay, ack)
    })
    await test('F02 deletion and receipt serialize: never delete an account with a committed transaction', async () => {
      const a = await account()
      const ready = deferred(), resume = deferred()
      const get = pool.getConnection.bind(pool), query = pool.query.bind(pool)
      let intercepted = false
      const wrap = fn => async (...args) => {
        const result = await fn(...args)
        if (!intercepted && /finance_account_transactions/.test(String(args[0])) && /^SELECT/.test(String(args[0]))) {
          intercepted = true; ready.resolve(); await resume.promise
        }
        return result
      }
      pool.query = wrap(query)
      pool.getConnection = async () => { const c = await get(); c.query = wrap(c.query.bind(c)); return c }
      const deletion = accounts.softDelete(a.id).then(() => true, () => false)
      let outcomes
      try {
      await timeout(ready.promise)
      // Once the check is paused, start a real write. A locked deletion makes this write wait.
      const receipt = receipts.create({ type: 2, partyName: 'Regression', amount: 30, paymentDate: '2026-09-05', accountId: a.id }, op).then(() => true, () => false)
      await new Promise(resolve => setTimeout(resolve, 150))
      resume.resolve()
      outcomes = await Promise.all([deletion, receipt])
      } finally { resume.resolve(); pool.query = query; pool.getConnection = get; await deletion }
      assert.equal(outcomes.filter(Boolean).length, 1)
      const [[r]] = await q('SELECT deleted_at,(SELECT COUNT(*) FROM finance_account_transactions WHERE account_id=?) AS n FROM finance_accounts WHERE id=?', [a.id, a.id])
      assert.ok(!r.deleted_at || Number(r.n) === 0)
    })
    await test('O01 cold seed observes committed legacy containers after an earlier RR snapshot', async () => {
      const conn = await pool.getConnection()
      let containerId
      try {
        // 共享测试库可重复运行；新提交的旧条码必须高于本轮已有最大值。
        const [[existing]] = await q("SELECT COALESCE(MAX(CAST(SUBSTRING(barcode,2) AS UNSIGNED)),0) maxNum FROM inventory_containers WHERE barcode REGEXP '^B[0-9]+$'")
        const legacyNumber = Math.max(900000, Number(existing.maxNum) + 1000)
        await q("DELETE FROM daily_sequences WHERE seq_key='inventory_containers:barcode:B'")
        await conn.beginTransaction()
        await conn.query('SELECT value FROM sys_settings LIMIT 1')
        const [created] = await q("INSERT INTO inventory_containers(barcode,product_id,warehouse_id,status) VALUES(?,?,?,4)", [`B${legacyNumber}`, ctx.product.id, ctx.warehouse.id])
        containerId = created.insertId
        const code = await generateContainerCode(conn, 'B')
        assert.equal(code, `B${legacyNumber + 1}`)
      } finally {
        await conn.rollback(); conn.release()
        if (containerId) await q('DELETE FROM inventory_containers WHERE id=?', [containerId])
      }
    })
    await test('O01 concurrent transactional callers serialize without shared-lock upgrade deadlocks', async () => {
      await generateContainerCode(pool, 'I')
      const codes = await Promise.all(Array.from({ length: 8 }, async () => {
        const conn = await pool.getConnection()
        try {
          await conn.beginTransaction()
          const code = await generateContainerCode(conn, 'I')
          await conn.commit()
          return code
        } catch (error) { await conn.rollback(); throw error } finally { conn.release() }
      }))
      assert.equal(new Set(codes).size, 8)
    })
    await test('O01 concurrent cold initialization with pool and transactions stays unique above legacy maximum', async () => {
      for (const prefix of ['I', 'B']) {
        await q('DELETE FROM daily_sequences WHERE seq_key=?', [`inventory_containers:barcode:${prefix}`])
        const legacy = prefix === 'I' ? 'CNT950000' : 'B960000'
        const [row] = await q('INSERT INTO inventory_containers(barcode,product_id,warehouse_id,status) VALUES(?,?,?,4)', [legacy, ctx.product.id, ctx.warehouse.id])
        try {
          const codes = await Promise.all(Array.from({ length: 8 }, async (_, n) => {
            if (n % 2) return generateContainerCode(pool, prefix)
            const conn = await pool.getConnection()
            try {
              await conn.beginTransaction()
              const code = await generateContainerCode(conn, prefix)
              await conn.commit()
              return code
            } catch (error) { await conn.rollback(); throw error } finally { conn.release() }
          }))
          assert.equal(new Set(codes).size, 8)
          assert.ok(codes.every(code => Number(code.slice(1)) > (prefix === 'I' ? 950000 : 960000)))
        } finally { await q('DELETE FROM inventory_containers WHERE id=?', [row.insertId]) }
      }
    })
    await test('O01 existing container sequence avoids repeated full-table aggregate and is concurrent-safe', async () => {
      await generateContainerCode(pool, 'I')
      const conn = await pool.getConnection()
      const query = conn.query.bind(conn)
      let scans = 0
      conn.query = async (...args) => { if (/MAX\(/i.test(String(args[0])) && /inventory_containers/.test(String(args[0]))) scans++; return query(...args) }
      const codes = []
      try { for (let n = 0; n < 3; n++) codes.push(await generateContainerCode(conn, 'I')) } finally { conn.release() }
      assert.equal(scans, 0)
      const concurrent = await Promise.all(Array.from({ length: 8 }, () => generateContainerCode(pool, 'I')))
      assert.equal(new Set([...codes, ...concurrent]).size, 11)
    })
  } finally {
    if (createdAccounts.length) {
      await q('DELETE FROM finance_account_transactions WHERE account_id IN (?)', [createdAccounts])
      await q('DELETE FROM payment_receipts WHERE account_id IN (?)', [createdAccounts])
      await q('DELETE FROM finance_accounts WHERE id IN (?)', [createdAccounts])
    }
    await ctx.close()
    await pool.end()
  }
  console.log(`${passed} passed, ${failures.length} failed`)
  if (failures.length) process.exitCode = 1
}
main().then(() => process.exit(process.exitCode || 0)).catch(e => { console.error(e); process.exit(1) })
