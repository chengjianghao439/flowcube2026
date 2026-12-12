const { Router } = require('express')
const { z } = require('zod')
const { successResponse } = require('../../utils/response')
const { asyncRoute, validateBody } = require('../../utils/route')
const { authMiddleware } = require('../../middleware/auth')
const { loginLimiter } = require('../../middleware/apiIngress')
const { pdaSessionRequired } = require('../../middleware/pdaSession')
const { pdaOnly } = require('../../middleware/pdaOnly')
const pdaSessions = require('./pda.sessions.service')
const todoCounts = require('./todo-counts.service')
const { loadRolePermissions } = require('../../middleware/loadRolePermissions')
const ctrl = require('./pda.controller')
const router = Router()

const createSessionSchema = z.object({
  device_code:   z.string().min(1).max(64),
  device_secret: z.string().min(1).max(255),
  warehouse_id: z.number({ error: '请选择有效的作业仓库' }).int().positive().optional(),
})

/**
 * POST /api/pda/sessions
 * 第一阶段设备会话能力：要求用户已登录，但不影响既有 PDA 作业路径。
 */
router.post('/sessions', authMiddleware, loginLimiter, validateBody(createSessionSchema), asyncRoute(async (req, res) => {
  const data = await pdaSessions.createSession({
    deviceCode: req.body.device_code,
    deviceSecret: req.body.device_secret,
    userId: req.user.userId,
    warehouseIds: req.user.warehouseIds ?? null,
    warehouseId: req.body.warehouse_id,
  })
  return successResponse(res, {
    session_token: data.sessionToken,
    scopes: data.scopes,
    expires_at: data.expiresAt,
    warehouse_id: data.warehouseId,
    warehouse_name: data.warehouseName ?? null,
    warehouse_options: data.warehouseOptions,
  }, 'PDA 设备会话已创建')
}))

/**
 * POST /api/pda/sessions/renew
 * 心跳续期（2026-08-21 审计修复）：PDA 活跃使用期间定期换新票据，延长有效期。
 * 需携带现有会话票据（X-PDA-Session 头），由 pdaSessionRequired 校验有效性。
 */
router.post('/sessions/renew', authMiddleware, pdaSessionRequired(), asyncRoute(async (req, res) => {
  const data = await pdaSessions.renewSession({
    sessionToken: req.headers['x-pda-session'],
    warehouseIds: req.user.warehouseIds,
  })
  return successResponse(res, {
    session_token: data.sessionToken,
    scopes: data.scopes,
    expires_at: data.expiresAt,
    warehouse_id: data.warehouseId,
    warehouse_name: data.warehouseName ?? null,
  }, 'PDA 设备会话已续期')
}))

/**
 * GET /api/pda/version
 * 返回当前最新 APK 版本信息（无需登录，PDA 启动时静默检查）
 */
router.get('/version', asyncRoute(ctrl.getVersion))

/**
 * GET /api/pda/download
 * 下载最新 APK 文件（支持 Range 断点续传）
 */
router.get('/download', asyncRoute(ctrl.download))

/**
 * GET /api/pda/todo-counts
 * PDA 工作台「作业待办通知」：按设备绑定仓库统计各作业待办数。
 * 需要有效 PDA 设备会话；仅 PDA 客户端可调。
 */
router.get('/todo-counts',
  authMiddleware,
  loadRolePermissions,
  pdaSessionRequired(),
  pdaOnly,
  asyncRoute(async (req, res) => {
    const counts = await todoCounts.getTodoCounts(req.pda?.warehouseId ?? null, req.user?.warehouseIds ?? null, req.user)
    return successResponse(res, counts, '操作成功')
  }),
)

module.exports = router
