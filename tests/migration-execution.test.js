'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const { splitSqlStatements } = require('../backend/src/database/sqlStatements')

const filename = '086_add_missing_indexes.sql'
const migrationSource = path.resolve(__dirname, '../backend/src/database/migrate.js')

function loadMigrator(file = filename) {
  const module = { exports: {} }
  const mocks = {
    fs: { readdirSync: () => [file], readFileSync: () => 'ALTER TABLE fixture ADD INDEX idx_fixture (id);' },
    path, 'mysql2/promise': {}, './sqlStatements': { splitSqlStatements }, '../config/env': { env: {} },
  }
  vm.runInNewContext(fs.readFileSync(migrationSource, 'utf8'), {
    module, __dirname: path.dirname(migrationSource), require: name => mocks[name], console: { log() {}, warn() {} },
  })
  return module.exports.runMigrations
}

function fixture({ apply = async () => {} } = {}) {
  let waiting = [], lockOwner
  const state = { marker: null, applied: false }
  function connect() {
    const conn = {
      async query(sql, params) {
        if (/GET_LOCK\(/.test(sql)) {
          if (lockOwner) await new Promise(resolve => waiting.push(resolve))
          lockOwner = conn
          return [[{ lockName: 'flowcube:fixture', acquired: 1 }]]
        }
        if (/RELEASE_LOCK\(/.test(sql)) {
          assert.equal(lockOwner, conn)
          lockOwner = null
          waiting.shift()?.()
          return [[{ released: 1 }]]
        }
        if (sql.startsWith('SELECT id FROM db_migrations')) return [state.applied ? [{ id: 1 }] : []]
        if (sql.startsWith('SELECT attempt.filename')) {
          return [state.marker ? [{ filename: state.marker, applied: state.applied ? 1 : null }] : []]
        }
        if (sql.startsWith('INSERT INTO db_migration_attempts')) state.marker = params[0]
        if (sql.startsWith('DELETE FROM db_migration_attempts')) state.marker = null
        if (sql.startsWith('ALTER TABLE fixture')) await apply()
        if (sql.startsWith('INSERT INTO db_migrations')) state.applied = true
        return [[]]
      },
    }
    return conn
  }
  return { state, connect, waiting: () => waiting.length }
}

test('concurrent connections serialize before reading the receipt and apply the DDL once', async () => {
  let applied = 0, signalFirst, releaseFirst
  const started = new Promise(resolve => { signalFirst = resolve })
  const pause = new Promise(resolve => { releaseFirst = resolve })
  const f = fixture({ apply: async () => { if (++applied === 1) { signalFirst(); await pause } } })
  const run = loadMigrator()
  const first = run({ connection: f.connect() })
  await started
  const second = run({ connection: f.connect() })
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(applied, 1)
    assert.equal(f.waiting(), 1)
  } finally {
    releaseFirst()
    await Promise.all([first, second])
  }
  assert.equal(applied, 1)
  assert.equal(f.state.marker, null)
})

test('an interrupted DDL without a success receipt is reported and never executed again automatically', async () => {
  let applied = 0
  const disconnect = new Error('fixture lost DDL acknowledgement')
  const f = fixture({ apply: async () => { if (++applied === 1) throw disconnect } })
  const run = loadMigrator()
  await assert.rejects(run({ connection: f.connect() }), error => error === disconnect)
  await assert.rejects(run({ connection: f.connect() }), {
    code: 'MIGRATION_ATTEMPT_UNRECONCILED',
    message: /086_add_missing_indexes\.sql/,
  })
  assert.equal(applied, 1)
  assert.equal(f.state.applied, false)
})

test('a durable receipt permits cleanup of the stale attempt without applying the migration again', async () => {
  const f = fixture({ apply: async () => assert.fail('recorded DDL should not run again') })
  f.state.marker = filename
  f.state.applied = true
  await loadMigrator()({ connection: f.connect() })
  assert.equal(f.state.marker, null)
})

const remarkFile = '359_container_merge_remark_capacity.sql'

function remarkGuardFixture(value) {
  const f = fixture()
  const connection = f.connect()
  const execute = connection.query.bind(connection)
  const calls = []
  connection.query = async (sql, params) => {
    calls.push(sql)
    if (/FROM information_schema\.COLUMNS/i.test(sql)) {
      assert.match(sql, /^\s*SELECT COUNT\(\*\) AS lossyComments/)
      assert.match(sql, /TABLE_SCHEMA = DATABASE\(\) AND COLUMN_NAME = 'remark'/)
      assert.match(sql, /TABLE_NAME = 'inventory_containers' AND CHARACTER_MAXIMUM_LENGTH = 200\s+AND COLUMN_COMMENT = '' AND OCTET_LENGTH\(COLUMN_COMMENT\) <> 0/)
      assert.match(sql, /TABLE_NAME = 'inventory_logs' AND CHARACTER_MAXIMUM_LENGTH = 500\s+AND COLUMN_COMMENT = '备注' AND CAST\(COLUMN_COMMENT AS BINARY\) <> CAST\('备注' AS BINARY\)/)
      if (value instanceof Error) throw value
      return [value === undefined ? [] : [{ lossyComments: value }]]
    }
    return execute(sql, params)
  }
  return { ...f, connection, calls, at: fragment => calls.findIndex(sql => sql.includes(fragment)) }
}

test('359 在迁移锁内检查注释，计数明确为零才登记尝试、执行并记录成功', async () => {
  for (const zero of [0, '0']) {
    const f = remarkGuardFixture(zero)
    const run = loadMigrator(remarkFile)
    await run({ connection: f.connection })
    const order = ['GET_LOCK(', 'SELECT id FROM db_migrations', 'AS lossyComments',
      'INSERT INTO db_migration_attempts', 'ALTER TABLE fixture', 'INSERT INTO db_migrations', 'RELEASE_LOCK(']
    const positions = order.map(f.at)
    assert.ok(positions.every((v, i) => v >= 0 && (i === 0 || positions[i - 1] < v)))
    assert.equal(f.state.applied, true)
    assert.equal(f.state.marker, null)
    await run({ connection: f.connection })
    assert.equal(f.calls.filter(sql => sql.includes('AS lossyComments')).length, 1)
    assert.equal(f.calls.filter(sql => sql.includes('ALTER TABLE fixture')).length, 1)
  }
})

test('359 注释可能被改写或查询结果不明确时保留原状，并释放迁移锁', async () => {
  const queryError = new Error('读取列定义失败')
  for (const value of [1, '1', 2, null, undefined, '', queryError]) {
    const f = remarkGuardFixture(value)
    await assert.rejects(loadMigrator(remarkFile)({ connection: f.connection }),
      error => value === queryError ? error === queryError :
        error.code === 'MIGRATION_PREFLIGHT_FAILED' && /359.*注释/.test(error.message))
    assert.equal(f.at('INSERT INTO db_migration_attempts'), -1)
    assert.equal(f.at('ALTER TABLE fixture'), -1)
    assert.equal(f.at('INSERT INTO db_migrations'), -1)
    assert.equal(f.state.marker, null)
    assert.equal(f.state.applied, false)
    assert.ok(f.at('RELEASE_LOCK(') > f.at('AS lossyComments') && f.at('AS lossyComments') >= 0)
  }
})

test('359 的既有尝试标记先按原恢复流程处理，其他迁移不触发注释判断', async () => {
  for (const applied of [false, true]) {
    const f = remarkGuardFixture(1)
    f.state.marker = remarkFile
    f.state.applied = applied
    const task = loadMigrator(remarkFile)({ connection: f.connection })
    if (applied) await task
    else await assert.rejects(task, { code: 'MIGRATION_ATTEMPT_UNRECONCILED' })
    assert.equal(f.state.marker, applied ? null : remarkFile)
    assert.equal(f.at('AS lossyComments'), -1)
    assert.equal(f.at('ALTER TABLE fixture'), -1)
  }
  const f = remarkGuardFixture(1)
  await loadMigrator()({ connection: f.connection })
  assert.equal(f.at('AS lossyComments'), -1)
  assert.equal(f.state.applied, true)
})
