const { Router, json } = require('express')
const { authMiddleware, loadRolePermissions, requirePermission, requireAnyPermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBodyBudget } = require('../../middleware/apiIngress')
const { validatePositiveIntParam } = require('../../utils/route')
const AppError = require('../../utils/AppError')
const ctrl = require('./assistant.controller')

const router = Router()
const checkId = validatePositiveIntParam('id', '记录编号')
router.use(authMiddleware)
// 小满运行时会透传并校验 req.user.permissions 为数组（含超管），
// 因此显式保留每请求权限读取，不受 requirePermission 超管直通优化影响。
router.use(loadRolePermissions)
// 入口放行「使用小满」或「知识/经验治理」任一权限，具体路由再细化；
// 防止仅有 knowledge.manage 的知识管理员访问审核队列/全局经验/审计日志被 403 挡住。
router.use(requireAnyPermission([PERMISSIONS.ASSISTANT_USE, PERMISSIONS.KNOWLEDGE_MANAGE]))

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

// ─── 小满 2.0 自主 Agent 会话、流式推理与通用提案网关 ──────────────────────────
router.get('/health', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.health)
router.get('/models', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.models)
router.get('/me', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.me)
router.get('/stock-facts', requirePermission(PERMISSIONS.ASSISTANT_USE), requirePermission(PERMISSIONS.INVENTORY_VIEW), ctrl.stockFacts)
router.get('/capabilities', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.capabilities)
router.get('/tools', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.tools)

router.get('/sessions', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.listSessions)
router.post('/sessions', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.createSession)
router.get('/sessions/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.sessionDetail)
router.patch('/sessions/:id/title', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.renameSession)
router.delete('/sessions/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.deleteSession)
router.post('/sessions/:id/turns', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.turn)
router.post('/sessions/:id/turns/stream', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.turnStream)

router.post('/chat', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.chat)
router.post('/chat-stream', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.chatStream)

router.post('/proposals/batch-approve', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.batchApproveProposals)
router.post('/proposals/batch-approve-stream', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.batchApproveProposalsStream)
router.post('/proposals/:id/approve', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.approveProposal)
router.post('/proposals/:id/approve-stream', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.approveProposalStream)
router.post('/proposals/:id/reject', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.rejectProposal)
router.post('/proposals/:id/reject-stream', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.rejectProposalStream)
router.post('/proposals/:id/recover', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.recoverProposal)
router.get('/proposals/:id/purchase-prices', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.proposalPurchasePrices)
router.get('/proposals/:id/export', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.exportProposalDraft)

router.get('/audit-logs', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), ctrl.auditLogs)

// ─── 长期记忆（个人习惯）、单轮反馈与分级经验库 ─────────────────────────────────
router.get('/context', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.promptContext)
router.get('/memories', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.listMemories)
router.post('/memories', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.saveMemory)
router.put('/memories/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), checkId, ctrl.updateMemory)
router.delete('/memories/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), checkId, ctrl.deleteMemory)

router.post('/feedback', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.submitFeedback)
router.get('/feedback/queue', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), ctrl.feedbackQueue)
router.post('/feedback/:id/review', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), checkId, ctrl.reviewFeedback)

router.get('/experiences', ctrl.listExperiences)
router.post('/experiences', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), ctrl.createGlobalExperience)
router.patch('/experiences/:id/status', requireAnyPermission([PERMISSIONS.ASSISTANT_USE, PERMISSIONS.KNOWLEDGE_MANAGE]), checkId, ctrl.setExperienceStatus)
router.delete('/experiences/:id', requireAnyPermission([PERMISSIONS.ASSISTANT_USE, PERMISSIONS.KNOWLEDGE_MANAGE]), checkId, ctrl.deleteExperience)

// ─── 全公司共享往来对象习惯备注（客户 / 供应商 / 商品）与人工做单实时巡检 ──────────
router.get('/entity-notes', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.listEntityNotes)
router.post('/entity-notes', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.createEntityNote)
router.put('/entity-notes/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), checkId, ctrl.updateEntityNote)
router.delete('/entity-notes/:id', requirePermission(PERMISSIONS.ASSISTANT_USE), checkId, ctrl.deleteEntityNote)
router.post('/order-check', requirePermission(PERMISSIONS.ASSISTANT_USE), ctrl.orderCheck)

router.use((_req, _res, next) => next(new AppError('接口不存在', 404, 'NOT_FOUND')))

module.exports = router
