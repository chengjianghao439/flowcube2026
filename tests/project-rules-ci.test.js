'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const { load } = require('../frontend/node_modules/js-yaml')

// 由 CI 直接启动，避免 npm 入口被改短后连检查它的测试也不再执行。
const workflow = file => load(fs.readFileSync('.github/workflows/' + file + '.yml', 'utf8'))
const current = {
  scripts: require('../package.json').scripts,
  tests: workflow('test'), security: workflow('security-scan'), monthly: workflow('project-rules'),
}
const direct = 'node --test tests/project-rules-ci.test.js tests/project-review.test.js tests/project-skills.test.js'
const commands = {
  'rules:baseline': 'node scripts/check-project-baseline.cjs',
  'test:agents-md-guard': 'node --test tests/agents-md-injection-guard.test.js tests/agents-md-guard-regression.test.js tests/project-onboarding.test.js',
  'test:release-images': 'node --test tests/release-image-retention.test.js && python3 -B tests/release_image_retention_test.py',
  'test:release-git': 'node --test tests/release-git-retention.test.js',
  'test:dependency-policy': 'node --test tests/dependency-policy.test.js',
  'rules:check': 'npm run test:agents-md-guard && ' + direct + ' && npm run test:dependency-policy',
}

function required(item, condition) {
  assert.ok(item, '缺少必跑项')
  assert.equal(item.if, condition)
  assert.equal(item['continue-on-error'] ?? false, false)
}

function command(job, run) {
  required(job)
  const steps = job.steps.filter(step => step.run === run)
  assert.equal(steps.length, 1, run)
  required(steps[0])
  assert.equal(steps[0].shell, undefined)
}

function verify({ scripts, tests, security, monthly }) {
  for (const [script, value] of Object.entries(commands)) assert.equal(scripts[script], value, script)
  for (const [workflow, jobs] of [[tests, ['static', 'regression']], [security, ['sensitive-files', 'npm-audit']]]) {
    for (const event of ['pull_request', 'push']) assert.deepEqual(workflow.on[event], { branches: ['main'] })
    for (const name of jobs) assert.ok(workflow.jobs['pr-gate'].needs.includes(name))
  }
  command(tests.jobs.static, direct)
  command(tests.jobs.regression, 'npm run test:agents-md-guard')
  for (const name of ['test:release-images', 'test:release-git', 'test:dependency-policy']) {
    command(tests.jobs.static, 'npm run ' + name)
  }

  const files = security.jobs['sensitive-files']
  required(files)
  const [checkout, review] = files.steps
  required(checkout)
  assert.match(checkout.uses, /^actions\/checkout@[a-f0-9]{40}$/)
  assert.deepEqual(checkout.with, { 'persist-credentials': false, 'fetch-depth': 2 })
  required(review, "github.event_name == 'pull_request'")
  assert.equal(review.shell, 'bash')
  assert.deepEqual(review.run.trim().split('\n').map(line => line.trim()), [
    'set -euo pipefail', 'checker=scripts/check-project-review.cjs',
    'base_entry=$(git ls-tree HEAD^1 -- "$checker")', 'if [[ -n "$base_entry" ]]; then',
    'git show "HEAD^1:$checker" > "$RUNNER_TEMP/review.cjs"',
    'node "$RUNNER_TEMP/review.cjs"', 'else', 'node "$checker"', 'fi',
  ])
  assert.ok(fs.statSync('scripts/check-project-review.cjs').isFile())
  assert.deepEqual(monthly.on, { schedule: [{ cron: '15 0 1 * *' }] })
  assert.deepEqual(monthly.permissions, { contents: 'read' })
  assert.deepEqual(Object.keys(monthly.jobs), ['review'])
  const month = monthly.jobs.review
  assert.equal(month.permissions, undefined)
  assert.equal(month.steps[0].with['persist-credentials'], false)
  command(month, 'npm run rules:check')
}

test('项目规则、清理、依赖和基线复核实际进入必过检查，月检只读', () => verify(current))

test('删入口、跳过、静默吞错、漏接、绕开主线复核或取消月检会失败', () => {
  // 先证明未破坏的配置能通过，避免反例因无关的既有错误而误报成功。
  verify(current)
  for (const change of [
    c => { c.tests.jobs.static.steps.find(s => s.run === direct).run = direct.replace(' tests/project-skills.test.js', '') },
    c => { c.scripts['test:agents-md-guard'] = 'node --test tests/project-onboarding.test.js' },
    c => { c.scripts['test:dependency-policy'] = 'echo ok' },
    c => { c.tests.jobs.regression.steps = c.tests.jobs.regression.steps.filter(s => s.run !== 'npm run test:agents-md-guard') },
    c => { c.tests.jobs.static.if = false },
    c => { c.tests.jobs.static.steps.find(s => s.run === direct).run += ' || true' },
    c => { c.tests.jobs.static.steps.find(s => s.run === 'npm run test:release-git')['continue-on-error'] = true },
    c => { c.tests.jobs['pr-gate'].needs = [] },
    c => { c.security.jobs['sensitive-files'].steps[1].run = 'node scripts/check-project-review.cjs' },
    c => { c.monthly.on.schedule = [] },
    c => { c.monthly.permissions.contents = 'write' },
    c => { c.monthly.jobs.review.steps.at(-1).if = false },
  ]) {
    const broken = structuredClone(current)
    change(broken)
    assert.throws(() => verify(broken), assert.AssertionError)
  }
})
