#!/usr/bin/env node
'use strict'

/**
 * 检查 Git 工作区的项目级规则。Codex 默认沿项目根到工作目录读取规则，
 * 同目录优先使用 AGENTS.override.md。仓库使用 AGENTS.md 叠加规则，
 * 保留一个 32 KiB 的项目规则链预算，个人 Codex 配置由个人管理。
 *
 * 反向验证见 agents-md-guard-regression.test.js。
 */

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const { createHash } = require('node:crypto')
const protectedRules = require('./fixtures/project-rules.json')
const DETAILS = 'docs/business-red-lines.md'
const ROOT = path.resolve(__dirname, '..')
const PROJECT_BUDGET_BYTES = 32 * 1024
const ARCHIVE = 'docs/agents-md-archive-2026-09-18.md'
const WORK_GUIDE = 'docs/project-working-guide.md'
const VERIFY_GUIDE = 'docs/verification-commands.md'
const REQUIRED_SECTIONS = [
  '## 0. 元规则',
  '## 0.1 红线',
  '## 0.2 有守卫的规则',
  '## 1. 协作与操作边界',
  '## 2. 项目、目录与本地环境',
  '## 3. 验证速查',
  '## 4. 主题文档索引',
  '## 5. 历史、审计与发布结果索引',
]
const REQUIRED_RED_LINES = [
  'inventory_containers.remaining_qty',
  'syncStockFromContainers',
  'lockStockDimension',
  'X-Request-Key',
  '北京时间',
  'RESERVE_WAREHOUSE_CHANGE_NOT_ALLOWED',
  'EXPORT_MAX_ROWS',
  'active_unique_guard',
  'ControlMaster',
]

// 只遍历 Git 项目文件所在目录及其父级。直接检查这些目录的规则文件，
// 因此被忽略的本机 override 仍会被发现，第三方依赖和构建产物不会被扫入。
function projectFiles() {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  return files.split('\0').filter(Boolean)
}

function projectDirectories(files) {
  const directories = new Set(['.'])
  for (const file of files) {
    const parts = file.split('/').slice(0, -1)
    let parent = '.'
    for (const part of parts) {
      parent = path.posix.join(parent, part)
      directories.add(parent)
    }
  }
  return directories
}

function checkAgentsCodeAndScriptRefs(text, files, scripts, problems) {
  const present = files.filter(file => fs.existsSync(path.join(ROOT, file)))
  const fileSet = new Set(present)
  const codeRefs = new Set()
  for (const match of text.matchAll(/`([A-Za-z0-9_./-]+\.(?:js|cjs|mjs|ts|tsx|sh|sql|yml))`/g)) {
    const ref = match[1]
    if (ref.startsWith('/')) continue
    codeRefs.add(ref)
    const exists = fs.existsSync(path.join(ROOT, ref))
      || fileSet.has('backend/src/' + ref)
      || (!ref.includes('/') && present.some(f => f.endsWith('/' + ref)))
    if (!exists) {
      problems.push(`AGENTS.md 引用的源码/测试路径不存在：${ref}`)
    }
  }
  for (const match of text.matchAll(/`((?:smoke|test):[A-Za-z0-9:_-]+)`/g)) {
    const script = match[1]
    if (!scripts.has(script)) {
      problems.push(`AGENTS.md 引用了不存在的 npm 脚本：${script}`)
    }
  }
  return codeRefs
}

function checkInstructionChains(directories, problems) {
  const cumulative = new Map()
  for (const dir of directories) {
    for (const name of ['AGENTS.override.md', 'CLAUDE.md']) {
      const candidate = path.posix.join(dir, name)
      if (fs.existsSync(path.join(ROOT, candidate))) {
        problems.push(`项目目录存在 ${candidate}，请合并到适用的 AGENTS.md 或归档`)
      }
    }
    const candidate = path.posix.join(dir, 'AGENTS.md')
    const stat = fs.statSync(path.join(ROOT, candidate), { throwIfNoEntry: false })
    const ownBytes = stat?.isFile() ? stat.size : 0
    const inheritedBytes = dir === '.' ? 0 : cumulative.get(path.posix.dirname(dir))
    const total = inheritedBytes + ownBytes
    cumulative.set(dir, total)
    if (ownBytes && total > PROJECT_BUDGET_BYTES) {
      problems.push(`${candidate} 所在项目规则链已达 ${total} 字节，超过 32 KiB（${PROJECT_BUDGET_BYTES} 字节）`)
    }
  }
}

