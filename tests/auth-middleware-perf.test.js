'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const root = path.resolve(__dirname, '..')
const authPath = path.join(root, 'backend/src/middleware/auth.js')

function loadAuthModule(overrides = {}) {
  const realRequire = createRequire(authPath)
  const mod = { exports: {} }
  const code = fs.readFileSync(authPath, 'utf8')
  const customRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(overrides, id)) return overrides[id]
    return realRequire(id)
  }
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require: customRequire, __filename: authPath, __dirname: path.dirname(authPath) }, { filename: authPath })
  return mod.exports
}

test('authMiddleware 并行查询会话族与仓库范围，且会话失效时仍返回 401', async () => {
  let resolveFamily
  let scopeStartedBeforeFamilyResolved = false
  let familyResolved = false
  const jwt = { verify: () => ({ userId: 7, tokenVersion: 2, familyId: '00000000-0000-4000-8000-000000000001' }) }
  const auth = loadAuthModule({
    jsonwebtoken: jwt,
    './opLogger': (_req, _res, next) => next(),
    './loadRolePermissions': { loadRolePermissions: (_req, _res, next) => next() },
    '../config/env': { env: { JWT_SECRET: 'test-secret' } },
    '../modules/auth/currentAuthUser': {
      getCurrentAuthUser: async () => ({ id: 7, role_id: 2, username: 'staff', real_name: '员工', role_name: '操作员', token_version: 2 }),
    },
    '../modules/auth/sessionFamilies': {
      assertActiveFamily: () => new Promise((resolve) => {
        resolveFamily = () => { familyResolved = true; resolve() }
      }),
    },
    '../modules/auth/auth-audit.service': { recordAuthAudit: async () => {}, AUTH_AUDIT_EVENT: { PERMISSION_DENIED: 'PERMISSION_DENIED' } },
    '../utils/requestContext': { updateRequestContext: () => {} },
    '../utils/warehouseScope': {
      loadUserWarehouseScope: async () => {
        scopeStartedBeforeFamilyResolved = !familyResolved
        return [1, 3]
      },
    },
  })

  const req = { headers: { authorization: 'Bearer tok' } }
  let nextErr = 'not-called'
  const done = new Promise((resolve) => {
    auth.authMiddleware(req, {}, (err) => { nextErr = err; resolve() })
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(scopeStartedBeforeFamilyResolved, true, 'loadUserWarehouseScope 应在 assertActiveFamily 未完成前并发发出')
  resolveFamily()
  await done
  assert.equal(nextErr, undefined)
  assert.deepEqual(req.user.warehouseIds, [1, 3])
})

test('requirePermission / requireAnyPermission 全角色经 loadRolePermissions 校验且超管仍按库权限放行', () => {
  let loadCalls = 0
  const auth = loadAuthModule({
    jsonwebtoken: {},
    './opLogger': (_req, _res, next) => next(),
    './loadRolePermissions': {
      loadRolePermissions: (req, _res, next) => {
        loadCalls += 1
        req.user.permissions = req.user.roleId === 1 ? ['*'] : ['sale.order.view']
        next()
      },
    },
    '../config/env': { env: { JWT_SECRET: 'test-secret' } },
    '../modules/auth/currentAuthUser': { getCurrentAuthUser: async () => ({}) },
    '../modules/auth/sessionFamilies': { assertActiveFamily: async () => {} },
    '../modules/auth/auth-audit.service': { recordAuthAudit: async () => {}, AUTH_AUDIT_EVENT: { PERMISSION_DENIED: 'PERMISSION_DENIED' } },
    '../utils/requestContext': { updateRequestContext: () => {} },
  })

  // 超管经 loadRolePermissions 查库后放行（满足岗位迁移零信任权限契约）
  let err = 'unset'
  auth.requirePermission('sale.order.create')({ user: { roleId: 1 } }, {}, (e) => { err = e })
  assert.equal(err, undefined)
  assert.equal(loadCalls, 1)

  err = 'unset'
  auth.requireAnyPermission(['sale.order.create', 'sale.order.view'])({ user: { roleId: 1 } }, {}, (e) => { err = e })
  assert.equal(err, undefined)
  assert.equal(loadCalls, 2)

  // 空权限数组即使超管也不得放行
  err = 'unset'
  auth.requireAnyPermission([])({ user: { roleId: 1 } }, {}, (e) => { err = e })
  assert.equal(err?.statusCode, 403)
  assert.equal(loadCalls, 3)

  // 普通角色仍每次加载权限并校验
  err = 'unset'
  auth.requirePermission('sale.order.view')({ user: { roleId: 2 } }, {}, (e) => { err = e })
  assert.equal(err, undefined)
  assert.equal(loadCalls, 4)

  err = 'unset'
  auth.requirePermission('sale.order.create')({ user: { roleId: 2 } }, {}, (e) => { err = e })
  assert.equal(err?.statusCode, 403)
  assert.equal(loadCalls, 5)
})

test('assistant.routes.js 仍显式挂载 loadRolePermissions 以保障小满运行时读取 req.user.permissions', () => {
  const src = fs.readFileSync(path.join(root, 'backend/src/modules/assistant/assistant.routes.js'), 'utf8')
  const loadIdx = src.indexOf('router.use(loadRolePermissions)')
  const permIdx = src.indexOf('router.use(requireAnyPermission([PERMISSIONS.ASSISTANT_USE, PERMISSIONS.KNOWLEDGE_MANAGE]))')
  assert.ok(loadIdx > 0 && permIdx > loadIdx, 'assistant.routes.js 必须在权限门之前挂载 loadRolePermissions')
})
