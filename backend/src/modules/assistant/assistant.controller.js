const { isDeepStrictEqual } = require('node:util')
const service = require('./assistant.service')
const { successResponse } = require('../../utils/response')
const AppError = require('../../utils/AppError')
const { PERMISSIONS } = require('../../constants/permissions')
const { buildExportFilename, buildDraftXlsxBuffer, buildDraftPdfBuffer } = require('./draft-export')
const { lifecycle } = require('../../utils/runtimeLifecycle')

function loadMemoryFeedbackService() {
  return require('./memory-feedback.service')
}
function loadEntityNotesService() {
  return require('./entity-notes.service')
}
function loadOrderCheckService() {
  return require('./order-check.service')
}

function actorFromReq(req) {
  const perms = Array.isArray(req.user.permissions) ? req.user.permissions : []
  const isSuper = Number(req.user.roleId) === 1
  return {
    id: Number(req.user.userId),
    name: req.user.realName || req.user.username || '',
    warehouseIds: req.user.warehouseIds ?? null,
    permissions: perms,
    isSuper,
    canManageGlobal: isSuper || perms.includes(PERMISSIONS.KNOWLEDGE_MANAGE),
  }
}

async function loadDocumentPrintTemplate(orderType, templateIdRaw) {
  const type = orderType === 'purchase' ? 2 : 1
  let printTemplatesService
  try {
    printTemplatesService = require('../print-templates/print-templates.service')
  } catch {
    if (templateIdRaw != null && String(templateIdRaw).trim() !== '') {
      throw new AppError('当前无法加载打印模板服务', 503, 'PRINT_TEMPLATE_UNAVAILABLE')
    }
    return null
  }
  if (templateIdRaw != null && String(templateIdRaw).trim() !== '') {
    const id = Number(templateIdRaw)
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new AppError('打印模板编号无效', 400, 'INVALID_TEMPLATE_ID')
    }
    const tpl = await printTemplatesService.findById(id)
    if (Number(tpl.type) !== type) {
      throw new AppError('所选打印模板类型与当前草稿单据类型不匹配', 400, 'PRINT_TEMPLATE_TYPE_MISMATCH')
    }
    return tpl
  }
  try {
    const templates = (await printTemplatesService.findAll({ type })).filter(t => !t.invalidReason)
    return templates.find(t => t.isDefault) || templates[0] || null
  } catch {
    return null
  }
}

function createSseBridge(res) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-store')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  if (typeof res.flushHeaders === 'function') res.flushHeaders()

  // Node 18+ 中 express.json() 读完 POST body 后 req 会立即触发 close，必须监听 res.on('close')。
  let closed = false
  const abortController = new AbortController()
  const onClose = () => {
    if (!res.writableEnded) {
      closed = true
      abortController.abort(new Error('CLIENT_DISCONNECTED'))
    }
  }
  res.on('close', onClose)
  if (!res.writableEnded && !res.destroyed) res.write(': ok\n\n')

  const heartbeatTimer = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return
    res.write(': ping\n\n')
  }, 15_000)

  // SSE 在发送首帧前已固定 HTTP 200。操作日志记录流的终态，单据结果仍以逐卡回执为准。
  let terminalStatus = null
  const writeEvent = (event, payload) => {
    if (terminalStatus != null || closed || res.writableEnded || res.destroyed) return
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
    if (event === 'done' || event === 'error') {
      const code = Number(payload?.status)
      terminalStatus = event === 'done' && payload?.success !== false
        ? 200
        : Number.isInteger(code) && code >= 400 && code < 600 ? code : 500
    }
  }

  let offDrain = () => {}
  const cleanup = () => {
    offDrain()
    clearInterval(heartbeatTimer)
    if (typeof res.off === 'function') res.off('close', onClose)
    if (!res.writableEnded && !res.destroyed) res.end()
  }

  // 订阅服务排空信号：发布重启时主动通知前端并中止 SSE 与下游工具调用，避免挂死 25s 被强杀
  offDrain = lifecycle.onDrain(() => {
    writeEvent('error', { status: 503, code: 'SERVER_RESTARTING', message: '系统正在升级重启，请稍后重试' })
    closed = true
    abortController.abort(new Error('SERVER_DRAINING'))
    cleanup()
  })

  return {
    signal: abortController.signal,
    writeEvent,
    cleanup,
    get terminalStatus() { return terminalStatus },
  }
}

