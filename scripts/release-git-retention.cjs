'use strict'

// 由 release-prod.sh 在三端验收和可选中转都成功后调用。只处理能证明已随版本合入的临时分支。
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const { protectedReleases } = require('./release-image-retention.cjs')

const shaPattern = /^[a-f0-9]{40}$/
const temporary = /^(codex|cursor|fix)\/[A-Za-z0-9][A-Za-z0-9_./-]*$/
const rebuildable = /^(?:(?:backend|frontend|desktop|scripts\/browser-smoke)\/node_modules|frontend\/dist|scripts\/__pycache__)\/$/
function requireSafe(ok) {
  if (!ok) throw Error('清理条件未满足')
}

function run(program, args, cwd = process.cwd()) {
  return execFileSync(program, args, {
    cwd, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, timeout: 120000,
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trimEnd()
}
const git = (...args) => run('git', args)
const lines = value => value ? value.split('\n') : []
const api = (repo, endpoint) => JSON.parse(run('gh', [
  'api', '--paginate', '--slurp', 'repos/' + repo + '/' + endpoint,
])).flat()

function worktrees() {
  return git('worktree', 'list', '--porcelain', '-z').split('\0\0').filter(Boolean).map(block => {
    const fields = Object.fromEntries(block.split('\0').filter(Boolean).map(field => {
      const i = field.indexOf(' ')
      return i === -1 ? [field, true] : [field.slice(0, i), field.slice(i + 1)]
    }))
    return { dir: fields.worktree, sha: fields.HEAD, branch: fields.branch?.replace(/^refs\/heads\//, ''),
      blocked: ['locked', 'prunable', 'bare'].some(k => Object.hasOwn(fields, k)) }
  })
}

function idleTree(wt, root, openFiles) {
  const dir = wt.dir
  if (wt.blocked || !dir || !shaPattern.test(wt.sha) || !fs.existsSync(dir) ||
      dir === process.cwd() || dir !== fs.realpathSync(dir) || path.dirname(path.dirname(dir)) !== root ||
      path.basename(dir) !== 'flowcube' || !fs.lstatSync(path.join(dir, '.git')).isFile()) return false
  if (openFiles.some(file => file === dir || file.startsWith(dir + '/'))) return false
  const status = git('-C', dir, 'status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=normal')
  if (status.split('\0').some(x => x && !(x.startsWith('!! ') && rebuildable.test(x.slice(3))))) return false
  if (lines(git('-C', dir, 'ls-files', '-v')).some(x => /^[a-zS]/.test(x))) return false
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock']) {
    if (fs.existsSync(git('-C', dir, 'rev-parse', '--path-format=absolute', '--git-path', name))) return false
  }
  return git('-C', dir, 'rev-parse', 'HEAD') === wt.sha
}

function openPaths() {
  const results = lines(run('lsof', ['-nP', '-Fpn'])).filter(line => line.startsWith('n/'))
  requireSafe(results.length)
  return results.map(line => line.slice(1))
}

// 合并提交必须已在本次发布历史内。压缩合并时只接受已合并 PR 的准确源头。
function select({ repo, prs, branches, local, trees, history, eligibleTree }) {
  const remote = new Map(branches.map(b => [b.name, b]))
  const blocked = new Set(branches.filter(b => b.protected !== false).map(b => b.name))
  const evidence = new Set()
  for (const p of prs) {
    if (p.state === 'open') {
      blocked.add(p.head.ref)
      blocked.add(p.base.ref)
    } else if (p.merged_at && p.base.ref === 'main' && p.head.repo?.full_name === repo &&
               history.has(p.merge_commit_sha)) {
      evidence.add(p.head.ref + '@' + p.head.sha)
    }
  }
  const result = []
  for (const name of [...new Set([...remote.keys(), ...local.keys()])].sort()) {
    if (!temporary.test(name) || blocked.has(name)) continue
    const head = remote.get(name)?.commit.sha || local.get(name)
    if (!shaPattern.test(head) || (local.has(name) && local.get(name) !== head)) continue
    if (!history.has(head) && !evidence.has(name + '@' + head)) continue
    const linked = trees.filter(w => w.branch === name || (!w.branch && w.sha === head))
    if (linked.some(w => w.sha !== head || !eligibleTree(w))) continue
    result.push({ name, head, local: local.has(name), remote: remote.has(name),
      dir: linked.find(w => w.branch === name)?.dir || null, archive: !history.has(head) })
  }
  return result
}

function inventory(repo, sha, tag) {
  const urls = ['--push', null].map(flag => git('remote', 'get-url', ...(flag ? [flag] : []), '--all', 'origin'))
  requireSafe(urls.every(url => ['https://github.com/', 'git@github.com:'].some(prefix =>
    url === prefix + repo || url === prefix + repo + '.git')))
  requireSafe(git('branch', '--show-current') === 'main' && git('rev-parse', 'HEAD') === sha &&
    git('rev-parse', tag + '^{commit}') === sha && !git('status', '--porcelain'))
  const branches = api(repo, 'branches?per_page=100')
  const prs = api(repo, 'pulls?state=all&per_page=100')
  const remote = git('ls-remote', 'origin', 'refs/heads/main', 'refs/tags/v*')
  protectedReleases(api(repo, 'releases?per_page=100'), tag, sha, remote)
  requireSafe(branches.find(b => b.name === 'main')?.commit.sha === sha)
  const local = new Map(lines(git('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'))
    .map(line => line.split(' ')))
  const trees = worktrees()
  const history = new Set(lines(git('rev-list', sha)))
  const root = path.join(os.homedir(), '.codex', 'worktrees')
  let paths
  const eligibleTree = w => idleTree(w, root, paths ||= openPaths())
  const refs = select({ repo, prs, branches, local, trees, history, eligibleTree })
  const held = new Set(prs.filter(p => p.state === 'open').flatMap(p => [p.head.sha, p.base.sha]))
  const orphaned = trees.filter(w => !w.branch && history.has(w.sha) && !held.has(w.sha) && eligibleTree(w))
  return { refs, orphaned }
}

// 主线可重建的分支保存原名和 SHA。压缩合并的独有提交另存增量 bundle，核实能恢复后才删除。
function archive(plan, sha, dir) {
  const needed = plan.refs.filter(item => item.archive)
  const record = { sha, ...plan }
  if (needed.length) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-git-backup-'))
    try {
      const source = path.join(tmp, 'source.git')
      const restored = path.join(tmp, 'restored.git')
      const file = path.join(dir, 'history.bundle')
      for (const destination of [source, restored]) git('clone', '--bare', '--shared', '--no-tags', '.', destination)
      for (const item of needed) {
        const ref = 'refs/heads/' + item.name
        if (!item.local) {
          git('-C', source, 'fetch', '--no-tags', git('remote', 'get-url', 'origin'), ref + ':' + ref)
        }
        requireSafe(git('-C', source, 'rev-parse', ref) === item.head)
      }
      git('-C', source, 'bundle', 'create', file, ...needed.map(x => 'refs/heads/' + x.name), '^' + sha)
      git('-C', restored, 'bundle', 'verify', file)
      git('-C', restored, 'fetch', '--no-tags', file, 'refs/heads/*:refs/check/*')
      for (const item of needed) requireSafe(git('-C', restored, 'rev-parse', 'refs/check/' + item.name) === item.head)
      record.bundleSHA256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 })
}

function removeRemote(refs) {
  const names = refs.filter(x => x.remote)
  if (!names.length) return
  git('push', '--atomic', ...names.map(x => '--force-with-lease=refs/heads/' + x.name + ':' + x.head),
    'origin', ...names.map(x => ':refs/heads/' + x.name))
  const remaining = new Set(lines(git('ls-remote', '--heads', 'origin')).map(x => x.split('\t')[1]))
  requireSafe(names.every(x => !remaining.has('refs/heads/' + x.name)))
}

function execute(plan, record, root = path.join(os.homedir(), '.codex', 'worktrees'), files = openPaths) {
  const dirs = [...plan.orphaned, ...plan.refs.filter(x => x.dir).map(x => ({ dir: x.dir, sha: x.head, branch: x.name }))]
  for (const item of dirs) {
    const current = worktrees().find(w => w.dir === item.dir)
    requireSafe(current && current.branch === item.branch && current.sha === item.sha && idleTree(current, root, files()))
    git('worktree', 'remove', '--', current.dir)
    requireSafe(!fs.existsSync(current.dir) && !worktrees().some(w => w.dir === current.dir))
    record({ removedWorktree: current.dir })
  }
  removeRemote(plan.refs)
  record({ removedRemote: plan.refs.filter(x => x.remote).map(x => x.name) })
  for (const entry of plan.refs.filter(x => x.local)) {
    requireSafe(!worktrees().some(w => w.branch === entry.name))
    git('update-ref', '-d', 'refs/heads/' + entry.name, entry.head)
    record({ removedLocal: entry.name })
  }
}

function afterRelease(env) {
  const { GITHUB_SHA: sha, GITHUB_REPOSITORY: repo, RELEASE_TAG: tag } = env
  requireSafe(shaPattern.test(sha) && env.FLOWCUBE_VERIFIED_SHA === sha && !env.GIT_DIR && !env.GIT_WORK_TREE &&
    repo === 'chengjianghao439/flowcube2026' && tag === 'v' + require('../desktop/package.json').version)
  const parent = path.join(os.homedir(), '.config', 'flowcube', 'cleanup-backups')
  fs.mkdirSync(parent, { mode: 0o700, recursive: true })
  const dir = fs.mkdtempSync(path.join(parent, tag + '-git-'))
  const record = data => fs.appendFileSync(path.join(dir, 'result.jsonl'), JSON.stringify(data) + '\n', { mode: 0o600 })
  console.log('==> 工作树与分支收尾记录 ' + dir)
  try {
    const plan = inventory(repo, sha, tag)
    archive(plan, sha, dir)
    if (plan.refs.length || plan.orphaned.length) {
      requireSafe(JSON.stringify(inventory(repo, sha, tag)) === JSON.stringify(plan))
      execute(plan, record)
    }
    record({ complete: true })
    console.log('==> 已清理临时分支 %d 个，工作树 %d 个', plan.refs.length, plan.orphaned.length + plan.refs.filter(x => x.dir).length)
  } catch {
    record({ complete: false })
    throw Error('工作树或分支收尾中止')
  }
}

module.exports = { select, idleTree, worktrees, archive, removeRemote, execute, afterRelease }
if (require.main === module) {
  try { afterRelease(process.env) } catch { process.exitCode = 1 }
}
