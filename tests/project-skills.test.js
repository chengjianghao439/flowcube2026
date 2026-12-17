'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const { load } = require('../frontend/node_modules/js-yaml')

const root = path.resolve(__dirname, '../.agents/skills')
const projectSkills = ['flowcube-dev-acceptance', 'impeccable', 'release-flowcube']
const read = name => fs.readFileSync(path.join(root, name, 'SKILL.md'), 'utf8')

function verifySkill(name, text) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
  assert.ok(header, name + ' 缺少 YAML 头部')
  const meta = load(header[1])
  assert.equal(meta.name, name)
  assert.ok(typeof meta.description === 'string' && meta.description.trim(), name + ' 缺少描述')
  for (const [, file] of text.matchAll(/\]\(([^#)\s]+)(?:#[^)]*)?\)/g)) {
    if (/^https?:\/\//.test(file)) continue
    const target = path.resolve(root, name, file)
    assert.ok(fs.statSync(target, { throwIfNoEntry: false })?.isFile(), name + ' 引用失效 ' + file)
    // 同名技能可能由个人配置停用某个副本。通过当前会话选取，不能用链接固定路径。
    assert.notEqual(target, path.join(root, 'frontend-design/SKILL.md'), name + ' 固定了同名设计技能副本')
  }
}

function verifyDiagnosis(text) {
  assert.ok(text.trim(), '缺少只读诊断内容')
  // 防止把正式发布、补推标签、重跑和恢复命令又放回只读排障步骤。
  assert.doesNotMatch(text, /\b(?:release:(?:prod|tag-desktop)|git\s+(?:tag\s+(?!--list\b|-l\b)[^\s`]+|push)|gh\s+(?:workflow\s+run|run\s+rerun)|release-desktop(?:-tag\.sh|\.js)|bump-version\.sh)\b/i)
}

test('仓库技能可解析，相对引用可用，同名设计技能不绑定特定副本', () => {
  for (const name of [...projectSkills, 'frontend-design']) {
    verifySkill(name, read(name))
  }
})

test('桌面更新的只读诊断与发布、恢复步骤分开', () => {
  const entry = read('release-flowcube')
  const file = 'references/desktop-diagnosis.md'
  assert.ok(entry.includes('](' + file + ')'))
  verifyDiagnosis(fs.readFileSync(path.join(root, 'release-flowcube', file), 'utf8'))
  verifyDiagnosis(entry)
  // 正式发布入口仍须可达，操作命令只出现在按需阅读的执行文档。
  const operations = 'references/release-operations.md'
  assert.ok(entry.includes('](' + operations + ')'))
  const procedure = fs.readFileSync(path.join(root, 'release-flowcube', operations), 'utf8')
  assert.match(procedure, /^npm run release:prod$/m)
  assert.doesNotMatch(procedure, /release:tag-desktop\b/)
})

test('破坏技能元数据、链接或向排障混入写命令时会失败', () => {
  const name = 'flowcube-dev-acceptance'
  const source = read(name)
  for (const bad of [
    source.replace(/^name:.+$/m, 'name: unknown'),
    source.replace(/^description:.+$/m, 'description: ""'),
    source + '\n[丢失](missing.md)',
    source + '\n[绕过选择](../frontend-design/SKILL.md)',
  ]) assert.throws(() => verifySkill(name, bad), assert.AssertionError)
  verifyDiagnosis('git tag --list v1\ngh run list')
  const entry = read('release-flowcube')
  for (const command of ['git tag v1', 'npm run release:prod', 'npm run release:tag-desktop', 'git push origin v1',
    'gh workflow run build-pda-apk.yml', 'gh run rerun 42', 'bash scripts/release-desktop-tag.sh']) {
    assert.throws(() => verifyDiagnosis('检查版本\n' + command), assert.AssertionError)
    assert.throws(() => verifyDiagnosis(entry + '\n' + command), assert.AssertionError)
  }
})

test('项目规则与工作指南均列出项目技能名称，初始清单省略描述时仍可查到', () => {
  function verifyNames(text) {
    for (const name of projectSkills) assert.ok(text.includes('`' + name + '`'), '缺少项目技能名称 ' + name)
  }
  for (const file of ['AGENTS.md', 'docs/project-working-guide.md']) {
    const text = fs.readFileSync(path.resolve(root, '../..', file), 'utf8')
    verifyNames(text)
    for (const name of projectSkills) {
      assert.throws(() => verifyNames(text.replaceAll(name, 'unknown')), assert.AssertionError)
    }
  }
})
