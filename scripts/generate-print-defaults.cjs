'use strict'

// 前端、后端分别打包。只生成画布数据，不在前端打包后端模块或访问数据库。
const fs = require('node:fs')
const path = require('node:path')
const { builtinLayout, templateTypes } = require('../backend/src/modules/print-templates/builtin-layouts')
const target = path.join(__dirname, '../frontend/src/generated/printDefaults.ts')
const rows = [
  '// 由 node scripts/generate-print-defaults.cjs 生成。修改 backend/src/modules/print-templates/builtin-layouts.js。',
  "import type { TemplateElement, TemplateType } from '@/types/print-template'",
  '',
  'export const PRINT_DEFAULTS: Record<TemplateType, TemplateElement[]> = {',
]
for (const id of templateTypes) {
  rows.push(`  ${id}: [`)
  for (const el of builtinLayout(id).elements) rows.push(`    ${JSON.stringify(el)},`)
  rows.push('  ],')
}
const data = [...rows, '}', ''].join('\n')
if (process.argv.includes('--check')) {
  if (fs.readFileSync(target, 'utf8') !== data) throw new Error('默认打印版式不一致，请运行 node scripts/generate-print-defaults.cjs')
} else {
  fs.writeFileSync(target, data)
}
