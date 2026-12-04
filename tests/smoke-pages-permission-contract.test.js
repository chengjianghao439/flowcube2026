'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('../frontend/node_modules/typescript')

const root = path.resolve(__dirname, '..')
const frontendSrc = path.join(root, 'frontend/src')

function loadTsModule(relPath, cache = new Map()) {
  const fullPath = path.resolve(frontendSrc, relPath)
  if (cache.has(fullPath)) return cache.get(fullPath)
  const source = fs.readFileSync(fullPath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  })
  const mod = { exports: {} }
  cache.set(fullPath, mod.exports)
  const localRequire = (specifier) => {
    if (specifier.startsWith('@/')) {
      const target = specifier.slice(2)
      for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
        if (fs.existsSync(path.join(frontendSrc, target + ext))) {
          return loadTsModule(target + ext, cache)
        }
      }
    }
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const base = path.dirname(fullPath)
      const resolved = path.resolve(base, specifier)
      for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
        if (fs.existsSync(resolved + ext)) {
          return loadTsModule(path.relative(frontendSrc, resolved + ext), cache)
        }
      }
    }
    throw new Error(`Unexpected module import in routeDefinitions loader: ${specifier}`)
  }
  vm.runInNewContext(outputText, {
    exports: mod.exports,
    module: mod,
    require: localRequire,
    console,
  }, { filename: fullPath })
  cache.set(fullPath, mod.exports)
  return mod.exports
}

function loadRouteCatalog() {
  const cache = new Map()
  const defs = loadTsModule('router/routeDefinitions.ts', cache)
  const { hasPermission } = loadTsModule('lib/permissions.ts', cache)
  const pdaSource = fs.readFileSync(path.join(frontendSrc, 'router/pdaRoutes.tsx'), 'utf8')
    .split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n')
  const pdaPaths = new Set(
    [...pdaSource.matchAll(/<Route\s+path="([^"]+)"/g)].map(m => `/pda/${m[1].replace(/^\/+/, '')}`),
  )
  return {
    routeRegistry: defs.routeRegistry,
    routePatterns: defs.routePatterns,
    hasPermission,
    pdaPaths,
  }
}

