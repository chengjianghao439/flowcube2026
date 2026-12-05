const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./payments.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody } = require('../../utils/route')
const { partyNameSchema } = require('../../utils/partyProfile')
const router = Router()
router.use(authMiddleware)

const vParams = s => (req,res,next) => {
  const r = s.safeParse(req.params)
  if (!r.success) return res.status(400).json({success:false,message:r.error.issues.map(e=>e.message).join('；'),data:null})
  req.params = r.data; next()
}
const idParam = z.object({ id: z.coerce.number().int().positive('id 必须为正整数') })

// ── 收付款单与核销 ──────────────────────────────────────────────────────────
// 注意：必须注册在 '/:id' 之类的动态路由之前，否则 /receipts 会被当成 id 吃掉。
// 核销目标二选一：recordId（直接核账款，现结）或 statementId（核对账单，月结）
const allocationRule = z.array(z.object({
  recordId: z.number().int().positive().optional(),
  statementId: z.number().int().positive().optional(),
  amount: z.number().positive('核销金额必须大于 0'),
  itemAllocations: z.array(z.object({
    recordId: z.number().int().positive(),
    amount: z.number().positive('明细核销金额必须大于 0'),
  })).optional(),
}).refine(a => !!a.recordId !== !!a.statementId, '核销目标必须且只能指定账款或对账单其中之一')).default([])

const safeCents = z.number().int().nonnegative().safe()
const originalId = z.number().int().positive().safe()
const originalNo = z.string().min(1).max(50)
const expectedAllocationSchema = z.object({
  partyId: originalId,
  receiptNo: originalNo,
  receiptBalanceCents: safeCents,
  settledCents: safeCents,
  receiptLedgerFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  reversalEntryId: originalId.optional(),
  reversalProofVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  statement: z.object({
    id: originalId, no: originalNo, totalCents: safeCents, paidCents: safeCents, balanceCents: safeCents,
    confirmedAt: z.string().datetime().nullable(),
  }).strict().optional(),
  targets: z.array(z.object({
    recordId: originalId, orderId: originalId, orderNo: originalNo,
    balanceCents: safeCents, paidCents: safeCents, totalCents: safeCents,
  }).strict()).min(1),
}).strict().refine(value => Boolean(value.statement) || value.targets.length <= 20, '现结核销预览最多 20 张销售单')

// 跨期补录（2026-09-26 一致性审查 · 任务 7）：显式请求把业务登记进已结账的会计期间。
// 走的是**先审批、后动账**：本次提交只落一张待审批申请单（响应 202），批准是**他人**的操作，
// 执行时才真正写业务数据、并把调整凭证做在补录当期。
// 必须在 schema 里声明——validateBody 用 schema.parse 的结果**整体替换** req.body，
// 未声明的字段会被 zod 剥掉，controller 读到的 req.body.backfillRequest 恒为 undefined，
// 申请入口形同虚设。
// 权限不在这里用 requirePermission 卡：那是路由级的，会让没补录权限的出纳连正常付款都做不了；
// 只有显式传 backfillRequest=true 时才在 service 侧条件校验 finance.period.backfill
// （见 resolveBackfillRequest）。
const backfillFields = {
  backfillRequest: z.boolean().optional(),
  backfillReason: z.string().max(300).optional(),
}

