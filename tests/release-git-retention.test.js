'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFileSync } = require('node:child_process')
const { select, idleTree, archive, removeRemote, execute, afterRelease } = require('../scripts/release-git-retention.cjs')

const main = 'a'.repeat(40), source = 'b'.repeat(40), other = 'c'.repeat(40)
const name = 'codex/review', repo = 'fixture/repo'
const branch = (key, sha = main) => ({ name: key, protected: false, commit: { sha } })
const pr = {
  state: 'closed', merged_at: '2026-10-01', merge_commit_sha: main,
  head: { ref: name, sha: source, repo: { full_name: repo } }, base: { ref: 'main' },
}
const plan = opts => select({
  repo, history: new Set([main]), prs: [pr], branches: [branch(name, source)],
  local: new Map(), trees: [], eligibleTree: () => false, ...opts,
})

test('只接受已发布的精确 PR 头或主线祖先，排除错仓、分叉、新提交、未合并和未发布的合并', () => {
  assert.equal(plan().length, 1)
  assert.equal(plan({ branches: [branch(name)] })[0].archive, false)
  for (const patch of [
    { merged_at: null }, { merge_commit_sha: other }, { base: { ref: 'beta' } },
    { head: { ...pr.head, repo: null } }, { head: { ...pr.head, sha: other } },
    { head: { ...pr.head, repo: { full_name: 'someone/else' } } },
  ]) assert.deepEqual(plan({ prs: [{ ...pr, ...patch }] }), [])
  assert.deepEqual(plan({ branches: [branch(name, other)] }), [])
  assert.deepEqual(plan({ local: new Map([[name, other]]) }), [])
})

test('主线、依赖更新、保护分支、开放申请两端和活跃工作树全部跳过', () => {
  assert.deepEqual(plan({ branches: [
    ...['main', 'release/1', 'archive/old', 'dependabot/x', 'develop'].map(n => branch(n)),
    { ...branch(name), protected: true },
  ] }), [])
  for (const open of [{ ...pr, state: 'open' },
    { state: 'open', base: { ref: name }, head: { ref: 'codex/other' } }]) {
    assert.deepEqual(plan({ prs: [pr, open] }), [])
  }
  for (const tree of [{ branch: name, sha: source }, { sha: source }]) {
    assert.deepEqual(plan({ trees: [tree] }), [])
  }
  assert.deepEqual(plan({ local: new Map([[name, source]]), branches: [],
    trees: [{ branch: name, sha: other }], eligibleTree: () => true }), [])
})

test('独立执行、错误版本或没有本轮验收时拒绝清理', () => {
  for (const env of [{}, { GITHUB_SHA: main }, { GITHUB_SHA: main, FLOWCUBE_VERIFIED_SHA: other },
    { GITHUB_SHA: main, FLOWCUBE_VERIFIED_SHA: main, RELEASE_TAG: 'v0.0.0', GITHUB_REPOSITORY: 'fixture/repo' }]) {
    assert.throws(() => afterRelease(env))
  }
})

function fixture(t) {
  const old = process.cwd(), dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-retention-test-')))
  t.after(() => { process.chdir(old); fs.rmSync(dir, { recursive: true, force: true }) })
  process.chdir(dir)
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Local Test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'commit.gpgsign', 'false')
  fs.writeFileSync('.gitignore', 'output/\nfrontend/node_modules/\n')
  git('add', '.gitignore')
  git('commit', '-m', 'base')
  const sha = git('rev-parse', 'HEAD')
  git('init', '--bare', 'origin.git')
  git('remote', 'add', 'origin', path.join(dir, 'origin.git'))
  git('push', 'origin', 'main', 'main:refs/heads/codex/one', 'main:refs/heads/codex/two')
  return { dir, git, sha }
}