function createAssistantController(activeService = service, {
  loadTemplate = loadDocumentPrintTemplate,
  loadLogo = () => require('../settings/settings.service').getLogoImage(),
  loadCompany = () => require('../settings/settings.service').getPrintCompanyInfo(),
} = {}) {
  const handle = (method, pathname) => async (req, res, next) => {
    try {
      const data = await activeService.dispatch(req, {
        method,
        pathname: typeof pathname === 'function' ? pathname(req) : pathname,
      })
      res.setHeader('Cache-Control', 'no-store')
      return successResponse(res, data)
    } catch (error) {
      return next(error)
    }
  }

  const handleStream = (method, pathname) => async (req, res) => {
    const sse = createSseBridge(res)
    try {
      const data = await activeService.dispatch(req, {
        method,
        pathname: typeof pathname === 'function' ? pathname(req) : pathname,
        emit: sse.writeEvent,
        signal: sse.signal,
      })
      sse.writeEvent('done', { success: true, data })
    } catch (error) {
      sse.writeEvent('error', {
        message: error?.message || '小满暂时连不上，请稍后重试。',
        status: Number(error?.statusCode || error?.status || 500),
        code: error?.code || 'ASSISTANT_ERROR',
        data: error?.data ?? null,
      })
    } finally {
      sse.cleanup()
      if (sse.terminalStatus != null) await req.completeStreamLog?.(sse.terminalStatus)
    }
  }

  const exportProposalDraft = async (req, res, next) => {
    try {
      const format = String(req.query.format || 'xlsx').trim().toLowerCase()
      if (!['xlsx', 'pdf'].includes(format)) {
        throw new AppError('导出格式仅支持 xlsx 或 pdf', 400, 'INVALID_EXPORT_FORMAT')
      }
      const readDraft = () => activeService.dispatch(req, {
        method: 'GET',
        pathname: `/proposals/${encodeURIComponent(req.params.id)}/export-data`,
      })
      const model = await readDraft()
      const template = await loadTemplate(model.orderType, req.query.templateId)
      const filename = buildExportFilename(model, template)
      const encodedName = encodeURIComponent(filename)
      const buffer = format === 'pdf'
        ? await buildDraftPdfBuffer(model, template, loadLogo, loadCompany)
        : await buildDraftXlsxBuffer(model, template, loadLogo, loadCompany)
      // 模板、图片和文件渲染可能耗时，发送任何响应头之前再次按当前权限读取相同版本。
      if (!isDeepStrictEqual(model, await readDraft())) {
        throw new AppError('草稿或办理结果已变化，请刷新后重新导出。', 409, 'PREVIEW_REVISION_CONFLICT')
      }
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', format === 'pdf'
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodedName}.${format}`)
      return res.send(buffer)
    } catch (error) {
      return next(error)
    }
  }

  // ─── 个人记忆、反馈与经验库（保持不变）────────────────────────────────────
  const listMemories = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadMemoryFeedbackService().listUserMemories(a.id, a.warehouseIds), '查询成功')
    } catch (e) { return next(e) }
  }
  const saveMemory = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadMemoryFeedbackService().saveUserMemory(a.id, a.warehouseIds, req.body || {}), '已记住该习惯', 201)
    } catch (e) { return next(e) }
  }
  const updateMemory = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadMemoryFeedbackService().updateUserMemory(a.id, a.warehouseIds, Number(req.params.id), req.body || {}), '已更新习惯')
    } catch (e) { return next(e) }
  }
  const deleteMemory = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadMemoryFeedbackService().deleteUserMemory(a.id, Number(req.params.id)), '已删除习惯')
    } catch (e) { return next(e) }
  }
  const submitFeedback = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadMemoryFeedbackService().submitFeedback(a, req.body || {}), '感谢反馈', 201)
    } catch (e) { return next(e) }
  }
  const feedbackQueue = async (req, res, next) => {
    try {
      return successResponse(res, await loadMemoryFeedbackService().listFeedbackQueue({
        status: req.query.status || 'pending',
        rating: req.query.rating || 'down',
        limit: req.query.limit,
      }), '查询成功')
    } catch (e) { return next(e) }
  }
  const reviewFeedback = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadMemoryFeedbackService().reviewFeedback(Number(req.params.id), req.body || {}, a), '审核完成')
    } catch (e) { return next(e) }
  }
  const listExperiences = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadMemoryFeedbackService().listExperiences(a.id, { includeGlobal: a.canManageGlobal }), '查询成功')
    } catch (e) { return next(e) }
  }
  const createGlobalExperience = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadMemoryFeedbackService().createGlobalExperience(req.body || {}, a), '已添加全局经验', 201)
    } catch (e) { return next(e) }
  }
  const setExperienceStatus = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadMemoryFeedbackService().setExperienceStatus(Number(req.params.id), req.body?.status, a, a.canManageGlobal), '状态已更新')
    } catch (e) { return next(e) }
  }
  const deleteExperience = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadMemoryFeedbackService().deleteExperience(Number(req.params.id), a, a.canManageGlobal), '已删除经验')
    } catch (e) { return next(e) }
  }
  const promptContext = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      res.setHeader('Cache-Control', 'no-store')
      return successResponse(res, await loadMemoryFeedbackService().loadPromptContextForActor(a.id, a.warehouseIds, req.query.q || ''), '查询成功')
    } catch (e) { return next(e) }
  }
  const listEntityNotes = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadEntityNotesService().listEntityNotes({
        entityType: req.query.entityType || undefined,
        entityId: req.query.entityId || undefined,
        keyword: req.query.keyword || undefined,
        includeDisabled: req.query.includeDisabled !== '0',
      }, a), '查询成功')
    } catch (e) { return next(e) }
  }
  const createEntityNote = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadEntityNotesService().createEntityNote(req.body || {}, a), '已保存往来习惯备注', 201)
    } catch (e) { return next(e) }
  }
  const updateEntityNote = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadEntityNotesService().updateEntityNote(Number(req.params.id), req.body || {}, a), '已更新往来习惯备注')
    } catch (e) { return next(e) }
  }
  const deleteEntityNote = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      return successResponse(res, await loadEntityNotesService().deleteEntityNote(Number(req.params.id), a), '已删除往来习惯备注')
    } catch (e) { return next(e) }
  }
  const orderCheck = async (req, res, next) => {
    try {
      const a = actorFromReq(req)
      res.setHeader('Cache-Control', 'no-store')
      return successResponse(res, await loadOrderCheckService().checkOrderAgainstHabits(req.body || {}, a), '巡检完成')
    } catch (e) { return next(e) }
  }

  return {
    async stockFacts(req, res, next) {
      try {
        res.setHeader('Cache-Control', 'no-store')
        const { readStockFacts } = require('./stock-facts')
        return successResponse(res, await readStockFacts(req.query, actorFromReq(req)), '查询成功')
      } catch (err) { return next(err) }
    },
    health: handle('GET', '/health'),
    models: handle('GET', '/models'),
    me: handle('GET', '/me'),
    capabilities: handle('GET', '/capabilities'),
    tools: handle('GET', '/tools'),
    listSessions: handle('GET', '/sessions'),
    createSession: handle('POST', '/sessions'),
    sessionDetail: handle('GET', req => `/sessions/${encodeURIComponent(req.params.id)}`),
    renameSession: handle('PATCH', req => `/sessions/${encodeURIComponent(req.params.id)}/title`),
    deleteSession: handle('DELETE', req => `/sessions/${encodeURIComponent(req.params.id)}`),
    chat: handle('POST', '/chat'),
    chatStream: handleStream('POST', '/chat'),
    turn: handle('POST', req => `/sessions/${encodeURIComponent(req.params.id)}/turns`),
    turnStream: handleStream('POST', req => `/sessions/${encodeURIComponent(req.params.id)}/turns`),
    approveProposal: handle('POST', req => `/proposals/${encodeURIComponent(req.params.id)}/approve`),
    approveProposalStream: handleStream('POST', req => `/proposals/${encodeURIComponent(req.params.id)}/approve`),
    batchApproveProposals: handle('POST', '/proposals/batch-approve'),
    batchApproveProposalsStream: handleStream('POST', '/proposals/batch-approve'),
    rejectProposal: handle('POST', req => `/proposals/${encodeURIComponent(req.params.id)}/reject`),
    rejectProposalStream: handleStream('POST', req => `/proposals/${encodeURIComponent(req.params.id)}/reject`),
    proposalPurchasePrices: handle('GET', req => `/proposals/${encodeURIComponent(req.params.id)}/purchase-prices`),
    recoverProposal: handle('POST', req => `/proposals/${encodeURIComponent(req.params.id)}/recover`),
    exportProposalDraft,
    auditLogs: handle('GET', '/audit-logs'),
    listMemories, saveMemory, updateMemory, deleteMemory,
    submitFeedback, feedbackQueue, reviewFeedback,
    listExperiences, createGlobalExperience, setExperienceStatus, deleteExperience,
    promptContext,
    listEntityNotes, createEntityNote, updateEntityNote, deleteEntityNote, orderCheck,
  }
}

module.exports = { ...createAssistantController(), createAssistantController }