router.get('/receipts',      requirePermission(PERMISSIONS.PAYMENT_VIEW), ctrl.receiptList)
router.get('/receipts/:id',  requirePermission(PERMISSIONS.PAYMENT_VIEW), vParams(idParam), ctrl.receiptDetail)
router.post('/receipts',     requirePermission(PERMISSIONS.PAYMENT_EXECUTE), validateBody(z.object({
  type: z.number().int().min(1).max(2),
  partyName: partyNameSchema('往来方不能为空'),
  partyId: z.number().int().positive().optional(),
  amount: z.number().positive('汇款金额必须大于 0'),
  paymentDate: z.string().min(1, '请选择汇款日期'),
  method: z.string().max(50).optional(),
  // 新单必须指定资金账户，否则账户余额永远不准；历史单的 account_id 留空不回填
  accountId: z.number().int().positive('请选择收付款账户'),
  remark: z.string().max(300).optional(),
  allocations: allocationRule,
  ...backfillFields,
})), ctrl.receiptCreate)
router.post('/receipts/:id/settle', requirePermission(PERMISSIONS.PAYMENT_EXECUTE), vParams(idParam), validateBody(z.object({
  allocations: allocationRule,
  settleDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '核销日期格式须为 YYYY-MM-DD').optional(),
  expectedAllocation: expectedAllocationSchema.optional(),
  ...backfillFields,
})), ctrl.receiptSettle)
router.post('/receipts/:id/unallocate', requirePermission(PERMISSIONS.PAYMENT_CONFIRM), vParams(idParam), validateBody(z.object({
  entryId: z.coerce.number().int().positive('请选择要反核销的明细'),
  reason: z.string().max(200).optional().nullable(),
})), ctrl.receiptUnallocate)
router.post('/receipts/:id/refund', requirePermission(PERMISSIONS.PAYMENT_EXECUTE), vParams(idParam), validateBody(z.object({
  amount: z.number().positive('退款金额必须大于 0'),
  accountId: z.coerce.number().int().positive('请选择退款资金账户'),
  refundDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '退款日期格式须为 YYYY-MM-DD').optional(),
  remark: z.string().max(300).optional().nullable(),
})), ctrl.receiptRefundAdvance)

// ── 汇总对账单（月结）────────────────────────────────────────────────────────
router.get('/statements',            requirePermission(PERMISSIONS.PAYMENT_VIEW), ctrl.statementList)
router.get('/statements/candidates', requirePermission(PERMISSIONS.PAYMENT_VIEW), ctrl.statementCandidates)
router.get('/statements/:id',        requirePermission(PERMISSIONS.PAYMENT_VIEW), vParams(idParam), ctrl.statementDetail)
router.post('/statements',           requirePermission(PERMISSIONS.PAYMENT_EXECUTE), validateBody(z.object({
  type: z.number().int().min(1).max(2),
  partyId: z.number().int().positive().optional().nullable(),
  partyName: partyNameSchema('往来方不能为空'),
  periodStart: z.string().optional(),
  periodEnd: z.string().optional(),
  recordIds: z.array(z.number().int().positive()).min(1, '请至少选择一笔账款'),
  remark: z.string().max(300).optional(),
})), ctrl.statementCreate)
router.post('/statements/:id/confirm', requirePermission(PERMISSIONS.PAYMENT_CONFIRM), vParams(idParam), ctrl.statementConfirm)
router.post('/statements/:id/unlock',  requirePermission(PERMISSIONS.PAYMENT_CONFIRM), vParams(idParam), ctrl.statementUnlock)
router.post('/statements/:id/items',   requirePermission(PERMISSIONS.PAYMENT_EXECUTE), vParams(idParam), validateBody(z.object({
  recordIds: z.array(z.number().int().positive()).min(1, '请至少选择一笔账款'),
})), ctrl.statementAddItems)
router.delete('/statements/:id/items/:recordId', requirePermission(PERMISSIONS.PAYMENT_EXECUTE),
  vParams(z.object({ id: z.coerce.number().int().positive(), recordId: z.coerce.number().int().positive() })), ctrl.statementRemoveItem)
router.delete('/statements/:id', requirePermission(PERMISSIONS.PAYMENT_EXECUTE), vParams(idParam), ctrl.statementRemove)

// 账龄分析（as-of 今天，应收/应付分桶敞口 + Top 往来方）。静态路径，注册在 '/:id/...' 动态路由之前
router.get('/party-ledger', requirePermission(PERMISSIONS.PAYMENT_VIEW), ctrl.ledger)

router.get('/aging', requirePermission(PERMISSIONS.PAYMENT_VIEW), ctrl.aging)

// 账款调整单列表与批量确认应付（静态路径注册在 /:id 之前）
router.get('/adjustments', requirePermission(PERMISSIONS.PAYMENT_VIEW), ctrl.listAdjustments)
router.post('/batch-confirm', requirePermission(PERMISSIONS.PAYMENT_CONFIRM), validateBody(z.object({
  ids: z.array(z.number().int().positive()).min(1, '请至少选择一笔应付账款'),
})), ctrl.batchConfirm)

