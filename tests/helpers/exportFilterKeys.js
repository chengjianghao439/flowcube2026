'use strict'

const assert = require('node:assert/strict')

// 实库专项只装后端依赖。只接受当前列表的简单解构和字面量默认值，遇到新语法必须复核。
function parseFilterKeys(fn) {
  const source = Function.prototype.toString.call(fn)
  const signature = source.match(/^async\s+function\s+findAll\s*\(\s*(?:\{([^{}]*)\}|query)\s*=\s*\{\s*\}\s*(?:,\s*(?:conn\s*=\s*pool|\{\s*approverId\s*=\s*null\s*\}\s*=\s*\{\s*\}))?\s*\)\s*\{/)
  assert.ok(signature, '未识别 findAll 的查询参数，须复核导出筛选契约')
  let fields = signature[1]
  if (fields === undefined) {
    // 应付预览先进入快照，再从同一入参解构筛选。不能把随后分页结果的解构误当作条件。
    const matches = Array.from(source.matchAll(/\bconst\s*\{([^{}]*)\}\s*=\s*query\s*(?=;|\n)/g))
    assert.equal(matches.length, 1, '必须且只能从 query 直接解构一次筛选')
    fields = matches[0][1]
  }
  const keys = fields.split(',').map(part => part.trim()).filter(Boolean).map(part => {
    const match = part.match(/^([A-Za-z_$][\w$]*)(?:\s*=\s*(?:''|""|null|\d+|true|false))?$/)
    assert.ok(match, '未识别的筛选字段写法，不能跳过透传检查')
    return match[1]
  })
  assert.ok(keys.includes('page') && keys.includes('pageSize'), '列表须保留分页参数')
  if (signature[1] === undefined) {
    // includeConfirmation 只决定是否返回审批预览，不改变取数范围。新条件必须进入解构。
    assert.doesNotMatch(source, /\bquery\s*(?:\?\.|\[)/, '查询入参不能省略筛选声明')
    for (const [, key] of source.matchAll(/\bquery\s*\.\s*(\w+)/g)) {
      assert.ok(key === 'includeConfirmation' || keys.includes(key), '发现未解构的查询字段 ' + key)
    }
  }
  const filters = keys.filter(key => key !== 'page' && key !== 'pageSize')
  assert.ok(filters.length, '未解析出任何筛选键')
  return filters
}

module.exports = { parseFilterKeys }
