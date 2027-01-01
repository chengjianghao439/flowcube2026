const path = require('node:path')
const { existsSync } = require('node:fs')
const { pathToFileURL } = require('node:url')
const AppError = require('../../utils/AppError')
const { createMysqlSessionStore } = require('./session-store.mysql')

const sourceRuntime = path.resolve(__dirname, '../../../../agent/src/runtime.js')
const packagedRuntime = '/opt/flowcube-agent/src/runtime.js'

// 仅允许仓库源码与镜像内的固定路径，不接受请求或环境指定模块地址。
function loadRuntimeModule() {
  return import(pathToFileURL(existsSync(sourceRuntime) ? sourceRuntime : packagedRuntime).href)
}

function resolveCompanyId(req) {
  const raw = Number(req?.headers?.['x-company-id'])
  return Number.isInteger(raw) && raw > 0 ? raw : 1
}

function currentActor(req) {
  const user = req.user
  if (!Number.isSafeInteger(Number(user?.userId)) || Number(user.userId) <= 0 || !user.username
    || !Array.isArray(user.permissions)
    || !(user.warehouseIds === null || (Array.isArray(user.warehouseIds) && user.warehouseIds.every(id => Number.isSafeInteger(Number(id)) && Number(id) > 0)))) {
    throw new AppError('登录身份或当前授权不完整，请重新登录', 401, 'AUTH_SESSION_INVALID')
  }
  return {
    id: Number(user.userId),
    username: user.username,
    realName: user.realName,
    roleId: Number(user.roleId),
    roleName: user.roleName,
    companyId: resolveCompanyId(req),
    permissions: [...user.permissions],
    warehouseIds: user.warehouseIds === null ? null : user.warehouseIds.map(Number),
    unrestrictedWarehouseScope: user.warehouseIds === null,
    isSuper: Number(user.roleId) === 1,
  }
}

// 提案可能在预检、回执核对或模型续跑期间跨越权限变更。仅复核已认证请求的原账号、登录族和账套。
async function refreshProposalActor(original, { tokenVersion, familyId, exp }) {
  const { getCurrentAuthUser } = require('../auth/currentAuthUser')
  const { assertActiveFamily } = require('../auth/sessionFamilies')
  const { loadUserWarehouseScope } = require('../../utils/warehouseScope')
  const { loadRolePermissions } = require('../../middleware/loadRolePermissions')
  const { PERMISSIONS } = require('../../constants/permissions')
  try {
    const user = await getCurrentAuthUser(original.id)
    const roleId = Number(user.role_id)
    if (Number(user.id) !== original.id || !Number.isSafeInteger(roleId) || roleId < 1
      || Number(user.token_version || 0) !== tokenVersion || !Number.isFinite(exp)) {
      throw new AppError('登录已失效', 401, 'AUTH_SESSION_INVALID')
    }
    if (Date.now() >= exp * 1000) throw new AppError('登录已过期', 401, 'AUTH_TOKEN_EXPIRED')
    // loadRolePermissions 按请求对象缓存结果。新对象可重读当前岗位权限，又不改变原操作日志的身份。
    const check = { user: { roleId, roleCode: user.role_code } }
    const [, scope] = await Promise.all([
      assertActiveFamily(original.id, familyId),
      loadUserWarehouseScope(original.id, roleId),
      new Promise((resolve, reject) => loadRolePermissions(check, null, err => err ? reject(err) : resolve())),
    ])
    const current = currentActor({
      user: {
        ...check.user, userId: user.id, username: user.username, realName: user.real_name,
        roleName: user.role_name, warehouseIds: scope,
      },
      headers: { 'x-company-id': original.companyId },
    })
    if (!current.isSuper && !current.permissions.includes(PERMISSIONS.ASSISTANT_USE)) {
      throw new AppError('小满使用权限已变化', 403, 'PERMISSION_DENIED')
    }
    // 本次只采纳权限收窄。新授予的权限从下一次请求生效。
    if (original.isSuper) return current
    if (current.isSuper) return original
    const warehouseIds = original.warehouseIds === null ? current.warehouseIds
      : original.warehouseIds.filter(id => current.warehouseIds === null || current.warehouseIds.includes(id))
    return {
      ...current, warehouseIds, unrestrictedWarehouseScope: warehouseIds === null,
      permissions: original.permissions.filter(code => current.permissions.includes(code)),
    }
  } catch (error) {
    const denied = error instanceof AppError && [401, 403].includes(error.statusCode)
    throw new AppError('暂时无法按当前授权返回明细。请通过原确认卡核对结果，切勿重复办理。',
      denied ? error.statusCode : 503, denied ? error.code : 'ASSISTANT_ACCESS_RECHECK_FAILED')
  }
}

function createAssistantService({ loadRuntime = loadRuntimeModule, storeFactory = createMysqlSessionStore } = {}) {
  let pending
  async function runtime() {
    if (!pending) {
      pending = Promise.resolve()
        .then(loadRuntime)
        .then(module => {
          const store = storeFactory()
          return { module, runtime: module.createAgentRuntime({ store }) }
        })
        .catch(error => {
          pending = null
          throw error
        })
    }
    return pending
  }

  return {
    // 只计算授权预览。没有用户凭据、业务客户端或工具执行入口。
    async previewCapabilities({ permissions, isSuper }) {
      const { runtime: active } = await runtime()
      const enabled = isSuper || permissions.includes('assistant.use')
      const capabilities = active.registry.getCapabilitiesForActor({ permissions, isSuper })
      if (enabled) return capabilities
      return { ...capabilities, allowedCount: 0, purchasePrice: false, items: capabilities.items.map(item => ({
        ...item, allowed: false, actions: [], missingPermissions: ['assistant.use'],
      })) }
    },
    async dispatch(req, { method, pathname, emit, signal }) {
      try {
        const actor = currentActor(req)
        const { tokenVersion, familyId, exp } = req.user
        const port = Number(req.socket?.localPort)
        if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('本机监听端口不可用')
        const { module, runtime: active } = await runtime()
        const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
        if (!token) throw new AppError('请先登录极序 Flow', 401, 'AUTH_TOKEN_MISSING')
        const client = new module.FlowClient(`http://127.0.0.1:${port}`, token, {
          clientId: req.headers['x-client-id'],
          companyId: actor.companyId,
          signal,
        })
        const refreshActor = () => refreshProposalActor(actor, { tokenVersion, familyId, exp })
        return await active.dispatch({
          method,
          pathname,
          query: req.query || {},
          body: req.body || {},
          actor,
          refreshActor,
          refreshReadActor: refreshActor,
          client,
          emit,
          signal,
        })
      } catch (error) {
        if (error instanceof AppError) throw error
        if (error?.name === 'AbortError') throw new AppError('已取消当前请求', 499, 'REQUEST_ABORTED')
        if (error?.status >= 400 && error?.status < 500) {
          throw new AppError(error.message, error.status, error.code || 'ASSISTANT_REQUEST_REJECTED', error.proposal ? { proposal: error.proposal } : undefined)
        }
        if (['MODEL_NOT_CONFIGURED', 'MODEL_CATALOG_UNAVAILABLE', 'MODEL_UPSTREAM_ERROR', 'MODEL_INCOMPLETE', 'MODEL_EMPTY_RESPONSE', 'MODEL_INVALID_RESPONSE'].includes(error?.code)) {
          throw new AppError(error.message, 503, error.code)
        }
        throw new AppError('小满暂时连不上，请稍后重试；未重新提交业务操作。', 503, 'ASSISTANT_UNAVAILABLE')
      }
    },
  }
}

module.exports = { ...createAssistantService(), createAssistantService }
