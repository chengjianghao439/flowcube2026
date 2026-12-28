'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { generateKeyPairSync } = require('node:crypto')
const { test } = require('node:test')
const { load } = require('../frontend/node_modules/js-yaml')
const { mysqlAuth } = require('../backend/src/config/mysqlAuth')

function checkUpdates(config) {
  const updates = config.updates.filter(item => item['package-ecosystem'] === 'npm')
  assert.deepEqual(updates.map(item => item.directory).sort(), ['/backend', '/desktop', '/frontend'])
  for (const item of updates) {
    assert.equal(item.schedule.interval, 'monthly')
    assert.equal(item['target-branch'], 'main')
    assert.ok(item['open-pull-requests-limit'] > 0)
  }
}

function checkWorkflows(files) {
  const security = files['security-scan.yml']
  assert.ok(security.on.schedule.length && security.on.pull_request.branches.includes('main'))
  assert.ok(security.on.push.branches.includes('main') && security.jobs['npm-audit'])
  const audit = security.jobs['npm-audit']
  assert.deepEqual(audit.strategy.matrix, { target: ['backend', 'frontend', 'desktop', 'scripts/browser-smoke'] })
  const install = audit.steps.find(step => step.run === 'npm ci --prefix ${{ matrix.target }} --ignore-scripts --no-audit')
  const enforce = audit.steps.find(step => step.name === 'Audit dependencies and enforce result integrity')
  for (const item of [audit, install, enforce]) {
    assert.ok(item && item.if === undefined && !item['continue-on-error'])
  }
  assert.ok(audit.steps.indexOf(install) < audit.steps.indexOf(enforce))
  assert.equal(enforce.shell, 'bash')
  assert.deepEqual(enforce.run.trim().split('\n').map(line => line.trim()), [
    'set -uo pipefail', 'set +e',
    'npm --prefix ${{ matrix.target }} audit --json --fetch-timeout=30000 --fetch-retries=1 > audit-report.json',
    'AUDIT_EXIT=$?', 'set -e', 'node scripts/check-npm-audit.js audit-report.json "$AUDIT_EXIT"',
  ])
  assert.ok(security.jobs['pr-gate'].needs.includes('npm-audit'))
  for (const [name, workflow] of Object.entries(files)) {
    // 检查工作流步骤，不把 YAML 中的说明和注释当成命令。
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps || []) {
        const cmd = (step.run || '').split('\n').filter(line => !/^\s*#/.test(line)).join('\n')
        assert.doesNotMatch(step.uses || '', /enable-pull-request-automerge|dependabot-auto-merge/i, name)
        assert.doesNotMatch(cmd, /\bgh\s+pr\s+merge\b|enablePullRequestAutoMerge|\.pulls\.merge\s*\(/, name)
      }
    }
  }
}

test('三个包按月检查，保留定时和合并安全检查，工作流不自动合入申请', () => {
  const read = file => load(fs.readFileSync('.github/' + file, 'utf8'))
  const updates = read('dependabot.yml')
  checkUpdates(updates)
  updates.updates[0].schedule.interval = 'weekly'
  assert.throws(() => checkUpdates(updates), assert.AssertionError)
  const files = Object.fromEntries(fs.readdirSync('.github/workflows').filter(f => /\.ya?ml$/.test(f))
    .map(f => [f, read('workflows/' + f)]))
  checkWorkflows(files)
  for (const change of [
    job => job.strategy.matrix.target.shift(),
    job => { job.strategy.matrix.exclude = [{ target: 'desktop' }] },
    job => { job.if = false },
    job => { job.steps.at(-1)['continue-on-error'] = true },
    job => { job.steps.at(-1).run = job.steps.at(-1).run.replace('AUDIT_EXIT=$?', 'AUDIT_EXIT=0') },
    job => { job.steps.at(-1).run = job.steps.at(-1).run.replace(/node scripts\/check-npm-audit.+/, '') },
  ]) {
    const broken = structuredClone(files)
    change(broken['security-scan.yml'].jobs['npm-audit'])
    assert.throws(() => checkWorkflows(broken), assert.AssertionError)
  }
  files['bad.yml'] = { jobs: { bad: { steps: [{ run: 'gh pr merge --auto' }] } } }
  assert.throws(() => checkWorkflows(files), assert.AssertionError)
})

