const { pool } = require('../config/db')
const AppError = require('../utils/AppError')
const logger = require('../utils/logger')
const { diagnosticPath } = require('../utils/diagnosticPath')
const { hashToken, normalizeScopes } = require('../modules/pda/pda.sessions.service')

const LAST_SEEN_THROTTLE_MS = 30_000
const lastSeenWriteAt = new Map()

/**
 * PDA 设备会话校验（强制）。
 *
 * 每台 PDA 必须先在 ERP「系统 → PDA 设备」登记、再扫码绑定，之后所有作业请求都要带
 * 有效的 X-PDA-Session 票据。没票据、票据过期、票据被吊销、设备被停用，一律 403。
 *
 * 校验通过后把设备身份挂到 req.pda，业务层据此做跨仓拦截：
 * 绑了 A 仓的机器扫 B 仓的单据会被直接拒绝（见 inbound-tasks 的 pdaWarehouseId 校验）。
 *
 * 历史：这里曾经有一个观察模式（无票据放行）和 env.PDA_SESSION_REQUIRED 开关，
 * 用于让存量 PDA 平滑过渡。系统尚未投产、不存在存量设备，因此直接写死为强制，
 * 少一个开关就少一处「以为开了其实没开」的隐患。
 */

function getRouteMeta(req) {
  return {
    method: req.method,
    route: diagnosticPath(req),
    userId: req.user?.userId ?? null,
  }
}

function denySession(req, next, reason, message) {
  logger.warn(
    'PDA device session denied',
    {
      ...getRouteMeta(req),
      hasPdaSession: !!String(req.headers['x-pda-session'] || '').trim(),
      reason,
    },
    'PDASession',
  )
  return next(new AppError(message, 403, 'PDA_SESSION_REQUIRED'))
}

async function loadPdaSession(token) {
  const tokenHash = hashToken(token)
  const [[row]] = await pool.query(
    `SELECT
        s.id AS session_id,
        s.device_id,
        s.user_id,
        s.scopes,
        s.warehouse_id AS session_warehouse_id,
        s.expires_at,
        s.revoked_at,
        d.device_code,
        d.warehouse_id AS device_warehouse_id,
        d.status AS device_status,
        w.id AS active_warehouse_id
     FROM pda_device_sessions s
     INNER JOIN pda_devices d ON d.id = s.device_id AND d.deleted_at IS NULL
     LEFT JOIN inventory_warehouses w ON w.id = s.warehouse_id AND w.deleted_at IS NULL AND w.is_active = 1
     WHERE s.session_token_hash = ?
     LIMIT 1`,
    [tokenHash],
  )
  return row || null
}

function buildPdaContext(row) {
  return {
    userId: Number(row.user_id),
    deviceId: Number(row.device_id),
    deviceCode: row.device_code,
    warehouseId: Number(row.session_warehouse_id),
    scopes: normalizeScopes(row.scopes),
    sessionId: Number(row.session_id),
  }
}

