#!/usr/bin/env node
'use strict'

/**
 * 前端会话依赖和登出路径契约测试（纯静态，无需 DB）。
 *
 * 背景（2026-09-18 多维度审计 P2）：PDA 工作台的「重新登录」直接调了 store 的 `logout()`，
 * 绕过了 `lib/authSession.performSessionLogout()`，于是**不清 React Query 缓存、不作废服务端
 * refresh token、也不清 PDA 待确认请求记录**。PDA 是共用设备，换班/换人后会看到上一账号的
 * 列表数据与「结果待确认」误报。
 *
 * 这类问题会随着新页面/新入口反复出现（ERP 侧 2026-08-21 修过一次、PDA 侧又漏），
 * 所以做成机械契约：**除统一封装与 store 定义本身外，任何前端源码都不得直接调用登出**。
 *
 * 运行：node tests/frontend-session-contract.test.js
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { ts, parse, visit } = require('./helpers/contractSource')

const ROOT = path.resolve(__dirname, '..')
const SRC = path.join(ROOT, 'frontend/src')

/** 允许直接调用登出的文件（统一封装 + store 定义） */
const ALLOWED = new Set([
  'frontend/src/lib/authSession.ts',
  'frontend/src/store/authStore.ts',
])

/** 直接登出调用：`.logout()` 或从 store 解构 `s => s.logout` */
const DIRECT_LOGOUT = /(?:\.logout\(\)|\bs\s*=>\s*s\.logout\b)/

/** 认作「统一封装」的证据：修复后页面必须引用它 */
const SESSION_HELPER = 'performSessionLogout'

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p)
  }
  return out
}

// 传输层不得直接或经过其他模块回引会话业务。仅跟踪运行时引用，包含函数内的动态导入。
function checkClientDependencies(entry, forbidden = new Set(), extra = '') {
  const seen = new Set()
  const options = { baseUrl: SRC, paths: { '@/*': ['*'] }, moduleResolution: ts.ModuleResolutionKind.Bundler }
  function scan(file, chain) {
    const rel = path.relative(SRC, file).split(path.sep).join('/')
    assert.ok(!chain.length || (entry !== rel && !forbidden.has(rel)), '会话反向依赖 ' + [...chain, rel].join(' → '))
    if (seen.has(file)) return
    seen.add(file)
    const tree = parse(fs.readFileSync(file, 'utf8') + (rel === entry ? extra : ''), file)
    assert.equal(tree.parseDiagnostics.length, 0, rel + ' 解析失败')
    visit(tree, node => {
      let specifier
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const clause = node.importClause || node
        const names = clause.namedBindings || node.exportClause
        if (clause.isTypeOnly || (!clause.name && names?.elements?.length && names.elements.every(e => e.isTypeOnly))) return
        specifier = node.moduleSpecifier
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        specifier = node.arguments[0]
      }
      if (!specifier || !ts.isStringLiteralLike(specifier) || !/^(?:@|\.{1,2})\//.test(specifier.text)) return
      const target = ts.resolveModuleName(specifier.text, file, options, ts.sys).resolvedModule?.resolvedFileName
      if (target?.startsWith(SRC + path.sep) && !target.endsWith('.d.ts')) scan(target, [...chain, rel])
    })
  }
  scan(path.join(SRC, entry), [])
}

function checkSessionWiring() {
  const client = 'api/client.ts'
  const forbidden = new Set(['api/pda-session.ts', 'api/client-capabilities.ts', 'api/auth.ts', 'api/users.ts',
    'lib/authSession.ts', 'lib/userAvatarCache.ts'])
  checkClientDependencies(client, forbidden)
  checkClientDependencies('api/clientBase.ts', new Set([...forbidden, client]))
  // 即使绕过 client.ts，业务模块之间也不允许直接或间接回引自身。
  for (const module of forbidden) checkClientDependencies(module)
  for (const example of ["import './pda-session'", "export * from '@/lib/authSession'", "void import('./client-capabilities')"]) {
    assert.throws(() => checkClientDependencies(client, forbidden, '\n' + example), /会话反向依赖/)
  }
  assert.throws(() => checkClientDependencies('api/auth.ts', undefined, "\nimport '@/api/./auth'"), /会话反向依赖/)
  const hasStartupImport = source => parse(source, 'main.tsx').statements.some(node =>
    ts.isImportDeclaration(node) && !node.importClause && node.moduleSpecifier.text === '@/api/installClientSession')
  assert.ok(hasStartupImport(fs.readFileSync(path.join(SRC, 'main.tsx'), 'utf8')), '入口必须同步接入退出、设备换票和心跳')
  assert.equal(hasStartupImport("void import('@/api/installClientSession')"), false)
  const hasStartupBinding = source => parse(source, 'installClientSession.ts').statements.some(node =>
    ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'bindClientSession')
  assert.ok(hasStartupBinding(fs.readFileSync(path.join(SRC, 'api/installClientSession.ts'), 'utf8')),
    '会话装配模块须在启动时调用 bindClientSession')
  assert.equal(hasStartupBinding('function later() { bindClientSession({}) }'), false)
  console.log('✓ 请求层与服务器地址模块无反向依赖，启动时接入会话动作')
}

function main() {
  checkSessionWiring()
  const files = walk(SRC).filter(f => !/\.test\.(ts|tsx)$/.test(f))
  assert.ok(files.length > 100, `前端源码文件数异常（${files.length}），目录结构可能变了`)

  const violations = []
  let allowedHits = 0
  for (const f of files) {
    const rel = path.relative(ROOT, f)
    const source = fs.readFileSync(f, 'utf8')
    if (!DIRECT_LOGOUT.test(source)) continue
    if (ALLOWED.has(rel)) { allowedHits++; continue }
    const line = source.slice(0, source.search(DIRECT_LOGOUT)).split('\n').length
    violations.push(`${rel}:${line}`)
  }

  console.log(`扫描前端源码 ${files.length} 个文件；统一封装与 store 定义中的合法调用 ${allowedHits} 处`)

  if (violations.length) {
    console.error('\n以下文件绕过了统一登出封装，直接调用 store 的登出：')
    for (const v of violations) console.error('  ✗ ' + v)
    console.error(`\n请改用 lib/authSession 的 ${SESSION_HELPER}()——它才会清 React Query 缓存、`)
    console.error('作废服务端 refresh token 并清 PDA 待确认请求记录。')
  } else {
    console.log(`✓ 没有页面/组件直接调用登出（统一走 ${SESSION_HELPER}）`)
  }

  console.log('\n' + '─'.repeat(60))
  console.log(`  前端登出路径契约: ${violations.length === 0 ? 'PASS' : violations.length + ' 处违规'}`)
  console.log('─'.repeat(60))
  process.exit(violations.length ? 1 : 0)
}

main()
