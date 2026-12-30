'use strict'

const assert = require('node:assert/strict')

// 在真实读连接取完明细、尚未取扫码记录时，用第二个 HTTP 请求完成第一次建标。
// 仅控制执行时点；不替换任何数据库返回值。
async function verifyDuringInitRead(batchId, item, read, verify) {
  const { pool } = require('../../backend/src/config/db')
  const acquire = pool.getConnection
  const query = pool.query
  const restore = () => {
    pool.getConnection = acquire
    pool.query = query
  }
  let reply
  let calls = 0
  // pool.query 可能也经过 getConnection 包装。对同一组返回行只触发一次。
  const intercepted = new WeakSet()
  const intercept = run => async (sql, values, ...rest) => {
    const result = await run(sql, values, ...rest)
    if (/^\s*SELECT i\.\*[^]*?FROM stock_init_items i\b/i.test(sql)
      && result[0].some(row => row.id === item.id && row.batch_id === batchId)
      && !intercepted.has(result[0])) {
      intercepted.add(result[0])
      calls++
      restore()
      reply = await verify()
      assert.ok(reply.ok, '独立 PDA 请求必须在读取逐箱记录之前完成保存')
    }
    return result
  }
  pool.query = intercept(query.bind(pool))
  pool.getConnection = async function (...args) {
    const conn = await acquire.apply(this, args)
    return new Proxy(conn, {
      get(target, key) {
        if (key === 'query') return intercept(target.query.bind(target))
        const value = target[key]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  try {
    const before = await read()
    assert.equal(calls, 1)
    assert.ok(before.ok)
    const result = before.data.data
    const oldBatch = Array.isArray(result) ? result.find(b => b.id === batchId) : result
    const old = oldBatch.items.find(i => i.id === item.id)
    assert.equal(old.status, 1)
    assert.equal(old.verifiedQty, null)
    assert.deepEqual(old.scans, [], '第一份明细不能拼接另一次核实的新标签')
    assert.equal(old.formalVersion, item.formalVersion)
    assert.equal(old.evidenceInvalid, false)
    return reply
  } finally {
    restore()
  }
}

module.exports = { verifyDuringInitRead }
