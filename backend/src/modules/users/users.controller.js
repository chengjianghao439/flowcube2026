const usersService = require('./users.service')
const { successResponse } = require('../../utils/response')
const AppError = require('../../utils/AppError')
const { hasValidImageMagicBytes, parseImageDataUrl } = require('../../utils/imageUpload')

async function assignableRoles(req, res, next) {
  try { return successResponse(res, await usersService.listAssignableRoles(req.user)) } catch (err) { next(err) }
}

async function list(req, res, next) {
  try {
    const { page, pageSize, keyword, hideDevelopment } = req.query
    const result = await usersService.findAll({
      ...require('../../utils/pagination').listPagination({ page, pageSize }),
      keyword: keyword || '',
      hideDevelopment: hideDevelopment === '1',
    })
    return successResponse(res, result, '查询成功')
  } catch (err) {
    next(err)
  }
}

async function options(req, res, next) {
  try {
    const result = await usersService.listOptions(req.user?.userId ?? null, req.query.hideDevelopment === '1')
    return successResponse(res, result, '查询成功')
  } catch (err) {
    next(err)
  }
}

async function detail(req, res, next) {
  try {
    const user = await usersService.findById(parseInt(req.params.id))
    return successResponse(res, user, '查询成功')
  } catch (err) {
    next(err)
  }
}

async function myDetail(req, res, next) {
  try { return successResponse(res, await usersService.findById(req.user.userId), '查询成功') } catch (err) { next(err) }
}

async function updateMyProfile(req, res, next) {
  try { return successResponse(res, await usersService.updateMyProfile(req.user.userId, req.body), '个人资料已更新') } catch (err) { next(err) }
}

async function myAvatar(req, res, next) {
  try {
    const dataUrl = await usersService.getAvatarData(req.user.userId)
    const parsed = parseImageDataUrl(dataUrl)
    if (!parsed) {
      return res.status(404).json({ success: false, message: '尚未设置头像', data: null, code: 'AVATAR_NOT_SET' })
    }
    res.set('Content-Type', parsed.mime)
    res.set('Content-Security-Policy', "default-src 'none'; sandbox")
    res.set('X-Content-Type-Options', 'nosniff')
    res.set('Cache-Control', 'private, max-age=3600')
    return res.send(parsed.buffer)
  } catch (err) {
    next(err)
  }
}

async function uploadMyAvatar(req, res, next) {
  try {
    if (!req.file) {
      throw new AppError('请选择要上传的头像图片', 400, 'AVATAR_FILE_REQUIRED')
    }
    const { buffer, mimetype } = req.file
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimetype) || !hasValidImageMagicBytes(buffer, mimetype)) {
      throw new AppError('文件内容与图片类型不符，仅支持 PNG / JPEG / WebP', 400, 'AVATAR_MAGIC_BYTES_MISMATCH')
    }
    const dataUrl = `data:${mimetype};base64,${buffer.toString('base64')}`
    const result = await usersService.updateMyAvatar(req.user.userId, dataUrl)
    return successResponse(res, result, '头像上传成功')
  } catch (err) {
    next(err)
  }
}

async function removeMyAvatar(req, res, next) {
  try {
    const result = await usersService.removeMyAvatar(req.user.userId)
    return successResponse(res, result, '头像已移除')
  } catch (err) {
    next(err)
  }
}

async function myWarehouseScope(req, res, next) {
  try {
    const scope = await usersService.getWarehouseScope(req.user.userId, req.user, req.query?.review === '1')
    return successResponse(res, scope, '查询成功')
  } catch (err) { next(err) }
}

async function create(req, res, next) {
  try {
    const result = await usersService.create(req.body, req.user)
    return successResponse(res, result, '创建成功', 201)
  } catch (err) {
    next(err)
  }
}

async function update(req, res, next) {
  try {
    await usersService.update(parseInt(req.params.id), req.body, req.user)
    return successResponse(res, null, '更新成功')
  } catch (err) {
    next(err)
  }
}

async function resetPassword(req, res, next) {
  try {
    await usersService.resetPassword(parseInt(req.params.id), req.body.newPassword, req.user)
    return successResponse(res, null, '密码重置成功')
  } catch (err) {
    next(err)
  }
}

async function remove(req, res, next) {
  try {
    await usersService.softDelete(parseInt(req.params.id), req.user)
    return successResponse(res, null, '删除成功')
  } catch (err) {
    next(err)
  }
}

async function warehouseScope(req, res, next) {
  try {
    return successResponse(res, await usersService.getWarehouseScope(req.params.id, req.user, req.query.review === '1'), '查询成功')
  } catch (error) { next(error) }
}

async function setWarehouseScope(req, res, next) {
  try {
    const { warehouseIds, unrestricted, reviewVersion } = req.body
    const result = await usersService.setWarehouseScope(req.params.id, warehouseIds, req.user, { unrestricted, reviewVersion })
    return successResponse(res, result, '仓库数据权限已更新')
  } catch (error) { next(error) }
}

module.exports = {
  assignableRoles,
  list,
  options,
  detail,
  myDetail,
  updateMyProfile,
  myAvatar,
  uploadMyAvatar,
  removeMyAvatar,
  myWarehouseScope,
  create,
  update,
  resetPassword,
  remove,
  warehouseScope,
  setWarehouseScope,
}
