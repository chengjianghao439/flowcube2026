import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { STATUS_TONE_CLASS } from './statusTone'

const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const desktopLight = ':root:not(.dark):not(:has(:where(.pda-root,#pda-username)))'
function tokens(selector: string) {
  // 只匹配完整选择器。:root:not(.dark) 内的 .dark 不是深色规则。
  const rules = [...css.matchAll(/^([^\n{}]+)\{([^{}]*)\}/gm)]
  const blocks = rules.filter(rule => [':root', selector].includes(rule[1].trim()))
  if (!blocks.some(rule => rule[1].trim() === selector)) throw new Error(`缺少 ${selector} 调色板`)
  const colors = new Map<string, string | number[]>()
  for (const [, , block] of blocks) {
    for (const match of block.matchAll(/--([\w-]+):\s*(?:([\d.]+)\s+([\d.]+)%\s+([\d.]+)%|var\(--([\w-]+)\))\s*;/g)) {
      colors.set(match[1], match[5] ?? hsl(+match[2], +match[3] / 100, +match[4] / 100))
    }
  }
  function resolve(name: string, seen = new Set<string>()): number[] {
    const value = colors.get(name)
    if (!value || seen.has(name)) throw new Error(`${selector} 存在未知或循环颜色别名 ${name}`)
    return typeof value === 'string' ? resolve(value, seen.add(name)) : value
  }
  return Object.fromEntries([...colors.keys()].map(name => [name, resolve(name)]))
}
function hsl(h: number, s: number, l: number) {
  const a = s * Math.min(l, 1 - l)
  return [0, 8, 4].map(n => {
    const k = (n + h / 30) % 12
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
  })
}
function contrast(a: number[], b: number[]) {
  const luminance = (rgb: number[]) => rgb.map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0)
  const [x, y] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (x + .05) / (y + .05)
}
test('深色规则与桌面浅色覆盖分别取值', () => {
  const dark = tokens('.dark')
  expect(Math.max(...dark.card)).toBeLessThan(0.5)
  expect(Math.min(...tokens(desktopLight).card)).toBeGreaterThan(0.5)
  expect(tokens(desktopLight).primary).not.toEqual(tokens(':root').primary)
})

for (const theme of [':root', desktopLight, '.dark']) {
  const palette = tokens(theme)
  test(`${theme} 次要文字在页面、表单及工具栏达到 4.5:1`, () => {
    for (const surface of ['background', 'card', 'muted']) expect(contrast(palette['muted-foreground'], palette[surface]), surface).toBeGreaterThanOrEqual(4.5)
  })
  test(`${theme} 主按钮文字在实际悬停背景达到 4.5:1`, () => {
    for (const surface of ['background', 'card']) {
      const hover = palette.primary.map((c, i) => .9 * c + .1 * palette[surface][i])
      expect(contrast(palette['primary-foreground'], hover), surface).toBeGreaterThanOrEqual(4.5)
    }
  })
  test(`${theme} success 文字在PDA嵌套信息提示背景达到 4.5:1`, () => {
    const adjacent = theme === ':root' ? [215, 231, 228].map(c => c / 255) : palette.card
    expect(contrast(palette['success-ink'], adjacent)).toBeGreaterThanOrEqual(4.5)
  })
  test(`${theme} 小字链接与未完成的作业条件仍可读`, () => {
    const ink = palette['primary-ink']
    for (const surface of ['background', 'card', 'muted']) {
      expect(contrast(ink, palette[surface]), surface).toBeGreaterThanOrEqual(4.5)
    }
    const label = palette.foreground.map((color, i) => .8 * color + .2 * palette.muted[i])
    expect(contrast(label, palette.muted)).toBeGreaterThanOrEqual(4.5)
  })
  for (const [tone, classes] of Object.entries(STATUS_TONE_CLASS)) {
    test(`${theme} ${tone} 状态文字在页面、卡片与次级底色上达到 4.5:1`, () => {
      const fg = classes.match(/\btext-([\w-]+)/)![1]
      const [, bg, opacity] = classes.match(/\bbg-([\w-]+)(?:\/(\d+))?/)!
      const alpha = opacity ? Number(opacity) / 100 : 1
      for (const surface of ['background', 'card', 'muted']) {
        const mixed = palette[bg].map((c, i) => alpha * c + (1 - alpha) * palette[surface][i])
        expect(contrast(palette[fg], mixed), `${tone}/${surface}`).toBeGreaterThanOrEqual(4.5)
      }
    })
  }
}
