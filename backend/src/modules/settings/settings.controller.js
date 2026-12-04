const svc = require('./settings.service')
const { successResponse } = require('../../utils/response')
const AppError = require('../../utils/AppError')
const { hasValidImageMagicBytes, hasSafeSvg, parseImageDataUrl } = require('../../utils/imageUpload')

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
    if (mimetype === 'image/svg+xml' && !hasSafeSvg(buffer)) {
      throw new AppError('SVG 内容包含脚本或外部引用，上传被拒绝', 400, 'LOGO_SVG_UNSAFE')
    }
    const dataUrl = `data:${mimetype};base64,${buffer.toString('base64')}`
    await svc.updateLogo(dataUrl)
    return successResponse(res, await svc.getLogo(), 'Logo 上传成功')
  } catch (e) {
    next(e)
  }
}

module.exports = { getAll, update, getLogo, getLogoImage, uploadLogo }
