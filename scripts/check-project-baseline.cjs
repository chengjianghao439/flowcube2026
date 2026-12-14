'use strict'

// 只读本地 Git 元数据。远端新鲜度和开放申请需另外核实。
const { execFileSync } = require('node:child_process')
const { realpathSync } = require('node:fs')

function inspect(cwd, planned = []) {
  const git = (dir, ...args) => execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    stdio: 'pipe', encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  })
  const here = realpathSync(git(cwd, 'rev-parse', '--show-toplevel').trimEnd())
  const main = git(here, 'rev-parse', '--verify', 'refs/remotes/origin/main^{commit}').trim()
  const head = git(here, 'rev-parse', 'HEAD').trim()
  const split = data => data.split('\0').filter(Boolean)
  const diff = (dir, ...refs) => split(git(dir, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', ...refs, '--'))
  const base = dir => git(dir, 'merge-base', main, 'HEAD').trim()
  const files = dir => new Set([
    ...diff(dir, base(dir), 'HEAD'), ...diff(dir, 'HEAD'), ...diff(dir, '--cached', 'HEAD'),
    ...split(git(dir, 'ls-files', '--others', '--exclude-standard', '-z')),
  ])
  const own = files(here)
  planned.forEach(file => own.add(file))
  const updated = diff(here, base(here), main)
  const conflicts = new Set(updated.filter(file => own.has(file)))
  const trees = git(here, 'worktree', 'list', '--porcelain', '-z').split('\0\0').filter(Boolean)
  for (const record of trees) {
    const dir = record.split('\0')[0].slice('worktree '.length)
    if (realpathSync(dir) === here) continue
    for (const file of files(dir)) if (own.has(file)) conflicts.add(file)
  }
  return { main, head, behind: base(here) !== main, overlaps: conflicts.size, trees: trees.length }
}

if (require.main === module) {
  const status = inspect(process.cwd(), process.argv.slice(2))
  console.log('本地缓存的主线与任务基线，另核远端及开放申请', status)
  if (status.behind || status.overlaps) process.exitCode = 1
}
module.exports = { inspect }
