const svc = require('./suppliers.service')
const { successResponse } = require('../../utils/response')
const { hasPermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')

const list        = async (req, res, next) => { try { return successResponse(res, await svc.findAll({ page: parseInt(req.query.page)||1, pageSize: parseInt(req.query.pageSize)||20, keyword: req.query.keyword||'' }), '查询成功') } catch(e){next(e)} }
const listActive  = async (req, res, next) => { try { return successResponse(res, await svc.findAllActive(), '查询成功') } catch(e){next(e)} }
const detail      = async (req, res, next) => { try { return successResponse(res, await svc.findById(+req.params.id), '查询成功') } catch(e){next(e)} }
const performance = async (req, res, next) => {
  try {
    const data = await svc.getPerformance(+req.params.id, req.user?.warehouseIds ?? null)
    if (data && !hasPermission(req, PERMISSIONS.PURCHASE_ORDER_VIEW)) {
      data.totalOrderAmount = null
      data.returnAmount = null
      if (Array.isArray(data.recentOrders)) {
        data.recentOrders = data.recentOrders.map(po => ({ ...po, totalAmount: null }))
      }
    }
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}
const create      = async (req, res, next) => { try { return successResponse(res, await svc.create(req.body), '创建成功', 201) } catch(e){next(e)} }
const update      = async (req, res, next) => { try { await svc.update(+req.params.id, req.body); return successResponse(res, null, '更新成功') } catch(e){next(e)} }
const remove      = async (req, res, next) => { try { await svc.softDelete(+req.params.id); return successResponse(res, null, '删除成功') } catch(e){next(e)} }

module.exports = { list, listActive, detail, performance, create, update, remove }
