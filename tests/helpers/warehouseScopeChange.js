'use strict'

const assert = require('node:assert/strict')

// 正常改仓先用同一操作账号读取目标范围。权限拒绝、过期和缺版本反例直接组装原请求。
async function warehouseScopeChange(http, token, userId, warehouseIds) {
  const result = await http.get('/api/users/' + userId + '/warehouse-scope?review=1', { token })
  assert.equal(result.status, 200, '需先取得仓库授权原状态')
  const detail = result.data.data
  assert.equal(detail.userId, Number(userId))
  assert.match(detail.reviewVersion, /^[0-9a-f]{64}$/)
  return { warehouseIds, unrestricted: !warehouseIds.length, reviewVersion: detail.reviewVersion }
}

module.exports = { warehouseScopeChange }
