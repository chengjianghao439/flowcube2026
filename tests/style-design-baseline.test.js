const { test } = require('node:test')
const assert = require('node:assert/strict')
const golden = require('./fixtures/frontend-style-v3.json')
const { baseF12Baseline, legacyDesignBaseline, designBaseline: desktopBaseline } = require('../scripts/browser-smoke/style-design-baseline.cjs')

test('单行与多行限字字段共用接近上限的警告文字颜色', () => {
  const { readFileSync } = require('node:fs')
  const { join } = require('node:path')
  for (const name of ['LimitedInput', 'LimitedTextarea']) {
    const source = readFileSync(join(__dirname, '../frontend/src/components/shared', name + '.tsx'), 'utf8')
      .split('\n').filter(line => !/^\s*(?:\/\/|\/\*|\*)/.test(line)).join('\n')
    assert.match(source, /near\s*\?\s*['"]text-warning-ink['"]\s*:\s*['"]text-muted-foreground['"]/, name)
  }
})

test('reviewed F12 change touches exactly nine dark text colors, leaving v3 golden immutable', () => {
  const original = JSON.stringify(golden), updated = baseF12Baseline(golden), changes = []
  for (const [state, controls] of Object.entries(golden)) for (const [id, props] of Object.entries(controls)) {
    for (const [prop, value] of Object.entries(props)) if (updated[state][id][prop] !== value) changes.push({ state, id, prop, value: updated[state][id][prop] })
  }
  assert.equal(changes.length, 9)
  assert.ok(changes.every(change => change.state.includes('dark') && change.prop === 'color' && change.value === 'rgb(1, 2, 4)'))
  assert.equal(JSON.stringify(golden), original)
  assert.equal(updated['1280-light'].primary.color, golden['1280-light'].primary.color)
  assert.equal(updated['1280-dark'].primary.backgroundColor, golden['1280-dark'].primary.backgroundColor)
})
test('missing or previously changed golden slots cannot be silently approved', () => {
  for (const value of ['rgb(200, 0, 0)', undefined]) {
    const changed = JSON.parse(JSON.stringify(golden)); changed['1280-dark'].primary.color = value
    assert.throws(() => baseF12Baseline(changed), /Reviewed v3 color slot changed/)
    assert.throws(() => legacyDesignBaseline(changed), /Reviewed v3 color slot changed/)
  }
})
test('approved v0.14.0 + v0.15.4 desktop and PDA projections keep v3 golden immutable and fail loud on drift', () => {
  const original = JSON.stringify(golden)
  const pdaUpdated = legacyDesignBaseline(golden)
  const desktopUpdated = desktopBaseline(golden)
  assert.equal(JSON.stringify(golden), original)
  assert.equal(pdaUpdated['1280-dark'].primary.borderRadius, '6px', 'PDA dark primary must not inherit desktop 10px radius')
  assert.equal(desktopUpdated['1280-dark'].primary.borderRadius, '10px', 'Desktop dark primary uses reviewed 10px radius')
  assert.equal(desktopUpdated['1280-light-hover-primary'].primary.backgroundColor, 'rgb(34, 83, 158)', 'Desktop light primary hover restores IBM blue-80')
  const changed = structuredClone(golden)
  changed['1280-light'].primary.backgroundColor = 'rgb(200, 0, 0)'
  assert.throws(() => desktopBaseline(changed), /Reviewed desktop slot changed/)
  const changedDark = structuredClone(golden)
  changedDark['1280-dark'].card.backgroundColor = 'rgb(200, 0, 0)'
  assert.throws(() => legacyDesignBaseline(changedDark), /Reviewed v0\.15\.4 PDA\/shared slot changed/)
})

test('ERP 顶栏叠菜单位于列宽调节手柄上方并低于模态遮罩', () => {
  const read = path => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', path), 'utf8')
  const css = read('frontend/src/styles/desktop-page-samples.css')
  const resize = read('frontend/src/components/shared/TableColumnResizeHandle.tsx')
  const dialog = read('frontend/src/components/ui/dialog.tsx')
  const headerLayer = Number(css.match(/--desktop-layer-header:\s*(\d+)/)?.[1])
  const resizeLayer = Number(resize.match(/right-0 z-(\d+)/)?.[1])
  const overlayLayer = Number(dialog.match(/fc-dialog-overlay fixed inset-0 z-(\d+)/)?.[1])
  assert.ok(resizeLayer < headerLayer && headerLayer < overlayLayer)
  assert.match(css, /\.fc-topnav-menu > ul\s*\{[^}]*max-height:\s*var\(--topnav-menu-height/)
  assert.match(css, /\.fc-topnav-menu > ul\s*\{[^}]*overflow-y:\s*auto/)
})

test('ERP 工作区 Toast 层级在列宽手柄和顶栏之间', () => {
  const read = path => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', path), 'utf8')
  const css = read('frontend/src/styles/desktop-page-samples.css')
  const resize = read('frontend/src/components/shared/TableColumnResizeHandle.tsx')
  const headerLayer = Number(css.match(/--desktop-layer-header:\s*(\d+)/)?.[1])
  const toastLayer = Number(css.match(/\.desktop-shell-sample\s*\{\s*--desktop-layer-toast:\s*(\d+)/)?.[1])
  const resizeLayer = Number(resize.match(/right-0 z-(\d+)/)?.[1])
  assert.ok(resizeLayer < toastLayer && toastLayer < headerLayer)
})

test('ERP 临时浮层使用菜单阴影，层叠对话框只让最上方遮罩着色', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../frontend/src/styles/desktop-page-samples.css'), 'utf8')
  assert.match(css, /\[data-radix-popper-content-wrapper\] > :is\(\[role="menu"\],\[role="listbox"\],\[role="dialog"\]\)\s*\{[^}]*box-shadow:\s*var\(--desktop-shadow-menu\)/)
  assert.match(css, /\[data-radix-popper-content-wrapper\] :is\(\[role="menu"\],\[role="listbox"\]\)\s*\{[^}]*box-shadow:\s*var\(--desktop-shadow-menu\)/)
  assert.match(css, /body:has\(\.desktop-shell-sample\) > \.fc-dialog-overlay:has\(~ \.fc-dialog-overlay\)\s*\{[^}]*background:\s*transparent/)
})

test('筛选标签沿用主题的强调底色和文字色', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../frontend/src/styles/desktop-page-samples.css'), 'utf8')
  const chip = css.match(/\.fc-query-chip\s*\{([^}]+)\}/)?.[1]
  assert.match(chip, /background:\s*hsl\(var\(--accent\)\)/)
  assert.match(chip, /\bcolor:\s*hsl\(var\(--accent-foreground\)\)/)
})

function findDisallowedFontDeclarations(source) {
  const forbidden = /\b(?:JetBrains\s+Mono|Courier\s+New|ui-monospace|SFMono-Regular|Menlo|monospace)\b/i
  const hits = []
  source.split('\n').forEach((line, index) => {
    if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return
    if (/(?:font-family|fontFamily|mono\s*:)/i.test(line) && forbidden.test(line)) {
      hits.push(`L${index + 1}: ${line.trim()}`)
    }
  })
  return hits
}

test('全站只允许一套主字体栈，禁止混用等宽或独立字体（含反例校验）', async () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const { pathToFileURL } = require('node:url')
  const tailwind = (await import(pathToFileURL(path.join(__dirname, '../frontend/tailwind.config.js')).href)).default
  const { sans, display, mono } = tailwind.theme.extend.fontFamily
  assert.deepEqual(display, sans)
  assert.deepEqual(mono, sans)

  const indexCss = fs.readFileSync(path.join(__dirname, '../frontend/src/index.css'), 'utf8')
  assert.match(indexCss, /--font-mono:\s*var\(--font-sans\)/)

  const fontsCss = fs.readFileSync(path.join(__dirname, '../frontend/src/styles/fonts.css'), 'utf8')
  assert.doesNotMatch(fontsCss, /JetBrains\s+Mono/i)

  const violations = []
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(css|ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        const hits = findDisallowedFontDeclarations(fs.readFileSync(full, 'utf8'))
        if (hits.length) violations.push(`${path.relative(path.join(__dirname, '..'), full)} -> ${hits.join('; ')}`)
      }
    }
  }
  walk(path.join(__dirname, '../frontend/src'))
  assert.deepEqual(violations, [])

  // 反例：若代码或样式重新引入等宽字体，守卫必须命中报错
  assert.ok(findDisallowedFontDeclarations('font-family: "JetBrains Mono", monospace;').length > 0)
  assert.ok(findDisallowedFontDeclarations("style={{ fontFamily: \"'Courier New', monospace\" }}").length > 0)
})
