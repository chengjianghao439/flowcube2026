const svc = require('./customers.service')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')
const { hasPermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const list        = async(req,res,next)=>{ try{return successResponse(res,await svc.findAll({...require('../../utils/pagination').listPagination(req.query),keyword:req.query.keyword||''}),'查询成功')}catch(e){next(e)} }
const listActive  = async(req,res,next)=>{ try{return successResponse(res,await svc.findAllActive(),'查询成功')}catch(e){next(e)} }
const detail      = async(req,res,next)=>{ try{return successResponse(res,await svc.findById(+req.params.id),'查询成功')}catch(e){next(e)} }
const create      = async(req,res,next)=>{ try{return successResponse(res,await svc.create(req.body),'创建成功',201)}catch(e){next(e)} }
const update      = async(req,res,next)=>{ try{await svc.update(+req.params.id,req.body,getOperatorFromRequest(req));return successResponse(res,null,'更新成功')}catch(e){next(e)} }
const remove      = async(req,res,next)=>{ try{await svc.softDelete(+req.params.id);return successResponse(res,null,'删除成功')}catch(e){next(e)} }
const credit      = async(req,res,next)=>{ try{return successResponse(res,await svc.getCustomerCredit(+req.params.id),'查询成功')}catch(e){next(e)} }
const performance = async(req,res,next)=>{
  try {
    const data = await svc.getPerformance(+req.params.id, req.user?.warehouseIds ?? null)
    const canViewSale = hasPermission(req, PERMISSIONS.SALE_ORDER_VIEW)
    const canViewPayment = hasPermission(req, PERMISSIONS.PAYMENT_VIEW)
    if (data && !canViewSale) {
      data.totalOrderAmount = null
      data.returnAmount = null
      data.returnRate = null
      if (Array.isArray(data.recentOrders)) {
        data.recentOrders = data.recentOrders.map(o => ({ ...o, netAmount: null }))
      }
    }
    if (data && !canViewPayment) {
      data.unpaidReceivableAmount = null
      data.collectionRate = null
      if (!canViewSale) data.overdueReceivableCount = 0
    }
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}
module.exports = { list, listActive, detail, create, update, remove, credit, performance }
