'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { warehouseScopeChange } = require('./warehouseScopeChange')
const { issueFixtureAccessToken, cleanupFixtureSessionFamilies } = require('./fixtureAuthSession')

module.exports = async function verifyWarehouses({ t, ctx, adminToken, createUser, editorRoleId }) {
  const { pool, http } = ctx
  const editor = await createUser('scopeeditor', editorRoleId, crypto.randomBytes(24).toString('hex'))
  const target = await createUser('scopetarget', editorRoleId, crypto.randomBytes(24).toString('hex'))
  const path = '/api/users/' + target.id + '/warehouse-scope'
  const warehouses = []
  try {
    await pool.query('INSERT INTO sys_role_permissions (role_id,permission) VALUES (?,?)', [editorRoleId, 'user.view'])
    for (let i = 0; i < 3; i++) {
      const [result] = await pool.query('INSERT INTO inventory_warehouses (code,name) VALUES (?,?)',
        ['REV-' + crypto.randomBytes(6).toString('hex'), '范围合成仓' + i])
      warehouses.push(Number(result.insertId))
    }
    const [a, b, removed] = warehouses
    await pool.query('INSERT INTO user_warehouse_scope (user_id,warehouse_id) VALUES ?', [[[editor.id, a], [target.id, b]]])
    const staff = { token: await issueFixtureAccessToken(pool, editor.id) }
    const self = { token: await issueFixtureAccessToken(pool, target.id) }
    const admin = { token: adminToken }
    const saved = async () => {
      const [rows] = await pool.query('SELECT warehouse_id FROM user_warehouse_scope WHERE user_id=? ORDER BY warehouse_id', [target.id])
      return rows.map(row => Number(row.warehouse_id))
    }

    await t.test('限仓读完整范围，不能看其他仓或不限仓账号的范围', async () => {
      const denied = await http.get(path, staff)
      assert.equal(denied.status, 403)
      assert.ok(!JSON.stringify(denied.data).includes('范围合成仓1'))
      const me = await http.get('/api/users/me/warehouse-scope', staff)
      assert.deepEqual(me.data.data.map(row => row.warehouseId), [a])
      assert.equal((await http.get(path, admin)).data.data[0].warehouseName, '范围合成仓1')
    })

    const myScope = async (actor) => {
      const response = await http.get('/api/users/me/warehouse-scope?review=1', actor)
      assert.equal(response.status, 200)
      const value = response.data.data
      assert.match(value.reviewVersion, /^[a-f0-9]{64}$/)
      return value
    }
    await t.test('本人范围明确绑定账号，并保留旧接口的数组格式', async () => {
      const value = await myScope(staff)
      assert.equal(value.userId, editor.id)
      assert.equal(value.unrestricted, false)
      assert.equal(value.canGrantAll, false)
      assert.deepEqual(value.warehouses, (await http.get('/api/users/me/warehouse-scope', staff)).data.data)
      const root = await myScope(admin)
      assert.equal(root.isAdmin, true)
      assert.equal(root.unrestricted, true)
      assert.deepEqual(root.warehouses, [])
    })

    await t.test('停用标记独立于授权，原有范围保留', async () => {
      await pool.query('UPDATE inventory_warehouses SET is_active=0 WHERE id=?', [b])
      const { data } = await http.get(path, admin)
      assert.deepEqual(data.data.map(row => [row.warehouseId, row.isActive, row.deleted]), [[b, false, false]])
      await pool.query('UPDATE inventory_warehouses SET is_active=1 WHERE id=?', [b])
    })

    await t.test('仍被账号引用的仓库不能直接删除', async () => {
      const attempt = await http.delete('/api/warehouses/' + b, admin)
      assert.equal(attempt.status, 409)
      assert.equal(attempt.data.code, 'WAREHOUSE_IN_USER_SCOPE')
    })

    await pool.query('UPDATE inventory_warehouses SET deleted_at=NOW() WHERE id=?', [removed])
    await pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?', [removed, target.id])
    await t.test('失效的唯一授权不是不限仓，本人与管理页都保留限制', async () => {
      for (const [url, actor] of [[path, admin], ['/api/users/me/warehouse-scope', self]]) {
        const response = await http.get(url, actor)
        assert.equal(response.status, 200)
        assert.equal(response.data.data.length, 1)
        assert.equal(response.data.data[0].warehouseId, removed)
        assert.equal(response.data.data[0].deleted, true)
        assert.ok(!response.data.data[0].warehouseName.includes('范围合成仓2'))
      }
    })
    await t.test('个人资料的唯一原仓库失效仍为限仓', async () => {
      const value = await myScope(self)
      assert.equal(value.userId, target.id)
      assert.equal(value.unrestricted, false)
      assert.deepEqual(value.warehouses.map(row => [row.warehouseId, row.deleted, row.isActive]), [[removed, true, false]])
    })

    await t.test('拒绝删除仓、缺失仓和重复仓，错误不能清空旧范围', async () => {
      for (const warehouseIds of [[removed], [a, removed], [999999999], [a, a]]) {
        const result = await http.put(path, { ...admin, json: { warehouseIds } })
        assert.equal(result.status, 400)
        assert.deepEqual(await saved(), [removed])
      }
    })
    await pool.query('DELETE FROM user_warehouse_scope WHERE user_id=?', [target.id])
    await t.test('空范围明确代表不限仓，限仓管理员无权读取', async () => {
      assert.equal((await http.get(path, staff)).status, 403)
      assert.deepEqual((await http.get(path, admin)).data.data, [])
    })
    await t.test('未限制仓库的普通员工与系统管理员分别标明身份', async () => {
      const value = await myScope(self)
      assert.equal(value.isAdmin, false)
      assert.equal(value.unrestricted, true)
      assert.deepEqual(value.warehouses, [])
    })
    await t.test('同一账号两份仓库草稿同时提交，保留先成功的一份', async () => {
      const read = async () => (await http.get(path + '?review=1', admin)).data.data
      const [first, second] = await Promise.all([read(), read()])
      const results = await Promise.all([a, b].map((id, i) => http.put(path, {
        ...admin, json: { warehouseIds: [id], reviewVersion: [first, second][i].reviewVersion },
      })))
      assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
      assert.equal(results.find(r => r.status === 409).data.code, 'USER_SCOPE_CHANGED')
      const expected = [results[0].status === 200 ? a : b]
      assert.deepEqual(await saved(), expected)
      const limited = await read()
      assert.equal(limited.unrestricted, false)
      assert.deepEqual(limited.warehouses.map(w => w.warehouseId), expected)
      assert.equal((await http.put(path, { ...admin, json: {
        warehouseIds: [], reviewVersion: limited.reviewVersion,
      } })).data.code, 'USER_SCOPE_ALL_CONFIRM_REQUIRED')
      assert.deepEqual(await saved(), expected)
      assert.equal((await http.put(path, { ...admin, json: {
        warehouseIds: [], unrestricted: true, reviewVersion: limited.reviewVersion,
      } })).status, 200)
      assert.deepEqual(await saved(), [])
    })

    await pool.query('DELETE FROM user_warehouse_scope WHERE user_id=?', [target.id])
    await t.test('未提供原仓库范围不得更改授权', async () => {
      const old = await http.put(path, { ...admin, json: { warehouseIds: [a] } })
      assert.equal(old.status, 409)
      assert.equal(old.data.code, 'USER_SCOPE_REVIEW_REQUIRED')
      assert.deepEqual(await saved(), [])
    })
    await pool.query('DELETE FROM user_warehouse_scope WHERE user_id=?', [target.id])
    await t.test('仓库版本不能跨人复用，账号变动、越界与无意清空都不写入', async () => {
      await pool.query('INSERT INTO user_warehouse_scope (user_id,warehouse_id) VALUES (?,?)', [target.id, a])
      const get = async (url, caller) => (await http.get(url + '?review=1', caller)).data.data
      const own = await get(path, admin)
      const delegated = await get(path, staff)
      const wrongTarget = await get('/api/users/' + editor.id + '/warehouse-scope', admin)
      assert.equal(own.canGrantAll, true)
      assert.equal(delegated.canGrantAll, false)
      assert.notEqual(own.reviewVersion, delegated.reviewVersion)
      const put = (caller, source, warehouseIds, unrestricted) => http.put(path,
        { ...caller, json: { warehouseIds, unrestricted, reviewVersion: source.reviewVersion } })
      assert.equal((await put(admin, delegated, [b], false)).data.code, 'USER_SCOPE_CHANGED')
      assert.equal((await put(admin, wrongTarget, [b], false)).data.code, 'USER_SCOPE_CHANGED')
      assert.equal((await put(admin, own, [b], true)).data.code, 'USER_SCOPE_INVALID')
      assert.equal((await put(admin, own, [], false)).data.code, 'USER_SCOPE_ALL_CONFIRM_REQUIRED')
      assert.equal((await put(staff, delegated, [], true)).status, 403)
      assert.equal((await put(staff, delegated, [b], false)).status, 403)
      assert.equal((await put(staff, delegated, [a], false)).status, 200)
      await pool.query('UPDATE sys_users SET real_name=? WHERE id=?', ['合成账号已调整', target.id])
      assert.equal((await put(admin, own, [b], false)).data.code, 'USER_SCOPE_CHANGED')
      assert.deepEqual(await saved(), [a])
      const updated = await get(path, admin)
      assert.equal((await put(admin, updated, [b, a], false)).status, 200)
      assert.deepEqual(await saved(), [a, b])
      const latest = await get(path, admin)
      assert.equal((await put(admin, latest, [], true)).status, 200)
      assert.deepEqual(await saved(), [])
    })
    await t.test('授权与删除同仓只能有一方成功，不能留下新失效引用', async () => {
      const json = await warehouseScopeChange(http, adminToken, target.id, [b])
      const [scope, removal] = await Promise.all([
        http.put(path, { ...admin, json }),
        http.delete('/api/warehouses/' + b, admin),
      ])
      const [[row]] = await pool.query('SELECT deleted_at FROM inventory_warehouses WHERE id=?', [b])
      if (scope.status === 200) {
        assert.equal(removal.status, 409)
        assert.equal(removal.data.code, 'WAREHOUSE_IN_USER_SCOPE')
        assert.deepEqual(await saved(), [b])
        assert.equal(row.deleted_at, null)
      } else {
        assert.equal(scope.status, 400)
        assert.equal(scope.data.code, 'USER_SCOPE_WAREHOUSE_MISSING')
        assert.equal(removal.status, 200)
        assert.deepEqual(await saved(), [])
        assert.ok(row.deleted_at)
      }
    })
  } finally {
    await cleanupFixtureSessionFamilies(pool)
    await pool.query('DELETE FROM sys_role_permissions WHERE role_id=? AND permission=?', [editorRoleId, 'user.view'])
    await pool.query('DELETE FROM user_warehouse_scope WHERE user_id IN (?)', [[editor.id, target.id]])
    if (warehouses.length) await pool.query('DELETE FROM inventory_warehouses WHERE id IN (?)', [warehouses])
  }
}
