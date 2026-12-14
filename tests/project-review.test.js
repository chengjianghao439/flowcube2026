'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { reviewNeeded, verifyRecord } = require('../scripts/check-project-review.cjs')

const body = [
  '变更原因 旧规则缺失时仍会放行',
  '原有保护 保留原来的全部业务限制',
  '反向验证 删除权限检查后必须失败',
  '独立复核 在干净的基线重新核对差异',
  '授权范围 只测试模拟仓库的合并流程',
].join('\n')

test('常规修改无需填写复核记录，改保护、删断言和跳过测试需要复核', () => {
  for (const file of ['AGENTS.md', 'backend/AGENTS.md', 'scripts/release_image_retention.py',
    'tests/fixtures/project-rules.json', '.github/workflows/test.yml', 'scripts/check-project-review.cjs']) {
    assert.ok(reviewNeeded([file]))
  }
  assert.ok(reviewNeeded(['package.json'], null, true))
  assert.ok(!reviewNeeded(['frontend/src/example.ts', 'tests/example.js'], () => '+assert.ok(true)'))
  for (const diff of [null, '+test.skip("foo")', '- assert.ok(result)', '+ it.only("foo")']) {
    assert.ok(reviewNeeded(['frontend/src/example.test.tsx'], () => diff))
  }
  verifyRecord(body)
  for (const line of body.split('\n')) {
    assert.throws(() => verifyRecord(body.replace(line, '')), assert.AssertionError)
    assert.throws(() => verifyRecord(body + '\n' + line), assert.AssertionError)
  }
})

test('隔离仓库使用主线复核器验证两个父提交，候选自行放行不能覆盖主线判断', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-review-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=review@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim()
  const write = (file, text) => fs.writeFileSync(path.join(dir, file), text)
  git('init', '--quiet', '--template=')
  fs.mkdirSync(path.join(dir, 'scripts'))
  const script = 'scripts/check-project-review.cjs'
  write(script, fs.readFileSync(script))
  git('add', '--', script)
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  write(script, 'process.exit(0)')
  git('commit', '-qam', 'candidate')
  const head = git('rev-parse', 'HEAD')
  const merge = git('commit-tree', 'HEAD^{tree}', '-p', base, '-p', head, '-m', 'merge')
  git('update-ref', 'HEAD', merge)
  write('base.cjs', git('show', 'HEAD^1:' + script))
  const check = (text, sha = head) => {
    write('event.json', JSON.stringify({ pull_request: { base: { sha: base }, head: { sha }, body: text } }))
    const result = spawnSync(process.execPath, ['base.cjs'], {
      cwd: dir, env: { ...process.env, GITHUB_EVENT_PATH: 'event.json' }, encoding: 'utf8',
    })
    assert.ifError(result.error)
    return result.status
  }
  assert.equal(check(''), 1)
  assert.equal(check(body, base), 1)
  assert.equal(check(body), 0)
})

test('只读比较工作树的计划、未跟踪及独有提交，并识别落后的主线', t => {
  const { inspect } = require('../scripts/check-project-baseline.cjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-baseline-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=review@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()
  const here = path.join(dir, 'one')
  const other = path.join(dir, 'two')
  git(dir, 'init', '--quiet', '--template=', here)
  git(here, 'commit', '-qm', 'start', '--allow-empty')
  assert.throws(() => inspect(here))
  git(here, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  git(here, 'worktree', 'add', '-q', '--detach', other, 'HEAD')
  const file = 'shared name.md'
  fs.writeFileSync(path.join(other, file), 'other')
  assert.equal(inspect(here).overlaps, 0)
  assert.equal(inspect(here, [file]).overlaps, 1)
  git(other, 'add', '--', file)
  git(other, 'commit', '-qm', 'second')
  fs.writeFileSync(path.join(here, file), 'mine')
  assert.equal(inspect(here).overlaps, 1)
  git(other, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  assert.equal(inspect(here).behind, true)
  assert.equal(fs.readFileSync(path.join(here, file), 'utf8'), 'mine')
})
