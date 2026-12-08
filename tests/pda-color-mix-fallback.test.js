'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')

const frontend = path.join(__dirname, '../frontend')
const requireFrontend = createRequire(path.join(frontend, 'package.json'))
const postcss = requireFrontend('postcss')

const SAMPLE_CLASSES = [
  'bg-info/10',
  'bg-warning/10',
  'bg-destructive/10',
  'bg-primary/10',
  'bg-primary/[0.04]',
  'bg-primary/[0.06]',
  'bg-black/60',
  'bg-white/20',
  'bg-amber-500/10',
  'bg-background',
  'bg-background/50',
  'bg-warning',
  'bg-warning/5',
  'border-primary/20',
  'ring-primary/40',
  'shadow-primary/20',
].join(' ')

async function compileWithConfig(useFallbackPlugin = true) {
  const prevCwd = process.cwd()
  process.chdir(frontend)
  try {
    const config = (await import(pathToFileURL(path.join(frontend, 'postcss.config.js')))).default
    const entries = Object.entries(config.plugins).filter(([name]) =>
      useFallbackPlugin || !name.includes('postcss-color-mix-fallback'),
    )
    const plugins = entries.map(([name, options]) => requireFrontend(name)(options))
    const source = readFileSync(path.join(frontend, 'src/index.css'), 'utf8')
      + `\n@source inline("${SAMPLE_CLASSES}");`
    return await postcss(plugins).process(source, { from: path.join(frontend, 'src/index.css') })
  } finally {
    process.chdir(prevCwd)
  }
}

/**
 * Simulate an Android PDA WebView (< Chromium 111) that ignores `@supports (color: color-mix(...))`
 * and drops any declaration using `color-mix(...)`, returning the effective last valid declaration
 * per selector+property.
 */
function simulatePreColorMixWebView(root) {
  const effective = new Map()
  const record = (selector, prop, value) => {
    if (value.includes('color-mix(')) return // ignored by Chromium < 111
    effective.set(`${selector}@@${prop}`, value)
  }

  root.walkRules((rule) => {
    // Skip any rule nested inside `@supports (...color-mix...)`
    let cur = rule.parent
    while (cur) {
      if (cur.type === 'atrule' && cur.name === 'supports' && cur.params.includes('color-mix')) return
      cur = cur.parent
    }
    const selectors = rule.selectors
    rule.each((child) => {
      if (child.type !== 'decl') return
      for (const sel of selectors) record(sel, child.prop, child.value)
    })
  })
  return effective
}

