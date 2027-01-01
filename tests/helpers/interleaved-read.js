'use strict'

const assert = require('node:assert/strict')

// 第一次指定 SELECT 取回后，另一连接提交真实变更。不用延时猜测顺序，不改 SQL、结果或事务。
// 同时覆盖直接 pool.query 与借用连接的服务，回归到散读时应看到不一致的业务结果。
async function interleave(match, read, write) {
  const { pool } = require('../../backend/src/config/db')
  const original = pool.getConnection
  const query = pool.query
  let fired = false
  const wrap = (target, method) => async (sql, ...params) => {
    const result = await method.call(target, sql, ...params)
    if (!fired && match.test(sql)) {
      fired = true
      await write()
    }
    return result
  }
  pool.query = wrap(pool, query)
  pool.getConnection = async function (...args) {
    const conn = await original.apply(pool, args)
    if (fired) return conn
    return new Proxy(conn, {
      get(target, key) {
        if (key === 'query') return wrap(target, target.query)
        const value = target[key]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  try {
    const result = await read()
    assert.ok(fired, '必须实际交错执行两个请求')
    return result
  } finally {
    pool.getConnection = original
    pool.query = query
  }
}

module.exports = { interleave }