// 手工应付/应收可选科目（side=1 排除 2202，side=2 排除 1122）
router.get('/debit-account-options', requirePermission(PERMISSIONS.PAYMENT_CREATE), ctrl.debitAccountOptions)
router.get('/credit-account-options', requirePermission(PERMISSIONS.PAYMENT_CREATE), ctrl.creditAccountOptions)

// 列表（含合计）
router.get('/', requirePermission(PERMISSIONS.PAYMENT_VIEW), ctrl.list)

// 手动创建账款（也可从采购/销售单自动创建）
// debitAccountCode 只对 type=1（应付）有效：必须在此声明，否则 validateBody 会把它剥掉，
// service 侧读到的恒为 undefined，「手工应付必须选择借方科目」直接变成永远报错。
// settlementType 决定这笔账款落在「现结账款页」还是「月结对账页」（两页按 settlement_type 筛），
// 前端必选；不声明同样会被剥掉，新建的手工应付就会一律掉进建表默认的月结范围。
router.post('/', requirePermission(PERMISSIONS.PAYMENT_CREATE), validateBody(z.object({
  type: z.number().int().min(1).max(2),
  orderNo: z.string().min(1, '单号不能为空').max(50),
  partyId: z.number().int().positive().optional(),
  partyName: partyNameSchema('往来方不能为空'),
  totalAmount: z.number().positive('金额必须大于 0'),
  settlementType: z.number().int().min(1).max(2).optional(),
  dueDate: z.string().optional(),
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '业务日期格式须为 YYYY-MM-DD').optional(),
  remark: z.string().max(300).optional(),
  debitAccountCode: z.string().min(1).max(20).optional(),
  creditAccountCode: z.string().min(1).max(20).optional(),
})), ctrl.create)

// 登记付款/收款（必须指定资金账户，堵死无账户绕行导致账实不平的资金漏洞）
router.post('/:id/pay', requirePermission(PERMISSIONS.PAYMENT_EXECUTE), vParams(idParam), validateBody(z.object({
  amount: z.number().positive('金额必须大于0'),
  paymentDate: z.string(),
  method: z.string().optional(),
  accountId: z.coerce.number().int().positive('请选择收付款资金账户'),
  remark: z.string().optional(),
  ...backfillFields,
})), ctrl.pay)

// 账款明细（付款记录）
router.get('/:id/entries', requirePermission(PERMISSIONS.PAYMENT_VIEW), vParams(idParam), ctrl.entries)

// 应付结算财务确认（确认后才允许登记付款；金额重算改变会自动打回待确认）
router.post('/:id/confirm', requirePermission(PERMISSIONS.PAYMENT_CONFIRM), vParams(idParam), ctrl.confirm)

// 应付结算明细对照（确认页展示：实际上架量×采购单价 + 退货冲减）
router.get('/:id/settlement-detail', requirePermission(PERMISSIONS.PAYMENT_VIEW), vParams(idParam), ctrl.settlementDetail)

// 退货溢收/超付一键转为客户预收或供应商预付余额（零现金流，可供后续订单抵扣）
router.post('/:id/convert-excess-to-advance', requirePermission(PERMISSIONS.PAYMENT_EXECUTE), vParams(idParam), validateBody(z.object({
  amount: z.number().positive('转换金额必须大于 0').optional(),
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '业务日期格式须为 YYYY-MM-DD').optional(),
  remark: z.string().max(300).optional().nullable(),
})), ctrl.convertExcessToAdvance)

// 账款调整单（坏账核销 / 商业折让抹零 / 尾差结转营业外收入）
router.post('/:id/adjustments', requirePermission(PERMISSIONS.PAYMENT_CONFIRM), vParams(idParam), validateBody(z.object({
  adjustType: z.enum(['bad_debt', 'discount', 'rounding']),
  amount: z.number().positive('调整金额必须大于 0'),
  accountCode: z.string().min(1).max(20).optional(),
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '业务日期格式须为 YYYY-MM-DD').optional(),
  reason: z.string().min(1, '请填写调整原因').max(300),
})), ctrl.createAdjustment)

// 作废未核销手工账款
router.delete('/:id', requirePermission(PERMISSIONS.PAYMENT_CONFIRM), vParams(idParam), ctrl.voidManual)

module.exports = router
