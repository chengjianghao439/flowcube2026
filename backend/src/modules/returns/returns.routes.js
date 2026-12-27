const { Router }=require('express'); const {z}=require('zod')
const ctrl=require('./returns.controller')
const {authMiddleware, requirePermission}=require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody } = require('../../utils/route')
const { disposalSourceSchema }=require('../disposal/disposal.handling.contracts')
const router=Router(); router.use(authMiddleware)
const vParams=s=>(req,res,next)=>{const r=s.safeParse(req.params);if(!r.success)return res.status(400).json({success:false,message:r.error.issues.map(e=>e.message).join('；'),data:null});req.params=r.data;next()}
const vQuery=s=>(req,res,next)=>{const r=s.safeParse(req.query);if(!r.success)return res.status(400).json({success:false,message:r.error.issues.map(e=>e.message).join('；'),data:null});req.query=r.data;next()}
const idParam=z.object({id:z.coerce.number().int().positive('id 必须为正整数')})
const sourceOrderQuery=z.object({orderNo:z.string().trim().min(1,'原单号不能为空')})
// 先校验单值，再按既有规则转换。Number(['2']) 会把数组误当成页码。
const sourcePageInput = z.union([z.string(), z.number()])
const sourcePagination = {
  page: sourcePageInput.pipe(z.coerce.number().int().positive()).optional(),
  pageSize: sourcePageInput.pipe(z.coerce.number().int().positive().max(200)).optional(),
}
const purchaseSourceOrdersQuery=z.object({
  keyword:z.string().trim().max(100).optional(),
  supplierId:z.coerce.number().int().positive().optional(),
  warehouseId:z.coerce.number().int().positive().optional(),
  productId:z.coerce.number().int().positive().optional(),
  unit:z.string().trim().min(1).max(30).optional(),
  ...sourcePagination,
})
const saleSourceOrdersQuery=z.object({
  keyword:z.string().trim().max(100).optional(),
  customerId:z.coerce.number().int().positive().optional(),
  warehouseId:z.coerce.number().int().positive().optional(),
  ...sourcePagination,
})
const saleReturnListQuery=z.object({saleOrderNo:z.string().trim().min(1).max(50).optional()}).passthrough()
const itemSchema=z.object({sourceItemId:z.number().int().positive().optional(),productId:z.number().int().positive(),productCode:z.string(),productName:z.string(),articleNumber:z.string().optional().nullable(),spec:z.string().optional().nullable(),color:z.string().optional().nullable(),unit:z.string(),entryUnit:z.string().optional(),quantity:z.number().positive(),unitPrice:z.number().nonnegative()})
const prSchema=z.object({disposalSource:disposalSourceSchema.optional(),supplierId:z.number().int().positive(),supplierName:z.string(),warehouseId:z.number().int().positive(),warehouseName:z.string(),purchaseOrderId:z.number().int().positive().optional(),purchaseOrderNo:z.string().optional(),remark:z.string().optional(),items:z.array(itemSchema).min(1)})

// 采购退货
router.get('/purchase',               requirePermission(PERMISSIONS.RETURN_ORDER_VIEW), ctrl.listPR)
router.get('/purchase/source-orders', requirePermission(PERMISSIONS.RETURN_ORDER_CREATE), vQuery(purchaseSourceOrdersQuery), ctrl.listPRSourceOrders)
router.get('/purchase/source-order',  requirePermission(PERMISSIONS.RETURN_ORDER_CREATE), vQuery(sourceOrderQuery), ctrl.loadPRSourceOrder)
router.get('/purchase/:id',          requirePermission(PERMISSIONS.RETURN_ORDER_VIEW), vParams(idParam),ctrl.detailPR)
router.post('/purchase',             requirePermission(PERMISSIONS.RETURN_ORDER_CREATE), validateBody(prSchema),ctrl.createPR)
router.post('/purchase/:id/confirm', requirePermission(PERMISSIONS.RETURN_ORDER_CONFIRM), vParams(idParam),ctrl.confirmPR)
router.post('/purchase/:id/cancel',  requirePermission(PERMISSIONS.RETURN_ORDER_CANCEL), vParams(idParam),ctrl.cancelPR)

// 销售退货
router.get('/sale',               requirePermission(PERMISSIONS.RETURN_ORDER_VIEW), vQuery(saleReturnListQuery), ctrl.listSR)
router.get('/sale/source-orders', requirePermission(PERMISSIONS.RETURN_ORDER_CREATE), vQuery(saleSourceOrdersQuery), ctrl.listSRSourceOrders)
router.get('/sale/source-order',  requirePermission(PERMISSIONS.RETURN_ORDER_CREATE), vQuery(sourceOrderQuery), ctrl.loadSRSsourceOrder)
router.get('/sale/:id',          requirePermission(PERMISSIONS.RETURN_ORDER_VIEW), vParams(idParam),ctrl.detailSR)
router.post('/sale',             requirePermission(PERMISSIONS.RETURN_ORDER_CREATE), validateBody(require('./returns.contracts').saleReturnSchema),ctrl.createSR)
router.post('/sale/:id/confirm', requirePermission(PERMISSIONS.RETURN_ORDER_CONFIRM), vParams(idParam),ctrl.confirmSR)
router.post('/sale/:id/cancel',  requirePermission(PERMISSIONS.RETURN_ORDER_CANCEL), vParams(idParam),ctrl.cancelSR)

module.exports=router
