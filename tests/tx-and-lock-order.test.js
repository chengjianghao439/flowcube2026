'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { setImmediate } = require('node:timers/promises')
const vm = require('node:vm')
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

// 运行真实的设备服务、范围校验和事务封装。隔离数据库入口，变异仅作用于内存中的副本。
function loadDeviceService(pool, events, omitRevokeConnection) {
  function load(file, stubs, mutate = false) {
    const filename = require.resolve(file)
    const localRequire = createRequire(filename)
    const mod = { exports: {} }
    let source = readFileSync(filename, 'utf8')
    if (mutate) {
      const original = source.replace(/^\s*\/\/.*$/gm, '')
      source = original.replace(/(await revokeSessions\(id, `设备状态改为 \$\{status\}`), conn\)/, '$1)')
      assert.notEqual(source, original, '必须实际移除 setStatus 吊销时传入的连接')
    }
    vm.runInNewContext(source, {
      module: mod,
      require: id => Object.hasOwn(stubs, id) ? stubs[id] : localRequire(id),
    }, { filename })
    return mod.exports
  }
  const scope = load('../backend/src/utils/warehouseScope', { '../config/db': { pool } })
  return load('../backend/src/modules/pda-devices/pda-devices.service', {
    '../../config/db': { pool },
    '../../utils/warehouseScope': scope,
    '../../utils/operationRequest': {},
    '../../utils/tx': {
      withTransaction(fn, options) {
        assert.equal(options?.pool, pool)
        events.push('withTransaction')
        return withTransaction(fn, options)
      },
    },
  }, omitRevokeConnection)
}

function deviceTransaction({ status = 'active', moved = false, absent = false, failRevoke = false, omitConn = false } = {}) {
  const { pool, conn, events } = makeMockPool()
  const committed = { id: 41, warehouse_id: 7, status, active_sessions: 1 }
  const pending = { ...committed }
  const failure = new Error('吊销已执行，返回结果前失败')
  const revoke = async (row, event) => {
    await setImmediate()
    events.push(event)
    const affectedRows = row.active_sessions
    row.active_sessions = 0
    if (failRevoke) throw failure
    return [{ affectedRows }]
  }
  pool.query = async (sql, params) => {
    assert.deepEqual([...params], [41])
    if (/^UPDATE pda_device_sessions /.test(sql)) return revoke(committed, 'autocommit')
    assert.match(sql, /FROM pda_devices d/)
    events.push('pre-read')
    return [[{ ...committed }]]
  }
  conn.query = async (sql, params) => {
    if (/^UPDATE pda_devices SET status/.test(sql)) {
      events.push('status')
      assert.equal(params[1], 41)
      const changed = pending.status !== params[0]
      pending.status = params[0]
      return [{ affectedRows: Number(changed) }]
    }
    assert.deepEqual([...params], [41])
    if (/FOR UPDATE/.test(sql)) {
      assert.match(sql, /FROM pda_devices WHERE id = \? AND deleted_at IS NULL FOR UPDATE/)
      events.push('lock')
      if (moved) pending.warehouse_id = 8
      return [absent ? [] : [{ ...pending }]]
    }
    if (/^UPDATE pda_device_sessions /.test(sql)) return revoke(pending, 'revoke')
    assert.match(sql, /FROM pda_devices d/)
    events.push('read')
    return [[{ ...pending }]]
  }
  conn.commit = async () => {
    events.push('commit')
    Object.assign(committed, pending)
  }
  const service = loadDeviceService(pool, events, omitConn)
  return { change: next => service.setStatus(41, next, [7]), committed, events, failure }
}

const deviceLock = ['pre-read', 'withTransaction', 'getConnection', 'begin', 'lock']

test('PDA 设备状态更新只借一次事务连接，重复停用与报废也吊销，启用保留原票', async () => {
  for (const [from, to] of [['active', 'disabled'], ['disabled', 'disabled'], ['active', 'retired'], ['disabled', 'active']]) {
    const { change, committed, events } = deviceTransaction({ status: from })
    const result = await change(to)
    await setImmediate()
    const enable = to === 'active'
    assert.deepEqual(events, [...deviceLock, 'status', ...(enable ? [] : ['revoke']), 'read', 'commit', 'release'])
    assert.equal(result.status, to)
    assert.equal(committed.status, to)
    assert.equal(result.revokedSessions, enable ? 0 : 1)
    assert.equal(result.activeSessions, enable ? 1 : 0)
    assert.equal(committed.active_sessions, result.activeSessions)
  }
})