test('公钥缺失不放宽驱动安全默认值，仅接受合规的 RSA 公钥，兼容 MySQL 8 文件末尾的 NUL', () => {
  const config = pem => mysqlAuth({ DB_SERVER_PUBLIC_KEY_BASE64: Buffer.from(pem).toString('base64') })
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = publicKey.export({ type: 'spki', format: 'pem' })
  assert.deepEqual(mysqlAuth({}), {})
  for (const suffix of ['', '\0']) assert.deepEqual(config(pem + suffix), { serverPublicKey: pem })
  for (const invalid of [pem + 'bad', 'malformed', privateKey.export({ type: 'pkcs8', format: 'pem' }),
    generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' })]) {
    assert.throws(() => config(invalid), /认证公钥格式无效/)
  }
})

function checkPackageTree(dir, manifest, packages) {
  if (dir === 'backend') {
    for (const name of ['fast-csv', 'jszip', 'saxes']) {
      const declared = manifest.dependencies?.[name]
      assert.ok(declared, name + ' 必须声明为后端运行依赖')
      assert.equal(packages[''].dependencies[name], declared)
      assert.ok(packages['node_modules/' + name]?.version)
    }
  }
  const retired = { backend: ['glob', 'inflight', 'lodash.isequal'], frontend: ['whatwg-encoding'], desktop: ['glob', 'inflight', 'rimraf'] }
  for (const [path, entry] of Object.entries(packages)) {
    const name = path.split('node_modules/').pop()
    if (retired[dir].includes(name)) assert.ok(!entry.deprecated, dir + ' 又引入弃用包 ' + path)
  }
}

test('导入解析器不依赖间接安装，三端锁文件不再引入已清理的弃用链', () => {
  for (const dir of ['backend', 'frontend', 'desktop']) {
    const manifest = require('../' + dir + '/package.json')
    const { packages } = require('../' + dir + '/package-lock.json')
    checkPackageTree(dir, manifest, packages)
    const name = dir === 'frontend' ? 'whatwg-encoding' : 'inflight'
    const nested = 'node_modules/tool/node_modules/' + name
    assert.throws(() => checkPackageTree(dir, manifest, { ...packages, [nested]: { deprecated: '已弃用' } }), /又引入弃用包/)
    if (dir === 'backend') {
      for (const name of ['fast-csv', 'jszip', 'saxes']) {
        const dependencies = { ...manifest.dependencies }
        delete dependencies[name]
        assert.throws(() => checkPackageTree(dir, { dependencies }, packages), /必须声明/)
      }
    }
  }
})

test('导入依赖支持中文 CSV、四位价格及压缩工作簿往返，两个归档调用者仍可展开文件', async () => {
  const backendRequire = require('node:module').createRequire(require.resolve('../backend/package.json'))
  const Excel = backendRequire('exceljs')
  const csv = backendRequire('fast-csv')
  const rows = [['名称', '报价'], ['配件,蓝色', '1.2345']]
  const source = await csv.writeToBuffer(rows, { writeBOM: true })
  const book = new Excel.Workbook()
  const sheet = await book.csv.read(require('node:stream').Readable.from([source]), { map: value => value })
  assert.deepEqual(sheet.getSheetValues().slice(1).map(row => row.slice(1)), rows)
  const buffer = await book.xlsx.writeBuffer()
  const reloaded = new Excel.Workbook()
  await reloaded.xlsx.load(buffer)
  assert.deepEqual(reloaded.worksheets[0].getSheetValues().slice(1).map(row => row.slice(1)), rows)
  assert.equal((await reloaded.csv.writeBuffer()).toString(), '名称,报价\n"配件,蓝色",1.2345')
  for (const name of ['archiver', 'zip-stream']) {
    const local = require('node:module').createRequire(backendRequire.resolve(name))
    assert.deepEqual(local('archiver-utils/file').expand({ cwd: __dirname }, ['dependency-pol*.test.js']), ['dependency-policy.test.js'])
  }
})