function pdaSessionRequired() {
  return async (req, res, next) => {
    const token = String(req.headers['x-pda-session'] || '').trim()
    req.pda = null
    if (!token) {
      return denySession(req, next, 'missing_session', '该 PDA 未绑定设备，请先在「设备绑定」中扫码绑定后再作业')
    }

    let row
    try {
      row = await loadPdaSession(token)
    } catch (error) {
      // 查询本身失败（数据库抖动等）不能当成「票据有效」放行——设备身份是访问控制的一环，
      // 查不到就必须拒绝，让现场重试，而不是放一个身份不明的请求进业务层
      logger.error(
        'PDA device session lookup failed',
        { ...getRouteMeta(req), error: error?.message || String(error) },
        'PDASession',
      )
      return next(new AppError('设备登录状态校验失败，请重新登录', 503, 'PDA_SESSION_CHECK_FAILED'))
    }

    if (!row) {
      return denySession(req, next, 'session_not_found', '设备会话无效，请重新登录以重建设备会话')
    }
    if (!Number.isSafeInteger(Number(req.user?.userId)) || Number(req.user.userId) <= 0 ||
        Number(row.user_id) !== Number(req.user.userId)) {
      return denySession(req, next, 'user_mismatch', '设备登录信息与当前账号不一致，请重新登录')
    }
    if (row.revoked_at) {
      return denySession(req, next, 'session_revoked', '该设备会话已被管理员吊销，请联系管理员')
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      return denySession(req, next, 'session_expired', '设备会话已过期，请重新登录以重建设备会话')
    }
    if (String(row.device_status) !== 'active') {
      return denySession(req, next, 'device_not_active', '该 PDA 设备已被停用，请联系管理员')
    }

    if (row.device_warehouse_id != null && Number(row.session_warehouse_id) !== Number(row.device_warehouse_id)) {
      return denySession(req, next, 'warehouse_changed', '该设备仓库已变更，请重新绑定')
    }

    req.pda = buildPdaContext(row)
    if (!Number.isSafeInteger(Number(req.pda.warehouseId)) || Number(req.pda.warehouseId) <= 0) {
      logger.warn('PDA device unbound warehouse denied', { ...getRouteMeta(req), deviceCode: req.pda.deviceCode }, 'PDASession')
      return next(new AppError('请先在 PDA 上选择作业仓库', 403, 'PDA_DEVICE_WAREHOUSE_REQUIRED'))
    }
    if (row.device_warehouse_id == null && (row.active_warehouse_id == null
      || (Array.isArray(req.user.warehouseIds) && !req.user.warehouseIds.map(Number).includes(req.pda.warehouseId)))) {
      return denySession(req, next, 'warehouse_unavailable', '当前作业仓库已停用或不在账号范围内，请重新选仓')
    }
    const nowMs = Date.now()
    const throttleKey = `${req.pda.sessionId}:${req.pda.deviceId}`
    const prevSeenMs = lastSeenWriteAt.get(throttleKey) || 0
    if (nowMs - prevSeenMs >= LAST_SEEN_THROTTLE_MS) {
      if (lastSeenWriteAt.size > 1000) lastSeenWriteAt.clear()
      lastSeenWriteAt.set(throttleKey, nowMs)
      try {
        await Promise.all([
          pool.query('UPDATE pda_device_sessions SET last_seen_at = NOW() WHERE id = ?', [req.pda.sessionId]),
          pool.query('UPDATE pda_devices SET last_seen_at = NOW() WHERE id = ?', [req.pda.deviceId]),
        ])
      } catch (seenError) {
        // last_seen 只是「最后在线」展示用，写失败不影响这次作业的合法性，记日志即可
        logger.warn(
          'PDA device last_seen update failed',
          { ...getRouteMeta(req), sessionId: req.pda.sessionId, error: seenError?.message || String(seenError) },
          'PDASession',
        )
      }
    }
    logger.info(
      'PDA device session accepted',
      { ...getRouteMeta(req), deviceCode: req.pda.deviceCode, warehouseId: req.pda.warehouseId },
      'PDASession',
    )
    return next()
  }
}

/** 双端共享接口。PDA 登录身份随令牌刷新保留，请求头只能增加校验，不能取消它。 */
function pdaSessionOptional() {
  // 复用既有闸，避免在这里复制出第二套会话校验
  const required = pdaSessionRequired()
  return (req, res, next) => {
    const hasPdaMarker = req.user?.clientType === 'pda'
      || String(req.headers['x-client'] || '').trim().toLowerCase() === 'pda'
    const hasSessionToken = String(req.headers['x-pda-session'] || '').trim().length > 0
    if (hasPdaMarker || hasSessionToken) return required(req, res, next)
    req.pda = null
    return next()
  }
}

module.exports = {
  pdaSessionRequired,
  pdaSessionOptional,
}
