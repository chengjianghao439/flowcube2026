'use strict'

const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')

const { issueFixtureAccessToken, cleanupFixtureSessionFamilies } = require('./fixtureAuthSession')

module.exports = async function verifyRoleReview({ pool, http, adminToken, randomRef }) {
  const [[admin]] = await pool.query('SELECT name FROM sys_roles WHERE id=1')
  const [created] = await pool.query(
    'INSERT INTO sys_users (username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,1,?,1)',
    [randomRef('review'), randomBytes(30).toString('hex'), '合成授权复核员', admin.name],
  )
  const operatorId = Number(created.insertId)
  const roles = []
  try {
    for (let i = 0; i < 3; i++) {
      const [row] = await pool.query('INSERT INTO sys_roles (code,name,is_system) VALUES (?,?,0)',
        [randomRef('review'), randomRef('合成业务岗位')])
      roles.push(Number(row.insertId))
    }
    const other = { userId: operatorId, token: await issueFixtureAccessToken(pool, operatorId) }
    await verifySaves({ pool, http, adminToken, other, roles })
  } finally {
    await cleanupFixtureSessionFamilies(pool)
    await pool.query('DELETE FROM sys_users WHERE id=?', [operatorId])
    if (roles.length) {
      await pool.query('DELETE FROM sys_role_permissions WHERE role_id IN (?)', [roles])
      await pool.query('DELETE FROM sys_roles WHERE id IN (?)', [roles])
    }
  }
}

async function verifySaves({ pool, http, adminToken, other, roles: [roleId, alternateId, nextId] }) {
  const route = '/api/roles/' + roleId + '/permissions'
  const read = async (token, path = route) => (await http.get(path + '?review=1', { token })).data.data
  const save = (token, permissions, reviewVersion, path = route) => http.put(path, { token, json: { permissions, reviewVersion } })
  const actual = async () => (await http.get(route, { token: adminToken })).data.data

  const first = await read(adminToken)
  const second = await read(other.token)
  const results = await Promise.all([
    save(adminToken, ['inventory.view'], first.reviewVersion),
    save(other.token, ['payment.view'], second.reviewVersion),
  ])
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409], '两份同初值草稿不能先后覆盖')
  const winner = results[0].status === 200 ? ['inventory.view'] : ['payment.view']
  assert.deepEqual(await actual(), winner)
  assert.equal(results.find(r => r.status === 409).data.code, 'ROLE_PERMISSIONS_CHANGED')
  assert.equal(first.roleId, roleId)
  assert.deepEqual(first.permissions, [])
  assert.match(first.reviewVersion, /^[0-9a-f]{64}$/)
  assert.notEqual(first.reviewVersion, second.reviewVersion)

  const current = await read(adminToken)
  assert.equal((await http.get('/api/roles/1e0/permissions?review=1', { token: adminToken })).status, 400)
  assert.equal((await save(adminToken, [], 'bad')).status, 400)
  const alternate = await read(adminToken, '/api/roles/' + alternateId + '/permissions')
  assert.deepEqual(current.permissions, winner)
  assert.equal((await save(adminToken, [], undefined)).data.code, 'ROLE_PERMISSION_REVIEW_REQUIRED')
  assert.equal((await save(other.token, [], current.reviewVersion)).status, 409)
  assert.equal((await save(adminToken, [], alternate.reviewVersion)).status, 409)
  assert.equal((await save(adminToken, [], first.reviewVersion)).status, 409)
  assert.equal((await save(adminToken, [], current.reviewVersion, '/api/roles/1/permissions')).status, 400)
  for (const malformed of [[null], [123], [''], [{}], [' '], ['inventory.view', 'inventory.view']]) {
    assert.equal((await save(adminToken, malformed, current.reviewVersion)).status, 400)
  }
  for (const code of ['role.assign', 'warehouse.task.debug', 'audit.log.clear', 'sale.credit.override', 'legacy.read']) {
    assert.equal((await save(adminToken, [code], current.reviewVersion)).data.code, 'ROLE_PERMISSION_NOT_ASSIGNABLE')
  }
  assert.deepEqual(await actual(), winner)
  await pool.query('INSERT INTO sys_role_permissions (role_id,permission) VALUES (?,?)', [roleId, 'legacy.read'])
  assert.equal((await save(adminToken, [], current.reviewVersion)).status, 409)
  const retained = await read(adminToken)
  assert.equal((await save(adminToken, [], retained.reviewVersion)).data.code, 'ROLE_PERMISSION_RETAINED')
  assert.equal((await save(adminToken, ['legacy.read', 'payment.execute'], retained.reviewVersion)).status, 200)
  assert.deepEqual(await actual(), ['legacy.read', 'payment.execute'])
  const altRoute = '/api/roles/' + alternateId + '/permissions'
  assert.equal((await save(adminToken, ['inventory.view'], alternate.reviewVersion, altRoute)).status, 200)
  const latest = await read(adminToken, altRoute)
  assert.equal((await save(adminToken, [], latest.reviewVersion, altRoute)).status, 200)
  const empty = await read(adminToken, altRoute)
  assert.deepEqual(empty.permissions, [])
  const nextRoute = '/api/roles/' + nextId + '/permissions'
  const next = await read(other.token, nextRoute)
  await parallelFirstGrants(() => Promise.all([
    save(adminToken, ['payment.view'], empty.reviewVersion, altRoute),
    save(other.token, ['inventory.view'], next.reviewVersion, nextRoute),
  ]))
  assert.deepEqual((await read(adminToken, altRoute)).permissions, ['payment.view'])
  const last = await read(other.token, nextRoute)
  assert.deepEqual(last.permissions, ['inventory.view'])

  // 模拟路由通过后、业务事务开始前操作人的角色已被收回。
  await pool.query('UPDATE sys_users SET role_id=? WHERE id=?', [alternateId, other.userId])
  const service = require('../../backend/src/modules/roles/roles.service')
  await assert.rejects(service.replacePermissions(nextId, [], last.reviewVersion, other.userId),
    { code: 'ROLE_ASSIGN_ADMIN_ONLY' })
  assert.deepEqual((await read(adminToken, nextRoute)).permissions, ['inventory.view'])
}

// 两个不同空角色分别完成原权限核对，在首条插入前会合。仍使用真实连接、行锁和 SQL 结果。
async function parallelFirstGrants(write) {
  const { pool } = require('../../backend/src/config/db')
  const borrow = pool.getConnection
  const ready = Promise.withResolvers()
  const timeout = setTimeout(ready.resolve, 8000)
  let arrivals = 0
  pool.getConnection = async function (...args) {
    const connection = await borrow.apply(pool, args)
    return new Proxy(connection, {
      get(target, key) {
        if (key === 'query') return async (sql, ...params) => {
          if (/^INSERT INTO sys_role_permissions/i.test(sql)) {
            if (++arrivals === 2) ready.resolve()
            await ready.promise
          }
          return target.query(sql, ...params)
        }
        const value = target[key]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  try {
    const responses = await write()
    assert.equal(arrivals, 2, '两个不同角色都应能进入写入步骤')
    assert.deepEqual(responses.map(r => r.status), [200, 200], '不同空角色首次授权应同时成功')
  } finally {
    clearTimeout(timeout)
    pool.getConnection = borrow
  }
}