function resolveErpRoute(rawPath, { routeRegistry, routePatterns }) {
  const pathname = String(rawPath).split(/[?#]/)[0]
  const exact = routeRegistry.find(entry => entry.path === pathname || (Array.isArray(entry.aliases) && entry.aliases.includes(pathname)))
  if (exact) return exact
  return routePatterns.find(entry => entry.pattern.test(pathname)) || null
}

function stripFullLineComments(source) {
  return source.split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n')
}

function extractLimitedPermissions(code) {
  const m = /const\s+LIMITED_SMOKE_PERMISSIONS\s*=\s*\[([^\]]*)\]/.exec(code)
  assert.ok(m, 'scripts/smoke-pages.node.js 必须声明 LIMITED_SMOKE_PERMISSIONS 契约常量')
  const perms = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map(match => match[1])
  assert.ok(perms.length > 0, 'LIMITED_SMOKE_PERMISSIONS 不能为空')
  return perms
}

function verifySmokePagesContract(smokeSource, catalog) {
  const code = stripFullLineComments(smokeSource)
  const limitedPerms = extractLimitedPermissions(code)

  // 1. 校验所有主流程 ERP 路径均真实注册
  const erpOpenPaths = [...code.matchAll(/openAndCheck\(\s*['"]([^'"]+)['"]/g)].map(m => m[1])
  assert.ok(erpOpenPaths.length > 0, '未解析到 openAndCheck ERP 路径')
  for (const rawPath of erpOpenPaths) {
    const resolved = resolveErpRoute(rawPath, catalog)
    assert.ok(resolved, `smoke-pages.node.js 中的 ERP 路径未在 routeDefinitions 注册：${rawPath}`)
  }

  // 2. 校验所有 PDA 路径均真实注册
  const pdaOpenPaths = [...code.matchAll(/openPdaAndCheck\(\s*['"]([^'"]+)['"]/g)].map(m => m[1])
  assert.ok(pdaOpenPaths.length > 0, '未解析到 openPdaAndCheck PDA 路径')
  for (const rawPath of pdaOpenPaths) {
    const pathname = rawPath.split(/[?#]/)[0]
    assert.ok(catalog.pdaPaths.has(pathname), `smoke-pages.node.js 中的 PDA 路径未在 pdaRoutes.tsx 注册：${rawPath}`)
  }

  // 3. 校验受限账号登录后至少有一个安全落地页被授权（防止登录即 403）
  const landingMatches = [...code.matchAll(/location\.hash\s*===\s*'#(\/[^']+)'/g)].map(m => m[1])
  const landingPermitted = landingMatches.some((landingPath) => {
    const resolved = resolveErpRoute(landingPath, catalog)
    if (!resolved) return false
    return !resolved.permission || catalog.hasPermission(limitedPerms, resolved.permission)
  })
  assert.ok(landingPermitted, `受限账号权限 ${limitedPerms.join(', ')} 未覆盖任何登录落地页（${landingMatches.join(', ')}）`)

  // 4. 校验受限账号区段的 403 路径与允许对照路径与当前路由权限声明严格一致
  const splitMarker = 'loginAs(SMOKE_LIMITED_USERNAME, SMOKE_LIMITED_PASSWORD)'
  const limitedIndex = code.indexOf(splitMarker)
  assert.ok(limitedIndex >= 0, '未找到受限账号登录验收段')
  const limitedBlock = code.slice(limitedIndex + splitMarker.length)

  const forbiddenPaths = [...limitedBlock.matchAll(/assertForbidden\(\s*['"]([^'"]+)['"]/g)].map(m => m[1])
  const allowedPaths = [
    ...[...limitedBlock.matchAll(/setHashAndConfirm\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]),
    ...[...limitedBlock.matchAll(/openAndCheck\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]),
  ]

  assert.ok(forbiddenPaths.length > 0, '受限账号验收段必须至少包含一个 assertForbidden 路径')
  assert.ok(allowedPaths.length > 0, '受限账号验收段必须至少包含一个授权对照路径')

  for (const rawPath of forbiddenPaths) {
    const resolved = resolveErpRoute(rawPath, catalog)
    assert.ok(resolved, `受限账号 assertForbidden 路径未注册：${rawPath}`)
    assert.ok(resolved.permission, `受限账号 assertForbidden 路径缺少权限要求，无法触发 403：${rawPath}`)
    assert.equal(
      catalog.hasPermission(limitedPerms, resolved.permission),
      false,
      `受限账号已拥有 ${rawPath} 所需权限（${JSON.stringify(resolved.permission)}），不能将其作为 403 断言路径`,
    )
  }

  for (const rawPath of allowedPaths) {
    const resolved = resolveErpRoute(rawPath, catalog)
    assert.ok(resolved, `受限账号授权对照路径未注册：${rawPath}`)
    if (resolved.permission) {
      assert.equal(
        catalog.hasPermission(limitedPerms, resolved.permission),
        true,
        `受限账号权限 [${limitedPerms.join(', ')}] 不满足授权对照路径 ${rawPath} 的权限要求 ${JSON.stringify(resolved.permission)}（将在生产门禁 403 导致停写）`,
      )
    }
  }
}

test('smoke-pages.node.js 的路由与受限账号权限对照与前端路由声明一致', () => {
  const catalog = loadRouteCatalog()
  const smokeSource = fs.readFileSync(path.join(root, 'scripts/smoke-pages.node.js'), 'utf8')
  verifySmokePagesContract(smokeSource, catalog)
})

test('反向验证：门禁路径权限漂移或路由缺失时契约守卫必须失败', () => {
  const catalog = loadRouteCatalog()
  const smokeSource = fs.readFileSync(path.join(root, 'scripts/smoke-pages.node.js'), 'utf8')

  // 1. 模拟 2026-12-04 v0.15.4 事故：把需要 inbound.order.create 的 /inbound-tasks/new 当成受限账号允许页
  const driftedAllowed = smokeSource.replace("setHashAndConfirm('/inbound-tasks')", "setHashAndConfirm('/inbound-tasks/new')")
  assert.throws(() => verifySmokePagesContract(driftedAllowed, catalog), /不满足授权对照路径 \/inbound-tasks\/new/)

  // 2. 模拟前端路由收紧：/inbound-tasks 被改成要求 inbound.order.create
  const tightenedCatalog = {
    ...catalog,
    routeRegistry: catalog.routeRegistry.map(entry =>
      entry.path === '/inbound-tasks' ? { ...entry, permission: 'inbound.order.create' } : entry,
    ),
  }
  assert.throws(() => verifySmokePagesContract(smokeSource, tightenedCatalog), /不满足授权对照路径 \/inbound-tasks/)

  // 3. 模拟把受限账号有权访问的 /inbound-tasks 错写进 assertForbidden
  const driftedForbidden = smokeSource.replace("assertForbidden('/picking-waves')", "assertForbidden('/inbound-tasks')")
  assert.throws(() => verifySmokePagesContract(driftedForbidden, catalog), /不能将其作为 403 断言路径/)

  // 4. 模拟引用不存在的 ERP 路径
  const missingRoute = smokeSource.replace("openAndCheck('/warehouses'", "openAndCheck('/warehouses-does-not-exist'")
  assert.throws(() => verifySmokePagesContract(missingRoute, catalog), /未在 routeDefinitions 注册/)
})
