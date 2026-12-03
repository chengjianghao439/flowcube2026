const svc = require('./notifications.service')
const { successResponse } = require('../../utils/response')

const list = async(req,res,next)=>{ try{return successResponse(res,await svc.buildNotifications(req.user?.warehouseIds??null, req.user?.userId ?? null, { roleId: req.user?.roleId ?? null, permissions: req.user?.permissions ?? [] }),'查询成功')}catch(e){next(e)} }

module.exports = { list }
