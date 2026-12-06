'use strict'

const svc = require('./knowledge.service')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')
const { PERMISSIONS } = require('../../constants/permissions')

function parseJsonArrayField(raw) {
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return parsed
    } catch {
      return raw.split(/[,，]+/).map(s => s.trim()).filter(Boolean)
    }
  }
  return []
}

const list = async (req, res, next) => {
  try {
    const data = await svc.listDocuments({
      docType: req.query.docType || undefined,
      scopeType: req.query.scopeType || undefined,
      categoryId: req.query.categoryId || undefined,
      includeInherited: req.query.includeInherited !== 'false',
      keyword: req.query.keyword || '',
      isActive: req.query.isActive,
      page: req.query.page,
      pageSize: req.query.pageSize,
    })
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}

const detail = async (req, res, next) => {
  try {
    return successResponse(res, await svc.getDocumentDetail(Number(req.params.id)), '查询成功')
  } catch (e) { next(e) }
}

const createMarkdown = async (req, res, next) => {
  try {
    const op = getOperatorFromRequest(req)
    const data = await svc.createMarkdownDocument(req.body, op)
    return successResponse(res, data, '创建成功', 201)
  } catch (e) { next(e) }
}

const uploadFile = async (req, res, next) => {
  const ac = new AbortController()
  const onClose = () => { if (!res.writableEnded) ac.abort() }
  res.once('close', onClose)
  try {
    const op = getOperatorFromRequest(req)
    const data = await svc.uploadDocumentFile({
      file: req.file,
      title: req.body?.title,
      docType: req.body?.docType || 'product_knowledge',
      scopeType: req.body?.scopeType || 'category',
      categoryIds: parseJsonArrayField(req.body?.categoryIds),
      summary: req.body?.summary || '',
      tags: parseJsonArrayField(req.body?.tags),
      signal: ac.signal,
    }, op)
    return successResponse(res, data, data.parseStatus === 'ready' ? '上传并解析成功' : '已保存，但解析未提取到文字', 201)
  } catch (e) { next(e) } finally {
    res.removeListener('close', onClose)
  }
}

const update = async (req, res, next) => {
  try {
    const op = getOperatorFromRequest(req)
    const data = await svc.updateDocument(Number(req.params.id), req.body, op)
    return successResponse(res, data, '保存成功')
  } catch (e) { next(e) }
}

const setStatus = async (req, res, next) => {
  try {
    const op = getOperatorFromRequest(req)
    const data = await svc.setDocumentStatus(Number(req.params.id), Boolean(req.body?.isActive), op)
    return successResponse(res, data, '状态已更新')
  } catch (e) { next(e) }
}

const remove = async (req, res, next) => {
  try {
    const op = getOperatorFromRequest(req)
    await svc.deleteDocument(Number(req.params.id), op)
    return successResponse(res, null, '已删除')
  } catch (e) { next(e) }
}

const downloadTemplate = async (_req, res, next) => {
  try {
    const buf = await svc.downloadCategoryImportTemplate()
    const filename = encodeURIComponent('知识库按分类导入模板')
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}.xlsx`)
    return res.send(buf)
  } catch (e) { next(e) }
}

const importCategories = async (req, res, next) => {
  const ac = new AbortController()
  const onClose = () => { if (!res.writableEnded) ac.abort() }
  res.once('close', onClose)
  try {
    const op = getOperatorFromRequest(req)
    const data = await svc.importByCategories(req.file, op, { signal: ac.signal })
    return successResponse(res, data, `已导入 ${data.importedCount} 条知识${data.errorCount ? `，${data.errorCount} 行校验未通过` : ''}`)
  } catch (e) { next(e) } finally {
    res.removeListener('close', onClose)
  }
}

const listAliases = async (req, res, next) => {
  try {
    return successResponse(res, await svc.listAliases({
      categoryId: req.query.categoryId || undefined,
      keyword: req.query.keyword || '',
    }), '查询成功')
  } catch (e) { next(e) }
}

const createAlias = async (req, res, next) => {
  try {
    const op = getOperatorFromRequest(req)
    return successResponse(res, await svc.createAlias(req.body, op), '创建成功', 201)
  } catch (e) { next(e) }
}

const deleteAlias = async (req, res, next) => {
  try {
    await svc.deleteAlias(Number(req.params.id))
    return successResponse(res, null, '已删除')
  } catch (e) { next(e) }
}

const search = async (req, res, next) => {
  try {
    const canViewProducts = Number(req.user?.roleId) === 1
      || (Array.isArray(req.user?.permissions) && req.user.permissions.includes(PERMISSIONS.PRODUCT_VIEW))
    const data = await svc.searchKnowledge({
      query: req.query.q || req.query.query || '',
      categoryId: req.query.categoryId || null,
      productId: req.query.productId || null,
      docType: req.query.docType || null,
      limit: req.query.limit || 5,
      canViewProducts,
    })
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}

module.exports = {
  list,
  detail,
  createMarkdown,
  uploadFile,
  update,
  setStatus,
  remove,
  downloadTemplate,
  importCategories,
  listAliases,
  createAlias,
  deleteAlias,
  search,
}
