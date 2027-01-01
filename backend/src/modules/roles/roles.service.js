const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { REVIEWER_ROLE, REVIEW_ONLY } = require('../../constants/warehouseDuties')
const { permissionReview, checkReplacement } = require('./role-permissions')
const { clearRolePermissionsCache } = require('../../middleware/loadRolePermissions')

async function findAll() {
  const [rows] = await pool.query(
    'SELECT id, code, name, remark, is_system FROM sys_roles ORDER BY id ASC',
  )
  return rows
}

async function listPermissions(roleId, reviewerId = null) {
  const [rows] = await pool.query(
    `SELECT r.id, r.code, rp.permission FROM sys_roles r
       LEFT JOIN sys_role_permissions rp ON rp.role_id = r.id
      WHERE r.id = ? ORDER BY rp.permission ASC`,
    [roleId],
  )
  if (!rows.length) throw new AppError('角色不存在', 404, 'ROLE_NOT_FOUND')
  const raw = rows.map(row => row.permission).filter(code => code != null)
  const review = permissionReview(rows[0], raw, reviewerId)
  return reviewerId == null ? review.permissions : review
}

// 与用户维护保持相同的账号、角色锁顺序。后到的请求必须在等待前一笔提交后再核对原权限。
async function replacePermissions(roleId, permissions, reviewVersion, operatorId) {
  const conn = await pool.getConnection()
  try {
    // 仅本次事务使用已提交读。不同空角色的首次授权不能互相锁住无记录的索引区间。
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const [[actor]] = await conn.query(
      'SELECT role_id FROM sys_users WHERE id=? AND is_active=1 AND deleted_at IS NULL FOR SHARE',
      [operatorId],
    )
    if (Number(actor?.role_id) !== 1) throw new AppError('仅管理员可修改角色权限', 403, 'ROLE_ASSIGN_ADMIN_ONLY')
    const [[role]] = await conn.query('SELECT id, code FROM sys_roles WHERE id=? FOR UPDATE', [roleId])
    if (!role) throw new AppError('角色不存在', 404, 'ROLE_NOT_FOUND')
    const [rows] = await conn.query('SELECT permission FROM sys_role_permissions WHERE role_id=? FOR UPDATE', [roleId])
    checkReplacement(role, permissions, reviewVersion, permissionReview(role, rows.map(row => row.permission), operatorId))

    await conn.query('DELETE FROM sys_role_permissions WHERE role_id=?', [roleId])
    if (permissions.length) {
      await conn.query(
        'INSERT INTO sys_role_permissions (role_id, permission) VALUES ?',
        [permissions.map(code => [roleId, code])],
      )
    }
    await conn.commit()
    // 兼容清理调用；权限只在单个请求内复用，下一请求直接读取已提交权限
    clearRolePermissionsCache(roleId)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

function validateNewRole(code, name) {
  const roleCode = String(code || '').trim()
  const roleName = String(name || '').trim()
  if (!roleCode) throw new AppError('角色编码不能为空', 400)
  if (!roleName) throw new AppError('角色名称不能为空', 400)
  if (roleCode.toLowerCase() === REVIEWER_ROLE || roleName === '复核员') {
    throw new AppError('复核员是系统预置岗位，请使用已有岗位', 400, 'WAREHOUSE_REVIEWER_RESERVED')
  }
  return { roleCode, roleName }
}

/**
 * 复制角色：新建角色 + 复制源角色可转授给普通岗位的权限（INSERT SELECT 单条 SQL）。
 *
 * 必须在事务里：插入角色与复制权限是两步，中途失败会留下一个「有壳没权限」的角色
 * ——新角色一旦被赋给用户，就会表现为整批页面打不开且无任何报错。事务保证要么
 * 两步都成、要么都不成。
 *
 * 权限复制用 INSERT SELECT，一步完成，权限码有 184 个也不会有 N 次往返。
 * 新角色 id 走 AUTO_INCREMENT 自然增长（sys_users.role_id 是 TINYINT UNSIGNED，
 * 上限 255，超过即建不出来——这是数据库层的硬防线，代码不需要也不应该硬编码 id）。
 */
async function duplicate(sourceRoleId, { code, name, remark = null } = {}) {
  const sid = Number(sourceRoleId)
  if (!Number.isFinite(sid) || sid <= 0) throw new AppError('roleId 无效', 400)
  const { roleCode, roleName } = validateNewRole(code, name)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[source]] = await conn.query(
      'SELECT id, code, name FROM sys_roles WHERE id = ? FOR UPDATE',
      [sid],
    )
    if (!source) throw new AppError('源角色不存在', 404)
    if (source.code === REVIEWER_ROLE) {
      throw new AppError('复核员是专用岗位，请直接为员工分配该岗位', 400, 'WAREHOUSE_REVIEWER_NOT_COPYABLE')
    }

    const [dup] = await conn.query(
      'SELECT id FROM sys_roles WHERE code = ?',
      [roleCode],
    )
    if (dup[0]) throw new AppError(`角色编码 ${roleCode} 已存在`, 409)

    const [insert] = await conn.query(
      `INSERT INTO sys_roles (code, name, remark, is_system)
       VALUES (?, ?, ?, 0)`,
      [roleCode, roleName, remark || null],
    )
    const newRoleId = insert.insertId
    if (!Number.isFinite(newRoleId) || newRoleId <= 0) {
      throw new AppError('角色创建失败', 500)
    }

    await conn.query(
      `INSERT IGNORE INTO sys_role_permissions (role_id, permission)
       SELECT ?, permission FROM sys_role_permissions WHERE role_id = ? AND permission NOT IN (?)`,
      [newRoleId, sid, REVIEW_ONLY],
    )

    await conn.commit()
    return { id: newRoleId, code: roleCode, name: roleName, remark: remark || null }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function create({ code, name, remark = null } = {}) {
  const { roleCode, roleName } = validateNewRole(code, name)

  const [[dup]] = await pool.query('SELECT id FROM sys_roles WHERE code = ?', [roleCode])
  if (dup) throw new AppError(`角色编码 ${roleCode} 已存在`, 409)

  const [insert] = await pool.query(
    'INSERT INTO sys_roles (code, name, remark, is_system) VALUES (?, ?, ?, 0)',
    [roleCode, roleName, remark || null],
  )
  const newRoleId = insert.insertId
  if (!Number.isFinite(newRoleId) || newRoleId <= 0) {
    throw new AppError('角色创建失败', 500)
  }
  return { id: newRoleId, code: roleCode, name: roleName, remark: remark || null }
}

async function remove(roleId) {
  const rid = Number(roleId)
  if (!Number.isFinite(rid) || rid <= 0) throw new AppError('roleId 无效', 400)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[role]] = await conn.query('SELECT id, is_system FROM sys_roles WHERE id = ? FOR UPDATE', [rid])
    if (!role) throw new AppError('角色不存在', 404)
    if (Number(role.is_system) === 1) throw new AppError('系统内置角色不可删除', 400)

    const [[{ count }]] = await conn.query('SELECT COUNT(*) AS count FROM sys_users WHERE role_id = ?', [rid])
    if (Number(count) > 0) throw new AppError(`有 ${count} 个用户使用该角色，无法删除`, 409)
    await conn.query('DELETE FROM sys_role_permissions WHERE role_id = ?', [rid])
    await conn.query('DELETE FROM sys_roles WHERE id = ?', [rid])
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  findAll,
  listPermissions,
  replacePermissions,
  duplicate,
  create,
  remove,
}
