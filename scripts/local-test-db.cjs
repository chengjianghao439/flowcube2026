'use strict'

// 临时 MySQL 由 repair-smoke-ephemeral.sh 一批一实例管理。这里只管理本机合成数据的失败快照。
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const WEEK = 7 * 24 * 60 * 60 * 1000
const snapshots = path.join(os.homedir(), '.config', 'flowcube', 'test-db-failures')
const archiveName = /^failed-(\d{13})-\d{14}-[a-f0-9]{6}-flowcube(?:_[a-z0-9]+)*_test-([a-f0-9]{64})\.sql\.gz$/

// 这组用例同时硬校验专库和 3307，不能改走临时实例的随机端口。
const fixedPortSuites = new Set([
  'plastic-box-batch-a', 'plastic-box-pick', 'pick-code-downstream', 'pack-quota', 'pick-cancel-return',
  'pick-label-reprint-lifecycle', 'pack-remove-void-replay', 'pack-finish-receipt-tx', 'pack-done-replay',
])

function databaseFor(suites) {
  const { scripts } = require('../package.json')
  const targets = new Set(suites.map(name => {
    if (name === 'test:integration') return 'flowcube_integration_test'
    const suite = /^smoke:([a-z0-9-]+)$/.exec(name)?.[1]
    if (!suite || !scripts[name] || /-repair$|^change-records-regressions$/.test(suite)
      || (suite.endsWith('-runtime') && suite !== 'round2-runtime')
      || !/^(?:KIT_TEST_SLICE=[a-z-]+ )?node (?:--[\w=-]+ )*tests\/[\w.-]+\.test\.js\b/.test(scripts[name])) {
      throw new Error('仅支持普通数据库测试。修复和专属套件请使用原有独占入口。')
    }
    if (fixedPortSuites.has(suite)) throw new Error('该套件要求 3307 专用测试库，请使用原有塑料盒回归入口。本批未建库。')
    if (suite === 'audit-20260926') return 'flowcube_payable_test'
    if (suite === 'qa-role-upgrade') return 'flowcube_qa_roles_test'
    return 'flowcube_local_test'
  }))
  if (targets.size !== 1) throw new Error('请提供同一类数据库的测试，例如 npm run dev:test-db -- smoke:mainline')
  return [...targets][0]
}

function verifyDirectory(dir) {
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('快照目录须为本人独占的真实目录，已跳过清理')
  }
}

function privateFile(stat) {
  return stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600
}

async function checksum(file) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

// 只在 mysqldump 与 gzip 均成功后发布。硬链接不覆盖同名文件，调用方退出时移除临时名。
async function publish(dir, tmp, batch, database, now) {
  verifyDirectory(dir)
  if (path.dirname(tmp) !== dir || !/^\.partial\.[a-zA-Z0-9]{8}$/.test(path.basename(tmp))
    || !privateFile(fs.lstatSync(tmp)) || !/^\d{14}-[a-f0-9]{6}$/.test(batch)
    || !/^flowcube(?:_[a-z0-9]+)*_test$/.test(database)) throw new Error('拒绝无归属的快照')
  const file = path.join(dir, ['failed', now, batch, database, await checksum(tmp)].join('-') + '.sql.gz')
  fs.linkSync(tmp, file)
  return file
}

async function sweep(dir, now, dryRun) {
  if (!fs.existsSync(dir)) return 0
  verifyDirectory(dir)
  let count = 0
  for (const name of fs.readdirSync(dir)) {
    const match = archiveName.exec(name)
    if (!match || Number(match[1]) > now - WEEK) continue
    const file = path.join(dir, name)
    try {
      const stat = fs.lstatSync(file)
      if (!privateFile(stat) || stat.mtimeMs > now - WEEK || await checksum(file) !== match[2]) continue
      const current = fs.lstatSync(file)
      if (!privateFile(current) || current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeMs !== stat.ctimeMs) continue
      if (!dryRun) fs.unlinkSync(file)
      console.log('[test-db] %s %s', dryRun ? '到期待清理' : '已清理', name)
      count++
    } catch (error) {
      if (error.code !== 'ENOENT') throw error // 另一批测试可能已先清理。
    }
  }
  return count
}

function checkDisk() {
  const opts = { timeout: 8000, encoding: 'utf8' }
  const df = spawnSync('colima', ['ssh', '--profile', 'flowcube', '--', 'df', '-Pk', '/var/lib/docker'], opts)
  const used = df.status === 0 && df.stdout.trim().split('\n').at(-1).match(/\s(\d{1,3})%\s+\//)?.[1]
  if (!used || Number(used) > 100) return console.warn('[test-db] 未能核实本机 Docker 数据分区占用')
  if (Number(used) < 80) return
  console.warn('[test-db] Docker 数据分区已用 %s%%，请检查占用。保留期限不变。', used)
  const report = spawnSync('docker', ['--context', 'colima-flowcube', 'system', 'df'], opts)
  console.warn(report.status === 0 ? report.stdout.trim() : '[test-db] 无法读取 Docker 占用明细')
}

async function main([command, ...args]) {
  if (command === '--select') return console.log(databaseFor(args))
  if (process.env.CI || process.env.GITHUB_ACTIONS) return
  if (command === '--directory' && !args.length) {
    fs.mkdirSync(snapshots, { recursive: true, mode: 0o700 })
    verifyDirectory(snapshots)
    return console.log(snapshots)
  }
  if (command === '--publish' && args.length === 3) {
    const file = await publish(snapshots, args[0], args[1], args[2], Date.now())
    return console.log('[test-db] 失败快照保留 7 天，已保存至 %s', file)
  }
  if (command === '--maintain' && !args.length) {
    await sweep(snapshots, Date.now(), false)
    return checkDisk()
  }
  if (command === '--clean' && (!args.length || (args.length === 1 && args[0] === '--dry-run'))) {
    const count = await sweep(snapshots, Date.now(), args.length === 1)
    return console.log('[test-db] 符合清理条件的到期快照共 %d 份', count)
  }
  throw new Error('检查过期快照请运行 npm run dev:test-db:clean -- --dry-run')
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error('[test-db]', error.message)
  process.exitCode = 1
})

module.exports = { databaseFor, publish, sweep }
