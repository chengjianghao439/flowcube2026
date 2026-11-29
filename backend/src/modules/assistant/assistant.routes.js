const { Router, json } = require('express')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { loadRolePermissions } = require('../../middleware/loadRolePermissions')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBodyBudget } = require('../../middleware/apiIngress')
const { validatePositiveIntParam } = require('../../utils/route')
const AppError = require('../../utils/AppError')
const ctrl = require('./assistant.controller')

const router = Router()
const checkId = validatePositiveIntParam('id', '记录编号')
router.use(authMiddleware)
// 小满运行时（assistant.service / agent）会透传并校验 req.user.permissions 为数组（含超管），
// 因此显式保留每请求权限读取，不受 requirePermission 超管直通优化影响。
router.use(loadRolePermissions)
router.use(requirePermission(PERMISSIONS.ASSISTANT_USE))
// 此模块在全局大正文解析前挂载：先当前身份/权限，再有界 JSON；不自建 CORS 或限流。
router.use((req, _res, next) => {
  if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
    if (Number(req.headers['content-length']) > 32768) return next(new AppError('输入内容过长，请缩短后重试', 413, 'PAYLOAD_TOO_LARGE'))
    const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']
    if (hasBody && !req.is('application/json')) return next(new AppError('请求内容须为 JSON', 415, 'UNSUPPORTED_MEDIA_TYPE'))
    if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') return next(new AppError('不接受压缩请求正文', 415, 'UNSUPPORTED_CONTENT_ENCODING'))
  }
  next()
})
router.use(json({ limit: 32768, strict: true, inflate: false }))
router.use(validateBodyBudget)

router.get('/health', ctrl.health)
router.get('/me', ctrl.me)
router.get('/tools', ctrl.tools)
router.get('/tasks', ctrl.list)
router.delete('/tasks/completed', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.clearCompleted)
router.get('/tasks/:id', ctrl.detail)
router.delete('/tasks/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.remove)
router.get('/tasks/:id/export', ctrl.exportDraft)
router.post('/chat', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.chat)
router.post('/chat-stream', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.chatStream)
router.post('/tasks/:id/confirm', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.confirm)
router.post('/tasks/:id/cancel', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.cancelDraft)
router.post('/tasks/:id/resume', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.resume)
router.post('/tasks/:id/sale-draft', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.saleDraft)

// 长期记忆（个人习惯）、单轮反馈与分级经验库
router.get('/context', ctrl.promptContext)
router.get('/memories', ctrl.listMemories)
router.post('/memories', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.saveMemory)
router.put('/memories/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), checkId, ctrl.updateMemory)
router.delete('/memories/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), checkId, ctrl.deleteMemory)

router.post('/feedback', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.submitFeedback)
router.get('/feedback/queue', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), ctrl.feedbackQueue)
router.post('/feedback/:id/review', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), checkId, ctrl.reviewFeedback)

router.get('/experiences', ctrl.listExperiences)
router.post('/experiences', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), ctrl.createGlobalExperience)
router.patch('/experiences/:id/status', requirePermission(PERMISSIONS.ASSISTANT_USE), checkId, ctrl.setExperienceStatus)
router.delete('/experiences/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), checkId, ctrl.deleteExperience)

// 全公司共享往来对象习惯备注（客户 / 供应商 / 商品）与人工做单实时巡检
router.get('/entity-notes', ctrl.listEntityNotes)
router.post('/entity-notes', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.createEntityNote)
router.put('/entity-notes/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), checkId, ctrl.updateEntityNote)
router.delete('/entity-notes/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), checkId, ctrl.deleteEntityNote)
router.post('/order-check', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.orderCheck)

router.use((_req, _res, next) => next(new AppError('接口不存在', 404, 'NOT_FOUND')))

module.exports = router
