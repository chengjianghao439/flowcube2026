const svc = require('./products.service')
const { successResponse } = require('../../utils/response')
const { extractRequestKey } = require('../../utils/requestKey')
const { getOperatorFromRequest } = require('../../utils/operator')
const { SAFE_STATION_CLIENT_ID } = require('../print-jobs/print-jobs.middleware')

// 商品选择中心
const finder = async (req,res,next) => { try { return successResponse(res, await svc.findForFinder({ page:+req.query.page||1, pageSize:+req.query.pageSize||15, keyword:req.query.keyword||'', categoryId:req.query.categoryId?+req.query.categoryId:null, warehouseId:req.query.warehouseId?+req.query.warehouseId:null, scopeWarehouseIds:req.user?.warehouseIds??null }), '查询成功') } catch(e){next(e)} }

// 商品
const list       = async (req,res,next) => { try { return successResponse(res, await svc.findAll({
  page:+req.query.page||1, pageSize:+req.query.pageSize||20, keyword:req.query.keyword||'',
  categoryId:req.query.categoryId?+req.query.categoryId:null,
  status:req.query.status||'',
  supplierId:req.query.supplierId?+req.query.supplierId:null,
  minPrice:req.query.minPrice!==undefined?req.query.minPrice:null,
  maxPrice:req.query.maxPrice!==undefined?req.query.maxPrice:null,
}), '查询成功') } catch(e){next(e)} }
const listActive = async (req,res,next) => { try { return successResponse(res, await svc.findAllActive(), '查询成功') } catch(e){next(e)} }
const detail     = async (req,res,next) => { try { return successResponse(res, await svc.findById(+req.params.id), '查询成功') } catch(e){next(e)} }
// 数量小数策略批量查询（迁移 254）：前端数量输入框据此把 step 从 0.01 切成 1。
// 只读、只回 id/allowDecimal 两个字段，上限 500 条防滥用。
const qtyPolicies = async (req,res,next) => {
  try {
    const ids = String(req.query.ids || '').split(',').map(v => Number(v.trim())).filter(Number.isInteger).slice(0, 500)
    return successResponse(res, await svc.findQtyPolicies(ids), '查询成功')
  } catch(e){next(e)}
}
const create     = async (req,res,next) => { try { return successResponse(res, await svc.create(req.body, { scopeWarehouseIds: req.user?.warehouseIds }), '创建成功', 201) } catch(e){next(e)} }
const update     = async (req,res,next) => { try { const op=getOperatorFromRequest(req);await svc.update(+req.params.id, req.body, op, extractRequestKey(req), { scopeWarehouseIds: req.user?.warehouseIds });req.documentChangeHandled=op.changeAuditHandled===true; return successResponse(res,null,'更新成功') } catch(e){next(e)} }
const remove     = async (req,res,next) => { try { await svc.softDelete(+req.params.id); return successResponse(res,null,'删除成功') } catch(e){next(e)} }
const printLabel = async (req,res,next) => {
  try {
    // 商品无仓库归属：带上发起请求的桌面客户端，优先从「操作员这台机器」出纸
    const rawClientId = String(req.headers['x-print-client-id'] || '').trim()
    const preferClientId = SAFE_STATION_CLIENT_ID.test(rawClientId) ? rawClientId : null
    const job = await svc.enqueueLabel(+req.params.id, {
      createdBy: req.user?.userId ?? req.user?.id ?? null,
      preferClientId,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(
      res,
      job
        ? {
            queued: true,
            jobId: job.id,
            printerCode: job.printerCode,
            printerName: job.printerName,
            dispatchHint: job.dispatchHint,
            contentType: job.contentType,
            content: job.content,
          }
        : {
            queued: false,
            jobId: null,
            printerCode: null,
            printerName: null,
          },
      job ? '已加入打印队列' : '未绑定打印机',
    )
  } catch (e) { next(e) }
}

const supplyOverview = async (req, res, next) => {
  try {
    const { hasPermission } = require('../../middleware/auth')
    const { PERMISSIONS } = require('../../constants/permissions')
    const data = await svc.getSupplyOverview(+req.params.id, {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      canPurchase: hasPermission(req, PERMISSIONS.PURCHASE_ORDER_VIEW),
      canSale: hasPermission(req, PERMISSIONS.SALE_ORDER_VIEW),
      canInventory: hasPermission(req, PERMISSIONS.INVENTORY_VIEW),
    })
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}

module.exports = { finder, list, listActive, detail, supplyOverview, qtyPolicies, create, update, remove, printLabel }