function assertAllColorMixFallbacksHaveAlpha(root) {
  const effective = simulatePreColorMixWebView(root)
  const opaqueFallbacks = []

  root.walkAtRules('supports', (atRule) => {
    if (!atRule.params.includes('color-mix')) return
    const checkDecl = (selector, decl) => {
      if (!/color-mix\(in oklab,\s*(?:hsl\(var\(--[^)]+\)\)|var\(--color-(?:black|white)\)|color-mix\()/.test(decl.value)) {
        return
      }
      const fallback = effective.get(`${selector}@@${decl.prop}`)
      if (!fallback || (!fallback.includes('/') && !fallback.includes('rgba('))) {
        opaqueFallbacks.push({ selector, prop: decl.prop, fallback: fallback || '<missing>', target: decl.value })
      }
    }

    if (atRule.parent && atRule.parent.type === 'rule') {
      atRule.each((child) => {
        if (child.type === 'decl') {
          for (const sel of atRule.parent.selectors) checkDecl(sel, child)
        }
      })
    } else {
      atRule.each((inner) => {
        if (inner.type !== 'rule') return
        inner.each((child) => {
          if (child.type === 'decl') {
            for (const sel of inner.selectors) checkDecl(sel, child)
          }
        })
      })
    }
  })

  assert.deepEqual(opaqueFallbacks, [], 'Found color-mix opacity rules whose pre-Chromium-111 fallback is opaque or missing')
  return effective
}

test('PDA/旧版 Android WebView（< Chromium 111）下所有透明度类均具备非 color-mix 半透明回退', async () => {
  const compiled = await compileWithConfig(true)
  const effective = assertAllColorMixFallbacksHaveAlpha(compiled.root)

  assert.equal(effective.get('.bg-info\\/10@@background-color'), 'hsl(var(--info) / 0.1)')
  assert.equal(effective.get('.bg-warning\\/10@@background-color'), 'hsl(var(--warning) / 0.1)')
  assert.equal(effective.get('.bg-destructive\\/10@@background-color'), 'hsl(var(--destructive) / 0.1)')
  assert.equal(effective.get('.bg-primary\\/10@@background-color'), 'hsl(var(--primary) / 0.1)')
  assert.equal(effective.get('.bg-primary\\/\\[0\\.04\\]@@background-color'), 'hsl(var(--primary) / 0.04)')
  assert.equal(effective.get('.bg-primary\\/\\[0\\.06\\]@@background-color'), 'hsl(var(--primary) / 0.06)')
  assert.equal(effective.get('.bg-black\\/60@@background-color'), 'rgba(0, 0, 0, 0.6)')
  assert.equal(effective.get('.bg-white\\/20@@background-color'), 'rgba(255, 255, 255, 0.2)')
  assert.equal(effective.get('.bg-amber-500\\/10@@background-color'), 'rgba(245, 158, 11, 0.1)')
  assert.equal(effective.get('.border-primary\\/20@@border-color'), 'hsl(var(--primary) / 0.2)')
  assert.equal(effective.get('.ring-primary\\/40@@--tw-ring-color'), 'hsl(var(--primary) / 0.4)')
  assert.equal(effective.get('.shadow-primary\\/20@@--tw-shadow-color'), 'hsl(var(--primary) / 0.2)')

  // 合并选择器拆出的降级不得破坏原不透明基类
  assert.equal(effective.get('.bg-background@@background-color'), 'hsl(var(--background))')
  assert.equal(effective.get('.bg-background\\/50@@background-color'), 'hsl(var(--background) / 0.5)')
  assert.equal(effective.get('.bg-warning@@background-color'), 'hsl(var(--warning))')
  assert.equal(effective.get('.bg-warning\\/5@@background-color'), 'hsl(var(--warning) / 0.05)')

  // 手写双色 color-mix(in srgb, ...) 在不支持 color-mix 的 WebView 下具备静态回退底色
  assert.equal(effective.get('.data-table-header@@background-color'), 'hsl(var(--muted))')
})

test('反向验证：移除 postcss-color-mix-fallback 插件时守卫必须报错', async () => {
  const withoutFallback = await compileWithConfig(false)
  assert.throws(
    () => assertAllColorMixFallbacksHaveAlpha(withoutFallback.root),
    /Found color-mix opacity rules whose pre-Chromium-111 fallback is opaque or missing/,
  )
})

test('PDA 源码禁止使用无 100vh 回退的孤立 dvh 工具类（兼容旧版 Android WebView < 108）', () => {
  const { readdirSync } = require('node:fs')
  const walk = (dir, out = []) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full, out)
      else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes('.test.')) out.push(full)
    }
    return out
  }
  const files = [
    ...walk(path.join(frontend, 'src/pages/pda')),
    ...walk(path.join(frontend, 'src/components/pda')),
    path.join(frontend, 'src/layouts/PdaLayout.tsx'),
  ]
  const bareDvh = /\b(?:min-h-dvh|h-dvh|min-h-\[100dvh\]|h-\[100dvh\]|max-h-\[calc\(100dvh)/
  const violations = []
  for (const file of files) {
    const stripped = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, match => '\n'.repeat((match.match(/\n/g) || []).length))
    stripped.split('\n').forEach((raw, idx) => {
      const line = raw.trim()
      if (line.startsWith('//')) return
      if (bareDvh.test(line)) violations.push(`${path.relative(path.join(__dirname, '..'), file)}:${idx + 1}`)
    })
  }
  assert.deepEqual(violations, [], 'PDA files must use .pda-min-h-viewport/.pda-h-viewport/.pda-dialog-max-h with 100vh fallback')
})
