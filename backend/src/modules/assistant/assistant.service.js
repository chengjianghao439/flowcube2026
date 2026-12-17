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
    async dispatch(req, { method, pathname, emit, signal }) {
      try {
        const actor = currentActor(req)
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
        return await active.dispatch({
          method,
          pathname,
          query: req.query || {},
          body: req.body || {},
          actor,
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
        if (['MODEL_NOT_CONFIGURED', 'MODEL_UPSTREAM_ERROR', 'MODEL_INCOMPLETE', 'MODEL_EMPTY_RESPONSE', 'MODEL_INVALID_RESPONSE'].includes(error?.code)) {
          throw new AppError(error.message, 503, error.code)
        }
        throw new AppError('小满暂时连不上，请稍后重试；未重新提交业务操作。', 503, 'ASSISTANT_UNAVAILABLE')
      }
    },
  }
}

module.exports = { ...createAssistantService(), createAssistantService }
