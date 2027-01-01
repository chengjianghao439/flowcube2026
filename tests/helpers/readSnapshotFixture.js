'use strict'
const assert = require('node:assert/strict')

const begin = ['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
  'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY']

// 仅接受完整、按顺序执行的只读快照，业务 SQL 仍交给原来的用例逐条核对。
function attachReadSnapshot(pool) {
  const events = []
  let current
  pool.getConnection = async () => {
    events.push('borrow')
    let step = 0, done = false
    current = {
      async query(sql, params) {
        assert.equal(done, false)
        if (step < begin.length) {
          assert.equal(sql, begin[step++])
          events.push(sql)
          return []
        }
        assert.match(sql, /^\s*(SELECT|WITH)\b/i)
        assert.doesNotMatch(sql, /FOR\s+(?:UPDATE|SHARE)\b/i)
        return pool.query(sql, params)
      },
      async commit() { assert.equal(step, begin.length); done = true; events.push('commit') },
      async rollback() { done = true; events.push('rollback') },
      release() { assert.equal(done, true); events.push('release') },
    }
    return current
  }
  return {
    events,
    assertRead(end = 'commit') { assert.deepEqual(events, ['borrow', ...begin, end, 'release']) },
    assertConnection(conn) { assert.ok(current); assert.equal(conn, current) },
  }
}
module.exports = { attachReadSnapshot }
