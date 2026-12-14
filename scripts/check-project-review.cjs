'use strict'

// 在只读 PR 作业中优先从合并提交的第一父提交加载本文件。仅使用 Node 内置模块。
const { execFileSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const assert = require('node:assert/strict')

const fields = ['变更原因', '原有保护', '反向验证', '独立复核', '授权范围']
const protectedPaths = [
  /(^|\/)AGENTS(?:\.override)?\.md$/,
  /^\.github\/(?:workflows\/|dependabot\.yml)/,
  /^\.agents\/skills\/release-flowcube\//,
  /^docs\/(?:business-red-lines|project-working-guide|RELEASE|DEPLOY)\.md$/,
  /^tests\/(?:fixtures\/project-rules|agents-md-|project-|dependency-policy|deployment-resources|security-|release-)/,
  /^scripts\/(?:check-project-|check-npm-audit|.*(?:release|deploy)|server-update)/,
]
const testPath = /(^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/
const testChange = /^(?:\+.*(?:\.(?:skip|only|todo)\b|\b(?:xit|xtest|xdescribe)\s*\()|-(?!-).*\b(?:assert|expect|test|describe|it)\b)/m

function reviewNeeded(files, diff, scriptsChanged) {
  return scriptsChanged || files.some(name => protectedPaths.some(pattern => pattern.test(name))) ||
    files.some(name => {
      if (!testPath.test(name)) return false
      const patch = diff(name)
      return patch === null || testChange.test(patch)
    })
}

function verifyRecord(body) {
  const lines = (body || '').split(/\r?\n/)
  const entries = fields.map(field => {
    const matching = lines.filter(line => line.startsWith(field + ' '))
    assert.equal(matching.length, 1, '请按项目工作指南填写一次 PR 复核项 ' + field)
    const value = matching[0].slice(field.length).trim()
    assert.ok(value.length >= 8 && !/^(?:待补|待填|TODO|TBD)/i.test(value), '复核内容不完整 ' + field)
    return value
  })
  assert.equal(new Set(entries).size, fields.length, '请分别说明每项复核依据')
}

function run(event) {
  const base = event.pull_request.base.sha
  assert.match(base, /^[0-9a-f]{40}$/)
  const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  })
  assert.equal(git('rev-parse', 'HEAD^1').trim(), base, '合并基线已变化')
  assert.equal(git('rev-parse', 'HEAD^2').trim(), event.pull_request.head.sha, '申请提交已变化')
  const diff = (...args) => git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', ...args)
  const names = diff('--name-only', '-z', base, 'HEAD', '--').split('\0').filter(Boolean)
  const deleted = new Set(diff('--diff-filter=D', '--name-only', '-z', base, 'HEAD', '--').split('\0'))
  assert.ok(!deleted.has('scripts/check-project-review.cjs'), '缺少主线复核入口')
  const scripts = ref => JSON.parse(git('show', ref + ':package.json')).scripts
  const scriptsChanged = names.includes('package.json') &&
    JSON.stringify(scripts(base)) !== JSON.stringify(scripts('HEAD'))
  if (reviewNeeded(names, name => deleted.has(name) ? null : diff('-U0', base, 'HEAD', '--', name), scriptsChanged)) {
    verifyRecord(event.pull_request.body)
    console.log('受保护变更已附复核记录，合入前仍须对照用户授权及实际证据')
  }
}

if (require.main === module) run(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')))
module.exports = { reviewNeeded, verifyRecord, run }
