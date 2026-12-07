'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { LOCK_HIERARCHIES, recordLockAcquisition, resetLockOrder, lockInOrder } = require('../backend/src/utils/lockOrder')
const { withTransaction, withIdempotentTransaction } = require('../backend/src/utils/tx')

function makeMockPool({ rollbackFails = false } = {}) {
  const events = []
  const conn = {
    async beginTransaction() { events.push('begin') },
    async commit() { events.push('commit') },
    async rollback() {
      events.push('rollback')
      if (rollbackFails) throw new Error('rollback broken')
    },
    release() { events.push('release') },
    async query() { return [[]] },
  }
  const pool = {
    async getConnection() {
      events.push('getConnection')
      return conn
    },
  }
  return { pool, conn, events }
}

test('withTransaction 正常提交、异常回滚且不吞原始错误、并支持嵌套复用 conn', async () => {
  const ok = makeMockPool()
  const value = await withTransaction(async (c) => {
    assert.equal(c, ok.conn)
    recordLockAcquisition(c, 'inventory', 'stock_dimension')
    recordLockAcquisition(c, 'inventory', 'container')
    return 42
  }, { pool: ok.pool })
  assert.equal(value, 42)
  assert.deepEqual(ok.events, ['getConnection', 'begin', 'commit', 'release'])

  // 事务结束后锁序状态已重置，同一物理连接再次借出时可重新从低层级起锁
  assert.doesNotThrow(() => recordLockAcquisition(ok.conn, 'inventory', 'customer'))
  resetLockOrder(ok.conn)

  // 嵌套传入既有 conn 时不重复开事务/提交/释放
  const nestedEvents = []
  const nested = await withTransaction(async (c) => {
    nestedEvents.push(c === ok.conn)
    return 'inner'
  }, { conn: ok.conn })
  assert.equal(nested, 'inner')
  assert.deepEqual(nestedEvents, [true])
  assert.equal(ok.events.length, 4)

  // 异常时即使 rollback 抛错，也保留原始业务异常并释放连接
  const fail = makeMockPool({ rollbackFails: true })
  let rolledBackErr = null
  await assert.rejects(
    withTransaction(async () => { throw new Error('ORIGINAL_BIZ_ERR') }, {
      pool: fail.pool,
      onRollback: (e) => { rolledBackErr = e.message },
    }),
    /ORIGINAL_BIZ_ERR/,
  )
  assert.equal(rolledBackErr, 'ORIGINAL_BIZ_ERR')
  assert.deepEqual(fail.events, ['getConnection', 'begin', 'rollback', 'release'])
})

test('lockOrder 严格拦截跨层级反向加锁，lockInOrder 按领域层级自动排序执行', async () => {
  const conn = {}
  recordLockAcquisition(conn, 'inventory', 'customer')
  recordLockAcquisition(conn, 'inventory', 'stock_dimension')
  recordLockAcquisition(conn, 'inventory', 'stock_dimension') // 同级重入允许
  recordLockAcquisition(conn, 'inventory', 'container')

  // 反向在 container 后锁 stock_dimension 或 customer 必须失败
  assert.throws(() => recordLockAcquisition(conn, 'inventory', 'stock_dimension'), { code: 'LOCK_ORDER_VIOLATION' })
  assert.throws(() => recordLockAcquisition(conn, 'inventory', 'customer'), { code: 'LOCK_ORDER_VIOLATION' })

  // 包裹作废域反向加锁必须失败
  recordLockAcquisition(conn, 'package_void', 'package')
  assert.throws(() => recordLockAcquisition(conn, 'package_void', 'warehouse_task'), { code: 'LOCK_ORDER_VIOLATION' })

  // lockInOrder 按既定层级排序并顺序执行
  resetLockOrder(conn)
  const order = []
  await lockInOrder(conn, 'finance_settlement', [
    { level: 'payment_record', acquire: async () => { order.push('payment_record') } },
    { level: 'finance_account', acquire: async () => { order.push('finance_account') } },
    { level: 'statement', acquire: async () => { order.push('statement') } },
  ])
  assert.deepEqual(order, [...LOCK_HIERARCHIES.finance_settlement])
})

test('withIdempotentTransaction 与真实 operationRequest 签名一致，同键重放直接返回原回执', async () => {
  let executed = 0
  let completed = null
  const mockOp = {
    async beginOperationRequest(_conn, { requestKey }) {
      if (requestKey === 'dup-key') return { replay: true, responseData: { id: 99, replayed: true } }
      return { enabled: true, id: 7, replay: false }
    },
    async beginResourceOperationRequest(_conn, { requestKey, resourceId }) {
      return { enabled: true, id: 8, replay: false, resourceId, requestKey }
    },
    async completeOperationRequest(_conn, requestState, opts = {}) {
      // 严格校验与真实 backend/src/utils/operationRequest.js:100 签名一致：
      // 第二参必须是 requestState 对象（含 enabled 与 id），第三参必须是 { data, message, resourceType, resourceId }
      assert.equal(typeof requestState, 'object')
      assert.equal(requestState.enabled, true)
      assert.ok(requestState.id > 0)
      completed = { id: requestState.id, opts }
    },
  }
  const first = makeMockPool()
  const res1 = await withIdempotentTransaction({ action: 'demo.op', requestKey: 'fresh-key', pool: first.pool, operationRequest: mockOp }, async () => {
    executed += 1
    return { id: 99 }
  })
  assert.deepEqual(res1, { id: 99 })
  assert.equal(executed, 1)
  assert.deepEqual(completed, {
    id: 7,
    opts: { data: { id: 99 }, message: null, resourceType: null, resourceId: null },
  })

  const second = makeMockPool()
  const res2 = await withIdempotentTransaction({ action: 'demo.op', requestKey: 'dup-key', pool: second.pool, operationRequest: mockOp }, async () => {
    executed += 1
    return { id: 100 }
  })
  assert.deepEqual(res2, { id: 99, replayed: true })
  assert.equal(executed, 1, '重放必须直接返回原回执，不得重复执行写逻辑')

  // 资源级幂等路径也应正确传递 resourceId 与 requestState
  const third = makeMockPool()
  await withIdempotentTransaction({
    action: 'demo.res',
    resourceId: 42,
    requestKey: 'res-key',
    pool: third.pool,
    operationRequest: mockOp,
    getCompletionMeta: () => ({ resourceType: 'invoice', message: '完成' }),
  }, async () => ({ ok: true }))
  assert.deepEqual(completed, {
    id: 8,
    opts: { data: { ok: true }, message: '完成', resourceType: 'invoice', resourceId: 42 },
  })
})