test('停用预读后改仓或删除，锁后复核失败即回滚，不能先写再靠详情查询拒绝', async () => {
  for (const [opts, error] of [[{ moved: true }, { statusCode: 403, code: 'WAREHOUSE_SCOPE_DENIED' }], [{ absent: true }, { statusCode: 404 }]]) {
    const { change, events } = deviceTransaction(opts)
    await assert.rejects(change('disabled'), error)
    assert.deepEqual(events, [...deviceLock, 'rollback', 'release'])
  }
})

test('吊销写入后失败只回滚一次，不遗留独立提交或迟到写入，漏传 conn 的变异必须被抓到', async () => {
  async function run(omitConn) {
    const tx = deviceTransaction({ failRevoke: true, omitConn })
    await assert.rejects(tx.change('disabled'), err => err === tx.failure)
    await setImmediate()
    return tx
  }
  function assertRolledBack({ committed, events }) {
    assert.equal(committed.status, 'active')
    assert.equal(committed.active_sessions, 1, '吊销脱离事务')
    assert.deepEqual(events, [...deviceLock, 'status', 'revoke', 'rollback', 'release'])
  }
  assertRolledBack(await run(false))
  const mutant = await run(true)
  assert.deepEqual(mutant.events, [...deviceLock, 'status', 'autocommit', 'rollback', 'release'])
  assert.throws(() => assertRolledBack(mutant), /吊销脱离事务/)
})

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

test('销退收货、质检、上架的事务错误只转交一次，响应失败不回滚已提交的作业', async () => {
  const { loader } = require('./helpers/offlineModuleLoader')
  const file = name => require.resolve('../backend/src/' + name)
  for (const action of ['receive', 'check', 'putaway']) {
    for (const stage of ['borrow', 'begin', 'business', 'commit', 'response', 'success']) {
      const { pool, conn, events } = makeMockPool({ rollbackFails: true })
      const primary = Error(stage)
      const record = step => { events.push(step); if (stage === step) throw primary }
      pool.getConnection = async () => { record('borrow'); return conn }
      conn.beginTransaction = async () => record('begin')
      conn.commit = async () => record('commit')
      const service = { async [action](tx, id, input) {
        assert.equal(tx, conn)
        assert.equal(id, 3)
        assert.equal(input.requestKey, 'synthetic')
        assert.equal(input.pdaWarehouseId, 8)
        assert.deepEqual(input.scopeWarehouseIds, [8])
        record('business')
        return { productId: 5, warehouseId: 8 }
      } }
      const load = loader(new Map([
        [file('config/db'), { pool }],
        [file('modules/return-tasks/return-tasks.service'), service],
        [file('modules/fulfillment/fulfillment.refresh'), { notifyFulfillment() { record('notify') } }],
      ]))
      const controller = load(file('modules/return-tasks/return-tasks.controller'))
      const req = { params: { id: 3 }, body: {}, headers: { 'x-request-key': 'synthetic' }, user: { userId: 1, warehouseIds: [8] }, pda: { warehouseId: 8 } }
      const errors = []
      await controller[action](req, { status: () => ({ json() { record('response') } }) }, e => errors.push(e))
      assert.equal(errors.length, stage === 'success' ? 0 : 1)
      if (errors.length) assert.equal(errors[0], primary)
      const committed = ['success', 'response'].includes(stage)
      assert.equal(events.filter(e => e === 'rollback').length, Number(!committed && stage !== 'borrow'))
      assert.equal(events.filter(e => e === 'release').length, Number(stage !== 'borrow'))
      assert.equal(events.includes('notify'), committed && action === 'putaway')
      if (committed) assert.ok(events.indexOf('commit') < events.indexOf('response'))
    }
  }
})
