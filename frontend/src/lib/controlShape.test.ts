import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { expect, test } from 'vitest'

// 只查有横向内边距的文字操作和行内标签，圆点、头像、开关和悬浮通知角标沿用各自的形状。
function pillLabels(source: string) {
  const hits: number[] = []
  if (!source.includes('rounded-full')) return hits
  const file = ts.createSourceFile('view.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  function visit(node: ts.Node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(file)
      if (['button', 'Button', 'a', 'Link', 'span', 'Badge', 'SoftStatusLabel'].includes(tag)) {
        const attr = node.attributes.properties.find(p => ts.isJsxAttribute(p) && p.name.getText(file) === 'className')
        const classes = attr?.getText(file) ?? ''
        if (/\brounded-full\b/.test(classes) && /\bpx-[1-9]/.test(classes)
          && !(tag === 'span' && /\babsolute\b/.test(classes))) {
          hits.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return hits
}

test('识别静态和条件胶囊样式，并保留头像、开关、加载指示器和角标', () => {
  expect(pillLabels('<button className="px-2 rounded-full">查看</button>')).toEqual([1])
  expect(pillLabels('<span className={cn("rounded-full px-2.5", tone)}>待收货</span>')).toEqual([1])
  expect(pillLabels(`<>
    <button className="rounded-full size-8"><img alt="头像" /></button>
    <span className="absolute rounded-full px-1">12</span>
    <span className="rounded-full size-4 animate-spin" />
    <Switch className="rounded-full p-0.5" />
  </>`)).toEqual([])
})

test('ERP 与 PDA 文字操作和标签使用业务控件圆角', () => {
  const files = import.meta.glob(['../components/**/*.tsx', '../pages/**/*.tsx', '!../**/*.test.tsx', '!../pages/landing/**'])
  const hits: string[] = []
  for (const name of Object.keys(files)) {
    const source = readFileSync(new URL(name, import.meta.url), 'utf8')
    for (const line of pillLabels(source)) hits.push(`${name}:${line}`)
  }
  expect(files['../components/ui/badge.tsx']).toBeDefined()
  expect(files['../pages/pda/adjustment.tsx']).toBeDefined()
  expect(hits).toEqual([])
})
