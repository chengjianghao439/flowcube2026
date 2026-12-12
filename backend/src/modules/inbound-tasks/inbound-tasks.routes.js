const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./inbound-tasks.controller')
const { authMiddleware, requirePermission, requireAnyPermission, requirePdaExecution } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { pdaOnly } = require('../../middleware/pdaOnly')
const { putawaySuggestionHandler } = require('./inbound-tasks.suggestion')
const { validateBody } = require('../../utils/route')
const { isFreightAmount } = require('./inbound-tasks.edit-rules')

const router = Router()

const freightFields = {
  freightType: z.union([z.literal(1), z.literal(2), z.literal(3)]).nullable().optional(),
  freightAmount: z.number().finite().min(0).max(999999999999.99).refine(isFreightAmount, '运费最多保留 2 位小数').nullable().optional(),
  freightSettlementMode: z.enum(['none', 'supplier_ap', 'carrier_pool', 'expense_claim']).nullable().optional(),
}

const editSchema = z.object({
  remark: z.string().max(200).optional(),
  items: z.array(z.object({ purchaseItemId: z.number().int().positive().safe(), qty: z.number().finite().positive().max(9999999999.99) }).strict()).min(1),
  expectedEditFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  ...freightFields,
}).strict()

const createSchema = z.union([
  z.object({
    poId: z.number().int().positive('请选择采购单'),
    ...freightFields,
  }),
  z.object({
    supplierId: z.number().int().positive('请选择供应商'),
    supplierName: z.string().min(1, '供应商名称不能为空'),
    remark: z.string().max(200).optional(),
    ...freightFields,
    items: z.array(
      z.object({
        purchaseItemId: z.number().int().positive('采购明细无效'),
        qty: z.number().positive('收货数量必须大于 0'),
      }),
    ).min(1, '请至少选择一条采购明细'),
  }),
])

/** 收货：兼容旧客户端单包；新版支持同商品多箱录入 { productId, packages:[{ qty }] } */
const receiveSchema = z.union([
  z.object({
    productId: z.number().int().positive('商品无效'),
    qty:       z.number().positive('本包数量必须大于 0'),
    confirmDuplicate: z.boolean().optional(),
    scannedBarcode: z.string().trim().min(1).optional(),
  }),
  z.object({
    productId: z.number().int().positive('商品无效'),
    packages: z.array(
      z.object({
        qty: z.number().positive('箱数量必须大于 0'),
      }),
    ).min(1, '请至少填写一箱数量').max(100, '单次最多录入 100 箱'),
    confirmDuplicate: z.boolean().optional(),
    scannedBarcode: z.string().trim().min(1).optional(),
  }),
  z
    .object({
      items: z
        .array(
          z.object({
            productId: z.number().int().positive('商品无效'),
            qty:       z.number().positive('数量必须大于 0'),
          }),
        )
        .min(1, '请至少填写一条收货记录')
        .max(100, '单次最多录入 100 箱'),
      confirmDuplicate: z.boolean().optional(),
    })
    .refine(d => new Set(d.items.map(item => item.productId)).size === 1, {
      message: '同一次收货仅允许提交同一商品',
      path: ['items'],
    })
    .transform(d => {
      return {
        productId: d.items[0].productId,
        packages: d.items.map(item => ({ qty: item.qty })),
        confirmDuplicate: d.confirmDuplicate,
      }
    }),
])

const putawaySchema = z.object({
  containerId: z.number().int().positive('请选择容器'),
  locationId:  z.number().int().positive('请选择库位'),
  // 定向上架偏离留痕：PDA 扫到非推荐库位并确认后带上，仅记录事件不拦截
  deviatedFromSuggestion: z.boolean().optional(),
  suggestedLocationCode: z.string().trim().max(50).optional(),
})


const reprintSchema = z.object({
  mode: z.enum(['task', 'item', 'barcode']).default('task'),
  itemId: z.number().int().positive('收货明细无效').optional(),
  barcode: z.string().trim().min(1, '库存条码不能为空').optional(),
}).superRefine((data, ctx) => {
  if (data.mode === 'item' && !data.itemId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '请选择收货明细', path: ['itemId'] })
  }
  if (data.mode === 'barcode' && !data.barcode) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '库存条码不能为空', path: ['barcode'] })
  }
})

