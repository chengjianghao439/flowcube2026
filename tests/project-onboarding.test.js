'use strict'

const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const root = path.resolve(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')

test('repository onboarding links to the working guides and existing commands', () => {
  assert.ok(fs.existsSync(path.join(root, 'README.md')), 'root onboarding README.md')
  const readme = read('README.md')
  for (const file of [
    'AGENTS.md', '.nvmrc', 'package.json', 'docs/project-working-guide.md',
    'docs/local-preview-acceptance.md', 'docs/verification-commands.md', 'docs/DEPLOY.md', 'docs/RELEASE.md',
  ]) {
    assert.ok(readme.includes(`(${file})`), `README.md must link to ${file}`)
    assert.ok(fs.existsSync(path.join(root, file)), `missing ${file}`)
  }
  const { scripts } = JSON.parse(read('package.json'))
  for (const [, command] of readme.matchAll(/npm run ([\w:-]+)/g)) {
    assert.ok(Object.hasOwn(scripts, command), `unknown README command: ${command}`)
  }
})

test('preview guide links to both archived GUI reports', () => {
  const guide = read('docs/local-preview-acceptance.md')
  for (const name of ['GUI-TEST-COVERAGE.md', 'GUI-TEST-ISSUES.md']) {
    const archive = `acceptance/2026-09-17-gui/${name}`
    assert.ok(guide.includes(`(${archive})`), `preview guide must link to ${archive}`)
    assert.ok(fs.existsSync(path.join(root, 'docs', archive)), `missing ${archive}`)
  }
})

test('worktree include patterns leave backend environment files out of the copy list', t => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-worktree-include-'))
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }))
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: sandbox })
  fs.writeFileSync(path.join(sandbox, '.gitignore'), read('.worktreeinclude'))
  const result = spawnSync('git', [
    '-c', `core.excludesFile=${path.join(sandbox, 'global-excludes')}`,
    'check-ignore', '--no-index', '--', 'backend/.env', 'backend/.env.local', 'backend/.env.production',
  ], { cwd: sandbox, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 1, `worktree include matches an environment file or Git failed: ${result.stdout}${result.stderr}`)
})

// 只核对可复制的指令和独立脚本名。CI 的动态矩阵名和历史叙述不当作可运行指令。
function verificationCommandIssues(markdown) {
  const packages = new Map(['.', 'agent', 'backend', 'desktop', 'frontend', 'scripts/browser-smoke'].map(dir =>
    [dir, Object.keys(JSON.parse(read(path.join(dir, 'package.json'))).scripts ?? {})]))
  const names = new Set([...packages.values()].flat())
  const issues = new Set()
  for (const line of markdown.split('\n')) {
    for (const [, prefix, script] of line.matchAll(/\bnpm\s+(?:--prefix\s+([\w./-]+)\s+)?run\s+([\w:-]+)(?![\w:.$-])/g)) {
      const dir = prefix?.replace(/^\.\//, '').replace(/\/$/, '') || '.'
      if (!packages.get(dir)?.includes(script)) issues.add(`${dir} → ${script}`)
    }
    for (const [, name] of line.matchAll(/`((?:test|smoke|assistant):[\w:-]+)`/g)) {
      if (!names.has(name)) issues.add(name)
    }
    for (const [, command] of line.matchAll(/`(node\s+[^`]+)`/g)) {
      for (const [, file] of command.matchAll(/(?:^|\s)((?:tests|scripts|agent\/test|backend|frontend)\/[\w./-]+\.[cm]?js)(?=\s|$)/g)) {
        if (!fs.existsSync(path.join(root, file))) issues.add(file)
      }
    }
  }
  return [...issues].sort()
}

test('验收手册的 npm 脚本属于指定包，直接运行的测试文件存在', () => {
  assert.deepEqual(verificationCommandIssues(read('docs/verification-commands.md')), [])
})
test('验收手册检查能发现拼错的名称、错包、已删除的直接测试入口', () => {
  assert.deepEqual(verificationCommandIssues('npm --prefix frontend run test:unit -- src/pages/stockcheck'), [])
  assert.deepEqual(verificationCommandIssues('npm run test:unit'), ['. → test:unit'])
  assert.deepEqual(verificationCommandIssues('`smoke:not-a-suite`'), ['smoke:not-a-suite'])
  assert.deepEqual(verificationCommandIssues('`node --test tests/not-a-suite.test.js`'), ['tests/not-a-suite.test.js'])
})
