'use strict'

// Keep the route, role/warehouse checks and PDA session validation real. Each
// fixture owns its identity, signing key and narrowly modelled SQL transport.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { loader } = require('./offlineModuleLoader')
const jwt = require('../../backend/node_modules/jsonwebtoken')
const AppError = require('../../backend/src/utils/AppError')
const source = name => require.resolve('../../backend/src/' + name)

function offlineRouteAccess(permissions, { pda = false } = {}) {
  const secret = crypto.randomBytes(32)
  const ticket = crypto.randomUUID()
  const user = { id: 7, role_id: 5, role_code: 'preset_warehouse_operator', real_name: '合成操作员', token_version: 1 }
  let nextLogId = 0
  const pool = { async getConnection() { return { query: pool.query, release() {} } }, async query(sql, params) {
    if (sql.startsWith('INSERT INTO operation_logs ')) {
      assert.equal(params[0], user.id)
      assert.equal(params[3], 'POST')
      return [{ insertId: ++nextLogId }]
    }
    if (sql === 'UPDATE operation_logs SET user_id=?,user_name=?,status_code=?,document_change_handled=? WHERE id=?') {
      assert.equal(params[0], user.id)
      assert.ok(params[4] > 0 && params[4] <= nextLogId)
      return [{ affectedRows: 1 }]
    }
    if (sql === 'SELECT permission FROM sys_role_permissions WHERE role_id=?') {
      assert.deepEqual(params, [user.role_id])
      return [permissions.map(permission => ({ permission }))]
    }
    if (sql === 'SELECT warehouse_id FROM user_warehouse_scope WHERE user_id = ?') {
      assert.deepEqual(params, [user.id])
      return [[{ warehouse_id: 8 }]]
    }
    if (pda && sql.includes('FROM pda_device_sessions s') && sql.includes('WHERE s.session_token_hash = ?')) {
      if (params[0] !== crypto.createHash('sha256').update(ticket).digest('hex')) return [[]]
      return [[{ session_id: 31, device_id: 32, user_id: user.id, device_code: 'OFFLINE-PDA',
        session_warehouse_id: 8, device_warehouse_id: 8, device_status: 'active', expires_at: new Date(Date.now() + 60000), revoked_at: null }]]
    }
    if (pda && /^UPDATE pda_(device_sessions|devices) SET last_seen_at = NOW\(\) WHERE id = \?$/.test(sql)) {
      assert.deepEqual(params, [sql.includes('device_sessions') ? 31 : 32])
      return [{ affectedRows: 1 }]
    }
    throw Error('Unexpected access query: ' + sql)
  } }
  const load = loader(new Map([
    [source('config/db'), { pool }],
    [source('config/env'), { env: { JWT_SECRET: secret } }],
    [source('utils/AppError'), AppError],
    [source('utils/logger'), { info() {}, warn() {}, error() {} }],
    [source('modules/auth/currentAuthUser'), { getCurrentAuthUser(id) { assert.equal(id, user.id); return user } }],
    [source('modules/auth/sessionFamilies'), { assertActiveFamily(id, family) { assert.equal(id, user.id); assert.equal(family, 'offline') } }],
    [source('modules/auth/auth-audit.service'), { recordAuthAudit() {}, AUTH_AUDIT_EVENT: {} }],
  ]))
  const token = jwt.sign({ userId: user.id, familyId: 'offline', tokenVersion: user.token_version, clientType: pda ? 'pda' : 'erp' }, secret)
  const headers = { authorization: 'Bearer ' + token }
  if (pda) Object.assign(headers, { 'x-client': 'pda', 'x-pda-session': ticket })
  return { headers, auth: load(source('middleware/auth')), session: load(source('middleware/pdaSession')) }
}

// Registration-only fixtures inspect guard identity and permission codes without invoking handlers.
const routeGuards = {
  '../../middleware/pdaOnly': require('../../backend/src/middleware/pdaOnly'),
  '../../middleware/pdaSession': {
    pdaSessionRequired: () => ({ session: 'required' }),
    pdaSessionOptional: () => ({ session: 'optional' }),
  },
  '../../middleware/auth': {
    authMiddleware: { auth: true },
    requirePermission: permission => ({ permission }),
    requireAnyPermission: any => ({ any }),
    requirePdaExecution: pdaExecution => ({ pdaExecution }),
  },
}
module.exports = { offlineRouteAccess, routeGuards }