router.use(authMiddleware)

router.get('/pending-containers', pdaSessionOptional(), requirePermission(PERMISSIONS.INBOUND_ORDER_VIEW), ctrl.pendingContainers)
router.get('/void-pending', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.INBOUND_ORDER_VIEW, PERMISSIONS.INBOUND_ORDER_VOID_EXECUTE]), ctrl.voidPending)
router.get('/purchase-items', requirePermission(PERMISSIONS.INBOUND_ORDER_VIEW), ctrl.purchaseItems)
router.get('/',              pdaSessionOptional(), requirePermission(PERMISSIONS.INBOUND_ORDER_VIEW), ctrl.list)
router.post('/',             requirePermission(PERMISSIONS.INBOUND_ORDER_CREATE), validateBody(createSchema), ctrl.create)
router.get('/:id/containers', pdaSessionOptional(), requirePermission(PERMISSIONS.INBOUND_ORDER_VIEW), ctrl.containers)
router.get('/:id/edit-context', requirePermission(PERMISSIONS.INBOUND_ORDER_UPDATE), ctrl.editContext)
router.get('/:id/edit-purchase-items', requirePermission(PERMISSIONS.INBOUND_ORDER_UPDATE), ctrl.editPurchaseItems)
router.put('/:id', requirePermission(PERMISSIONS.INBOUND_ORDER_UPDATE), validateBody(editSchema), ctrl.update)
router.get('/:id',           pdaSessionOptional(), requirePermission(PERMISSIONS.INBOUND_ORDER_VIEW), ctrl.detail)
router.post('/:id/submit',   requirePermission(PERMISSIONS.INBOUND_ORDER_SUBMIT), ctrl.submit)
router.post('/:id/reprint',  requirePermission(PERMISSIONS.INBOUND_PRINT_REPRINT), validateBody(reprintSchema), ctrl.reprint)
router.post('/:id/receive',  requirePdaExecution(PERMISSIONS.INBOUND_RECEIVE_EXECUTE), pdaSessionRequired(), pdaOnly, validateBody(receiveSchema), ctrl.receive)
router.get('/:id/putaway-suggestion', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.INBOUND_ORDER_VIEW, PERMISSIONS.INBOUND_PUTAWAY_EXECUTE]), putawaySuggestionHandler)
router.post('/:id/putaway', requirePdaExecution(PERMISSIONS.INBOUND_PUTAWAY_EXECUTE), pdaSessionRequired(), pdaOnly, validateBody(putawaySchema), ctrl.putaway)
// 非 PDA 现场作业，故 ERP 侧（不挂 pdaOnly），与 voidReceipt 一样属"管理动作而非扫码作业"。
router.post('/:id/cancel',  requirePermission(PERMISSIONS.INBOUND_ORDER_CANCEL), ctrl.cancel)
// ERP 发起与取消撤回收货申请（仅打标记、不动容器与账务）
router.post('/:id/request-void', requirePermission(PERMISSIONS.INBOUND_ORDER_VOID_RECEIPT), validateBody(z.object({ reason: z.string().max(500).optional().nullable() }).optional().default({})), ctrl.requestVoidReceipt)
router.post('/:id/cancel-void', requirePermission(PERMISSIONS.INBOUND_ORDER_VOID_RECEIPT), ctrl.cancelVoidReceiptRequest)
// PDA 逐箱核实待撤回容器 + 最终执行撤回收货（强制 pdaOnly + pdaSessionRequired + 库房现场作业资格）
router.post('/:id/void-verify-container', requirePdaExecution(PERMISSIONS.INBOUND_ORDER_VOID_EXECUTE), pdaOnly, pdaSessionRequired(), validateBody(z.object({ barcode: z.string().trim().min(1, '请扫描待撤回条码').max(100) })), ctrl.verifyVoidContainer)
router.post('/:id/void-receipt', requirePdaExecution(PERMISSIONS.INBOUND_ORDER_VOID_EXECUTE), pdaOnly, pdaSessionRequired(), ctrl.voidReceipt)
router.post('/:id/close-receiving', requirePermission(PERMISSIONS.INBOUND_ORDER_CANCEL), ctrl.closeReceiving)

module.exports = router