function checkProtected(source, text, problems) {
  const rules = Object.entries(protectedRules[source])
  if (!rules.length || /<!--|^\s*(?:```|~~~)|<(?:details|pre|script|style)\b/im.test(text)) {
    problems.push(source + ' 受保护条款不得隐藏或为空')
  }
  const hashes = new Map()
  for (const line of text.split(/\r?\n/)) {
    const hash = createHash('sha256').update(line).digest('hex')
    hashes.set(hash, (hashes.get(hash) || 0) + 1)
  }
  for (const [name, hash] of rules) {
    if (hashes.get(hash) !== 1) problems.push(source + ' 条款删除、重复或变动，须独立复核 ' + name)
  }
}

function checkGuideLinks(source, problems) {
  const guide = path.join(ROOT, source)
  if (!fs.existsSync(guide)) return
  const text = fs.readFileSync(guide, 'utf8')
  for (const [, target, anchor] of text.matchAll(/\]\(([^#)\s]+)(?:#([^)\s]+))?\)/g)) {
    if (/^https?:\/\//i.test(target)) continue
    const resolved = path.resolve(path.dirname(guide), target)
    const relative = path.relative(ROOT, resolved)
    if (path.isAbsolute(target) || relative === '..' || relative.startsWith('..' + path.sep) ||
        !fs.existsSync(resolved)) {
      problems.push(`${source} 的链接在仓库内不可用：${target}`)
    } else if (anchor && !fs.readFileSync(resolved, 'utf8').split(/\r?\n/)
      .some(line => /^#{1,6} /.test(line) && line.replace(/^#+ /, '').trim() === anchor)) {
      problems.push(`${source} 的章节不存在：${target}#${anchor}`)
    }
  }
}

function readGuardIndex(problems) {
  const file = path.join(ROOT, VERIFY_GUIDE)
  if (!fs.existsSync(file)) return ''
  const index = fs.readFileSync(file, 'utf8')
    .split(/^## /m)
    .find(section => section.split(/\r?\n/, 1)[0].trim() === '仓库守卫索引')
  if (!index) problems.push(`${VERIFY_GUIDE} 缺少「仓库守卫索引」`)
  return index || ''
}

function main() {
  const problems = []
  const text = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8')
  for (const required of [...REQUIRED_SECTIONS, ...REQUIRED_RED_LINES]) {
    if (!text.includes(required)) problems.push(`AGENTS.md 缺少必备内容：${required}`)
  }

  if (Buffer.byteLength(text) > 16 * 1024) problems.push('根规则超过 16 KiB')
  const details = fs.readFileSync(path.join(ROOT, DETAILS), 'utf8')
  checkProtected('AGENTS.md', text, problems)
  checkProtected(DETAILS, details, problems)
  const combined = text + '\n' + details
  const files = projectFiles()
  const directories = projectDirectories(files)
  checkInstructionChains(directories, problems)

  const refs = new Set()
  const guide = fs.readFileSync(path.join(ROOT, WORK_GUIDE), 'utf8')
  for (const match of (combined + '\n' + guide).matchAll(/(?:^|[\s`(])(docs\/[A-Za-z0-9._/-]+\.md)/g)) refs.add(match[1])
  for (const doc of [WORK_GUIDE, VERIFY_GUIDE]) {
    if (!refs.has(doc)) problems.push(`AGENTS.md 缺少工作入口：${doc}`)
  }
  for (const doc of new Set([ARCHIVE, ...refs])) {
    if (!fs.existsSync(path.join(ROOT, doc))) problems.push(`AGENTS.md 引用的文档不存在：${doc}`)
  }
  for (const source of [WORK_GUIDE, DETAILS, 'AGENTS.md']) checkGuideLinks(source, problems)

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const scripts = new Set(Object.keys(pkg.scripts || {}))
  const codeRefs = checkAgentsCodeAndScriptRefs(combined, files, scripts, problems)
  const runRefs = new Set()
  for (const [source, content] of [['AGENTS.md', text], [DETAILS, details], [VERIFY_GUIDE, readGuardIndex(problems)]]) {
    for (const [, script] of content.matchAll(/npm run ([A-Za-z0-9:_-]+)/g)) {
      runRefs.add(script)
      if (!scripts.has(script)) problems.push(`${source} 引用了不存在的 npm 脚本：npm run ${script}`)
    }
  }

  for (const problem of problems) console.log(`  [FAIL] ${problem}`)
  console.log(
    `agents-md-injection-guard: 项目目录 ${directories.size} 个、docs 引用 ${refs.size} 个、` +
      `源码/测试引用 ${codeRefs.size} 个、npm 脚本引用 ${runRefs.size} 个、根规则 ${Buffer.byteLength(text, 'utf8')} 字节、失败 ${problems.length}`,
  )
  if (problems.length) {
    process.exitCode = 1
  } else {
    console.log('  [OK] AGENTS.md 注入守卫通过')
  }
}

if (require.main === module) main()
module.exports = { checkProtected }
