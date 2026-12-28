'use strict'
const assert = require('node:assert/strict')
const { test } = require('node:test')
const calls = []
const dbPath = require.resolve('../backend/src/config/db')
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: async (sql, params) => { calls.push({ sql, params }); return sql.includes('COUNT(*)') ? [[{ total: 1 }]] : [[{ id: 91, task_no: 'WT-91', warehouse_id: 8, status: 2 }]] } } } }
const { pool } = require(dbPath)
const failures = []
const helpers = require('../backend/src/modules/warehouse-tasks/warehouse-tasks.helpers')
helpers.logSideEffectFailure = (message, error, meta) => failures.push({ message, error, meta })
const service = require('../backend/src/modules/warehouse-tasks/warehouse-tasks.sorting-bin')
test('精确任务过滤在分页前应用，并同仓库、范围、资格条件用于数据与计数', async () => {
  calls.length = 0
  const result = await service.listAwaitingSortingBin({ taskId: 91, warehouseId: 8, scopeWarehouseIds: [8], pageSize: 20 })
  assert.equal(result.list[0].id, 91)
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.match(call.sql, /wt\.id=\?/)
    assert.match(call.sql, /wt\.warehouse_id=\?/)
    assert.match(call.sql, /wt\.warehouse_id IN/)
    assert.match(call.sql, /wt\.sorting_bin_id IS NULL/)
    assert.match(call.sql, /wt\.cancel_requested_at IS NULL AND wt\.adjustment_requested_at IS NULL/)
    assert.ok(call.params.includes(91))
  }
})

test('提交后只批量预查一次空格，按原顺序独立补分，一个仓失败不影响下一仓', async t => {
  const lookups = [], events = []
  failures.length = 0
  t.mock.method(pool, 'query', async (sql, params) => {
    lookups.push({ sql, params })
    return [[{ warehouse_id: '8' }, { warehouse_id: 2 }]]
  })
  pool.getConnection = async () => ({
    async beginTransaction() { events.push('begin') },
    async query(sql, params) {
      if (sql.startsWith('SET TRANSACTION')) return []
      events.push(params[0])
      if (params[0] === 2) throw new Error('warehouse busy')
      return [[]]
    },
    async commit() { events.push('commit') },
    async rollback() { events.push('rollback') },
    release() { events.push('release') },
  })
  await service.autoAssignAfterCommit([], 'test')
  assert.equal(lookups.length, 0)
  await service.autoAssignAfterCommit([2, 5, '2', 8], 'test')
  assert.equal(lookups.length, 1)
  assert.deepEqual(lookups[0].params, [[2, 5, 8]])
  assert.match(lookups[0].sql, /warehouse_id IN \(\?\) AND status=1 AND current_task_id IS NULL/)
  const { ASSIGNABLE_CODE_SQL } = require('../backend/src/modules/sorting-bins/sorting-bins.code')
  assert.ok(ASSIGNABLE_CODE_SQL && lookups[0].sql.includes(ASSIGNABLE_CODE_SQL), '预查不能把旧异常编号计为空位')
  assert.deepEqual(events, ['begin', 2, 'rollback', 'release', 'begin', 8, 'commit', 'release'])
  assert.deepEqual(failures.map(f => f.meta), [{ warehouseId: 2, source: 'test' }])
})

test('空格预查异常只记录一次，不改变已提交的业务结果', async t => {
  failures.length = 0
  const error = new Error('unavailable')
  t.mock.method(pool, 'query', async () => { throw error })
  await service.autoAssignAfterCommit([1, 2], 'test')
  assert.equal(failures.length, 1)
  assert.equal(failures[0].error, error)
  assert.deepEqual(failures[0].meta, { warehouseIds: [1, 2], source: 'test' })
})

test('数据库格号边界与扫码和打印的 trim 规则一致，内部空格不参与边界判断', () => {
  const { assertSortingBinCode, ASSIGNABLE_CODE_SQL } = require('../backend/src/modules/sorting-bins/sorting-bins.code')
  const spaces = Array.from({ length: 0x10000 }, (_, i) => String.fromCharCode(i)).filter(ch => !ch.trim())
  const encoded = spaces.map(ch => Buffer.from(ch).toString('hex').toUpperCase()).sort()
  const sets = Array.from(ASSIGNABLE_CODE_SQL.matchAll(/NOT IN \(([^)]+)\)/g), match =>
    Array.from(match[1].matchAll(/'([A-F0-9]*)'/g), item => item[1]).sort())
  assert.deepEqual(sets, [['', ...encoded], ['', ...encoded]])
  for (const space of spaces) {
    assert.throws(() => assertSortingBinCode(space + 'A'), { code: 'SORTING_BIN_CODE_AMBIGUOUS' })
    assert.throws(() => assertSortingBinCode('A' + space), { code: 'SORTING_BIN_CODE_AMBIGUOUS' })
  }
  assert.equal(assertSortingBinCode('A 02'), 'A 02')
})
