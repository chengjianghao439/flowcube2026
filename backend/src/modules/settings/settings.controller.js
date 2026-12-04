const svc = require('./settings.service')
const { successResponse } = require('../../utils/response')
const AppError = require('../../utils/AppError')
const { hasValidImageMagicBytes, parseImageDataUrl } = require('../../utils/imageUpload')

const getAll = async(req,res,next)=>{ try{return successResponse(res,await svc.getAll(),'查询成功')}catch(e){next(e)} }
const update = async(req,res,next)=>{ try{await svc.updateMany(req.body);return successResponse(res,null,'保存成功')}catch(e){next(e)} }

// ─── 品牌 Logo ────────────────────────────────────────────────────────────

const getLogo = async (req, res, next) => {
  try {
    return successResponse(res, await svc.getLogo(), '查询成功')
  } catch (e) {
    next(e)
  }
}

const getLogoImage = async (req, res, next) => {
  try {
    const dataUrl = await svc.getLogoImage()
    const parsed = parseImageDataUrl(dataUrl)
    if (!parsed) {
      return res.status(404).json({ success: false, message: 'Logo 未设置', data: null, code: 'LOGO_NOT_SET' })
    }
    res.set('Content-Type', parsed.mime)
    res.set('Content-Security-Policy', "default-src 'none'; sandbox")
    res.set('X-Content-Type-Options', 'nosniff')
    // 浏览器行为区分：图标被 HTTP 缓存时（含 v 参数同 URL），GET 返回 304 省流量；
    // v 参数变化即全新 URL，正常回 200。
    res.set('Cache-Control', 'public, max-age=3600')
    return res.send(parsed.buffer)
  } catch (e) {
    next(e)
  }
}

const uploadLogo = async (req, res, next) => {
  try {
    if (!req.file) {
      throw new AppError('请选择要上传的图片文件', 400, 'LOGO_FILE_REQUIRED')
    }
    const { buffer, mimetype } = req.file
    if (!hasValidImageMagicBytes(buffer, mimetype)) {
      throw new AppError('文件内容与图片类型不符，上传被拒绝', 400, 'LOGO_MAGIC_BYTES_MISMATCH')
    }
    const dataUrl = `data:${mimetype};base64,${buffer.toString('base64')}`
    await svc.updateLogo(dataUrl)
    return successResponse(res, await svc.getLogo(), 'Logo 上传成功')
  } catch (e) {
    next(e)
  }
}

module.exports = { getAll, update, getLogo, getLogoImage, uploadLogo }
