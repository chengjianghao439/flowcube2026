'use strict'

const { Router } = require('express')
const multer = require('multer')
const { z } = require('zod')
const ctrl = require('./knowledge.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')
const AppError = require('../../utils/AppError')
const { ALLOWED_EXTS, detectExtension } = require('./knowledge.parser')

const router = Router()
const checkId = validatePositiveIntParam('id', '知识文档编号')
const checkAliasId = validatePositiveIntParam('id', '别名编号')

const uploadDoc = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fields: 12, fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = detectExtension(file.originalname)
    if (ALLOWED_EXTS.has(ext)) cb(null, true)
    else cb(new AppError('仅支持上传 PDF、Word(.docx)、Excel(.xlsx)、CSV、Markdown(.md) 或文本(.txt) 文件', 400, 'KB_FILE_TYPE_INVALID'))
  },
})

const uploadImport = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fields: 0, fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = detectExtension(file.originalname)
    if (['xlsx', 'csv'].includes(ext)) cb(null, true)
    else cb(new AppError('按分类导入仅支持 Excel(.xlsx) 或 CSV 文件', 400, 'KB_IMPORT_FILE_INVALID'))
  },
})

// 知识库文件解析在 1024m 容器内执行，限制同时解析并发上限为 2，防止并发大文件触发 OOM
const KB_PARSE_MAX_CONCURRENT = 2
let kbParseActive = 0
function knowledgeParseAdmission(_req, res, next) {
  if (kbParseActive >= KB_PARSE_MAX_CONCURRENT) {
    return next(new AppError('当前正在解析其他知识文档，请稍后再试', 429, 'KB_PARSE_BUSY'))
  }
  kbParseActive += 1
  let released = false
  const release = () => {
    if (released) return
    released = true
    kbParseActive = Math.max(0, kbParseActive - 1)
  }
  res.once('finish', release)
  res.once('close', release)
  return next()
}

const createMarkdownSchema = z.object({
  title: z.string().trim().min(1, '请填写知识标题').max(200),
  docType: z.enum(['product_knowledge', 'business_rule', 'sop']).default('product_knowledge'),
  scopeType: z.enum(['category', 'global']).default('category'),
  categoryIds: z.array(z.number().int().positive()).max(50).optional().default([]),
  summary: z.string().max(500).optional().default(''),
  rawMarkdown: z.string().trim().min(1, '请填写知识正文').max(500000),
  tags: z.array(z.string().max(30)).max(15).optional().default([]),
})

const updateSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  docType: z.enum(['product_knowledge', 'business_rule', 'sop']).optional(),
  scopeType: z.enum(['category', 'global']).optional(),
  categoryIds: z.array(z.number().int().positive()).max(50).optional(),
  summary: z.string().max(500).optional(),
  rawMarkdown: z.string().trim().min(1).max(500000).optional(),
  tags: z.array(z.string().max(30)).max(15).optional(),
  isActive: z.boolean().optional(),
})

const statusSchema = z.object({ isActive: z.boolean() })

const aliasSchema = z.object({
  aliasTerm: z.string().trim().min(1, '请填写行业简称/别称').max(120),
  canonicalTerm: z.string().trim().min(1, '请填写标准术语').max(150),
  categoryId: z.number().int().positive().nullable().optional(),
  documentId: z.number().int().positive().nullable().optional(),
  notes: z.string().max(300).optional().default(''),
})

router.use(authMiddleware)

// 只读检索与浏览
router.get('/', requirePermission(PERMISSIONS.KNOWLEDGE_VIEW), ctrl.list)
router.get('/search', requirePermission(PERMISSIONS.KNOWLEDGE_VIEW), ctrl.search)
router.get('/template', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), ctrl.downloadTemplate)
router.get('/aliases', requirePermission(PERMISSIONS.KNOWLEDGE_VIEW), ctrl.listAliases)
router.get('/:id', requirePermission(PERMISSIONS.KNOWLEDGE_VIEW), checkId, ctrl.detail)

// 知识库维护与导入
router.post('/', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), validateBody(createMarkdownSchema), ctrl.createMarkdown)
router.post('/upload', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), knowledgeParseAdmission, uploadDoc.single('file'), ctrl.uploadFile)
router.post('/import-categories', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), knowledgeParseAdmission, uploadImport.single('file'), ctrl.importCategories)
router.put('/:id', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), checkId, validateBody(updateSchema), ctrl.update)
router.patch('/:id/status', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), checkId, validateBody(statusSchema), ctrl.setStatus)
router.delete('/:id', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), checkId, ctrl.remove)
router.post('/aliases', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), validateBody(aliasSchema), ctrl.createAlias)
router.delete('/aliases/:id', requirePermission(PERMISSIONS.KNOWLEDGE_MANAGE), checkAliasId, ctrl.deleteAlias)

module.exports = router
