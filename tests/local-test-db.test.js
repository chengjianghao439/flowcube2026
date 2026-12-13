'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const vm = require('node:vm')
const { gzipSync } = require('node:zlib')
const { spawnSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const tool = path.resolve(__dirname, '../scripts/local-test-db.cjs')
const WEEK = 7 * 24 * 60 * 60 * 1000

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-local-test-db-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const dir = path.join(home, '.config/flowcube/test-db-failures')
  const log = path.join(home, 'commands')
  fs.writeFileSync(log, '')
  const stub = (name, body) => fs.writeFileSync(path.join(home, name),
    '#!/bin/sh\necho "' + name + ' $*" >> "$FC_LOG"\n' + body, { mode: 0o700 })
  stub('colima', 'echo "/dev/vdb1 200000 140000 50000 $FC_USAGE /var/lib/docker"')
  stub('docker', 'echo "Local Volumes 8"')
  function run(args, env = {}) {
    return spawnSync(process.execPath, [tool, ...args], {
      encoding: 'utf8', timeout: 5000,
      env: { HOME: home, PATH: home + path.delimiter + process.env.PATH, FC_LOG: log, FC_USAGE: '79%', ...env },
    })
  }
  return { home, dir, run, log: () => fs.readFileSync(log, 'utf8') }
}

test('普通数据库套件只能用受支持的项目脚本，专属归属门不可绕过', () => {
  const { databaseFor } = require(tool)
  assert.equal(databaseFor(['smoke:mainline', 'smoke:finance']), 'flowcube_local_test')
  assert.equal(databaseFor(['smoke:party-ledger']), 'flowcube_local_test')
  assert.equal(databaseFor(['test:integration']), 'flowcube_integration_test')
  assert.equal(databaseFor(['smoke:audit-20260926']), 'flowcube_payable_test')
  for (const name of ['plastic-box-batch-a', 'plastic-box-pick', 'pick-code-downstream', 'pack-quota', 'pick-cancel-return',
    'pick-label-reprint-lifecycle', 'pack-remove-void-replay', 'pack-finish-receipt-tx', 'pack-done-replay']) {
    assert.throws(() => databaseFor(['smoke:' + name]), /3307/)
  }
  for (const list of [[], ['test:integration', 'smoke:finance'], ['smoke:pages'], ['smoke:purchase-repair'],
    ['smoke:go-live-runtime'], ['smoke:go-live-owned'], ['smoke:change-records-regressions'],
    ['smoke:mainline', '--prefix'], ['smoke:x;exit'], ['release:prod'], ['smoke:nonexistent']]) {
    assert.throws(() => databaseFor(list), list.join(','))
  }
})

test('保留七整天，到期才可删除，预览不写入，并发或重复清理安全', async t => {
  const f = fixture(t)
  const { publish, sweep } = require(tool)
  fs.mkdirSync(f.dir, { recursive: true, mode: 0o700 })
  const tmp = path.join(f.dir, '.partial.aBCd0123')
  fs.writeFileSync(tmp, gzipSync('CREATE TABLE example(id int);'), { mode: 0o600 })
  const now = Date.now() + 1000
  const archived = await publish(f.dir, tmp, '20261212080001-a1b2c3', 'flowcube_local_test', now)
  fs.unlinkSync(tmp)
  assert.equal(fs.statSync(archived).mode & 0o777, 0o600)
  assert.ok(archived.endsWith('.sql.gz'))
  assert.equal(await sweep(f.dir, now + WEEK - 1, false), 0)
  assert.equal(await sweep(f.dir, now + WEEK, true), 1)
  assert.ok(fs.existsSync(archived))
  await Promise.all([sweep(f.dir, now + WEEK, false), sweep(f.dir, now + WEEK, false)])
  assert.equal(fs.existsSync(archived), false)
  assert.equal(await sweep(f.dir, now + WEEK + 1, false), 0)
})

test('改写过的归档、其他文件、链接和不安全目录都不自动删除', async t => {
  const f = fixture(t)
  const { publish, sweep } = require(tool)
  fs.mkdirSync(f.dir, { recursive: true, mode: 0o700 })
  const other = path.join(f.dir, 'flowcube_dev8.sql.gz')
  fs.writeFileSync(other, gzipSync('do not remove'), { mode: 0o600 })
  const now = Date.now() + 1000
  const paths = [other]
  for (const kind of ['symlink', 'changed', 'hardlink', 'directory', 'mode', 'recent']) {
    const tmp = path.join(f.dir, '.partial.aBCd1234')
    fs.copyFileSync(other, tmp)
    const dst = await publish(f.dir, tmp, '20261212080001-' + randomBytes(3).toString('hex'), 'flowcube_local_test', now)
    fs.unlinkSync(tmp)
    paths.push(dst)
    if (kind === 'symlink') { fs.unlinkSync(dst); fs.symlinkSync(other, dst) }
    if (kind === 'changed') fs.writeFileSync(dst, gzipSync('different'))
    if (kind === 'hardlink') fs.linkSync(dst, path.join(f.dir, 'another-link'))
    if (kind === 'directory') { fs.unlinkSync(dst); fs.mkdirSync(dst) }
    if (kind === 'mode') fs.chmodSync(dst, 0o644)
    if (kind === 'recent') fs.utimesSync(dst, new Date(now + 2000), new Date(now + 2000))
  }
  assert.equal(await sweep(f.dir, now + WEEK, false), 0)
  assert.ok(paths.every(file => fs.existsSync(file)))
  fs.chmodSync(f.dir, 0o755)
  assert.notEqual(f.run(['--clean']).status, 0)
  fs.renameSync(f.dir, f.dir + '-private')
  fs.symlinkSync(f.dir + '-private', f.dir)
  assert.notEqual(f.run(['--clean']).status, 0)
  assert.ok(paths.every(file => fs.existsSync(file)))
})