test('真实隔离仓库中保留锁定、占用、越界、未提交、未跟踪和被忽略的私人材料', t => {
  const { dir, git, sha } = fixture(t)
  const root = path.join(dir, 'trees')
  const wt = path.join(root, 'sample', 'flowcube')
  git('worktree', 'add', '--detach', wt, sha)
  const tree = { sha, dir: wt }
  assert.equal(idleTree(tree, root, []), true)
  assert.equal(idleTree(tree, dir, []), false)
  assert.equal(idleTree({ ...tree, blocked: true }, root, []), false)
  assert.equal(idleTree(tree, root, [wt + '/src/open']), false)
  fs.mkdirSync(path.join(wt, 'frontend/node_modules'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'frontend/node_modules/tmp'), 'cache')
  assert.equal(idleTree(tree, root, []), true)
  for (const f of ['note', 'output/important']) {
    const file = path.join(wt, f)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'local')
    assert.equal(idleTree(tree, root, []), false)
    fs.unlinkSync(file)
  }
  fs.appendFileSync(path.join(wt, '.gitignore'), 'local/\n')
  assert.equal(idleTree(tree, root, []), false)
  git('-C', wt, 'add', '.gitignore')
  assert.equal(idleTree(tree, root, []), false)
})

test('压缩合并的分支先存增量包并从仅有基线的库恢复，损坏身份不得进入删除', t => {
  const { dir, git, sha } = fixture(t)
  git('switch', '-c', name)
  git('commit', '--allow-empty', '-m', 'unique')
  const head = git('rev-parse', 'HEAD')
  git('switch', 'main')
  const entry = { name, head, archive: true, local: true }
  assert.throws(() => archive({ refs: [{ ...entry, head: other }] }, sha, dir))
  assert.equal(fs.existsSync('manifest.json'), false)
  archive({ refs: [entry] }, sha, dir)
  const saved = JSON.parse(fs.readFileSync('manifest.json'))
  assert.match(saved.bundleSHA256, /^[a-f0-9]{64}$/)
  git('-C', 'origin.git', 'fetch', path.join(dir, 'history.bundle'), 'refs/heads/' + name + ':refs/recovery/test')
  assert.equal(git('-C', 'origin.git', 'rev-parse', 'refs/recovery/test'), head)
})

test('远端并发推进时整批拒删，精确匹配时只清理选中的临时分支', t => {
  const { git, sha } = fixture(t)
  const one = { name: 'codex/one', head: sha, remote: true }
  const two = { name: 'codex/two', head: sha, remote: true }
  git('commit', '--allow-empty', '-m', 'concurrent')
  git('push', 'origin', 'main:refs/heads/codex/two')
  assert.throws(() => removeRemote([one, two]))
  assert.match(git('ls-remote', '--heads', 'origin'), /codex\/one/)
  removeRemote([one])
  const remaining = git('ls-remote', '--heads', 'origin')
  assert.doesNotMatch(remaining, /codex\/one/)
  assert.match(remaining, /codex\/two/)
  assert.match(remaining, /heads\/main/)
})

test('执行前重新检查工作树，变脏即停，空闲后只移除指定目录及对应的本地和远端引用', t => {
  const { dir, git, sha } = fixture(t)
  const root = path.join(dir, 'trees')
  const wt = path.join(root, 'one', 'flowcube')
  git('worktree', 'add', '-b', 'codex/one', wt, sha)
  const entry = { name: 'codex/one', head: sha, local: true, remote: true, dir: wt }
  const clean = () => execute({ refs: [entry], orphaned: [] }, () => {}, root, () => [])
  const file = path.join(wt, 'note')
  fs.writeFileSync(file, 'changed')
  assert.throws(clean)
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed')
  assert.match(git('ls-remote', '--heads', 'origin'), /codex\/one/)
  fs.unlinkSync(file)
  git('worktree', 'lock', wt)
  assert.throws(clean)
  git('worktree', 'unlock', wt)
  clean()
  assert.equal(fs.existsSync(wt), false)
  assert.equal(git('branch', '--list', 'codex/one'), '')
  assert.equal(git('rev-parse', 'main'), sha)
  assert.doesNotMatch(git('ls-remote', '--heads', 'origin'), /codex\/one/)
  assert.match(git('ls-remote', '--heads', 'origin'), /codex\/two/)
})
