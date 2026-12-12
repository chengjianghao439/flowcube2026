'use strict'

const { PERMISSIONS } = require('../../backend/src/constants/permissions')
const { validateTestEnvironment } = require('./testEnvironment')

// 这两组夹具只测试仓库范围，必须给专属角色授足权限。固定编号会撞上新装库的预置仓管岗。
async function scopedTestRole(pool, code, name) {
  const target = validateTestEnvironment()
  const [[row]] = await pool.query('SELECT DATABASE() AS db')
  if (row.db !== target.database || !['smoke_scoped', 'smoke_search_scoped'].includes(code)) {
    throw new Error('仓库范围夹具必须使用独立测试库和专属角色')
  }
  await pool.query(
    "INSERT INTO sys_roles (code,name,remark,is_system) VALUES (?,?,'仅限仓库范围回归',0) ON DUPLICATE KEY UPDATE id=id",
    [code, name],
  )
  const [[role]] = await pool.query('SELECT id FROM sys_roles WHERE BINARY code=? AND is_system=0', [code])
  if (!role || role.id === 1) throw new Error('仓库范围夹具角色冲突')
  const codes = [...new Set(Object.values(PERMISSIONS).filter(v => typeof v === 'string'))]
  if (!codes.length) throw new Error('仓库范围夹具缺少权限定义')
  await pool.query('INSERT IGNORE INTO sys_role_permissions (role_id, permission) VALUES ?', [codes.map(p => [role.id, p])])
  return role.id
}

module.exports = { scopedTestRole }