test('自动维护只回收本人到期快照，CI 跳过，手工预览保留现场', async t => {
  const f = fixture(t)
  const { publish } = require(tool)
  fs.mkdirSync(f.dir, { recursive: true, mode: 0o700 })
  const old = Date.now() - WEEK - 10000
  const tmp = path.join(f.dir, '.partial.aBCd0123')
  fs.writeFileSync(tmp, gzipSync('CREATE TABLE example(id int);'), { mode: 0o600 })
  fs.utimesSync(tmp, new Date(old), new Date(old))
  const file = await publish(f.dir, tmp, '20261212080001-a1b2c3', 'flowcube_local_test', old)
  fs.unlinkSync(tmp)
  assert.equal(f.run(['--maintain'], { GITHUB_ACTIONS: 'true' }).status, 0)
  assert.equal(f.log(), '')
  assert.match(f.run(['--clean', '--dry-run']).stdout, /1 份/)
  assert.ok(fs.existsSync(file))
  assert.notEqual(f.run(['--clean', '--all']).status, 0)
  assert.ok(fs.existsSync(file))
  assert.equal(f.run(['--maintain']).status, 0)
  assert.equal(fs.existsSync(file), false)
  assert.equal(f.run(['--maintain']).status, 0)
})

test('Docker 数据分区达到 80% 才盘点，异常读数和 CI 均不会引发删除', t => {
  const f = fixture(t)
  for (const usage of ['79%', '?', '101%', '8%']) {
    const r = f.run(['--maintain'], { FC_USAGE: usage })
    assert.equal(r.status, 0, r.stderr)
  }
  assert.doesNotMatch(f.log(), /docker /)
  const before = f.log()
  assert.match(before, /colima ssh --profile flowcube -- df -Pk \/var\/lib\/docker/)
  assert.equal(f.run(['--maintain'], { FC_USAGE: '90%', CI: '1' }).status, 0)
  assert.equal(f.log(), before)
  const result = f.run(['--maintain'], { FC_USAGE: '80%' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout + result.stderr, /80%[\s\S]*Local Volumes/)
  assert.equal(f.log().split('\n').filter(s => s.startsWith('docker ')).join(), 'docker --context colima-flowcube system df')
  assert.doesNotMatch(f.log(), /prune| rm |stop |start /)
})

test('往来明细建库重名时禁止误删，建库后失败只清理本批创建的库', async () => {
  const file = path.join(__dirname, 'party-ledger.smoke.test.js')
  const calls = []
  let collision = true
  const admin = {
    async query(sql, values) {
      calls.push({ sql, values })
      if (collision && /CREATE DATABASE/.test(sql)) throw new Error('ER_DB_CREATE_EXISTS')
    },
    async end() { calls.push({ sql: 'end' }) },
  }
  const cases = []
  const deps = {
    'node:test': { test: (name, fn) => cases.push({ name, fn }) },
    './helpers/testEnvironment': { configureTestEnvironment() {}, validateTestEnvironment: () => ({}) },
    '../backend/node_modules/mysql2/promise': { async createConnection(config) {
      if (config.database) throw new Error('setup failed')
      return admin
    } },
  }
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    __dirname, process: { env: {} },
    require(name) { return name.startsWith('node:') && name !== 'node:test' ? require(name) : deps[name] },
  })
  const scratch = cases.find(item => item.name.startsWith('独立临时库'))
  for (collision of [true, false]) {
    calls.length = 0
    const cleanup = []
    await assert.rejects(scratch.fn({ after: fn => cleanup.push(fn) }), collision ? /ER_DB_CREATE_EXISTS/ : /setup failed/)
    for (const fn of cleanup) await fn()
    const drops = calls.filter(call => /DROP DATABASE/.test(call.sql))
    assert.equal(drops.length, collision ? 0 : 1)
    if (!collision) assert.equal(drops[0].values[0], calls[0].values[0])
    assert.equal(calls.at(-1).sql, 'end')
  }
})
