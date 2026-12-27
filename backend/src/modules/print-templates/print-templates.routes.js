const { Router } = require('express')
const ctrl = require('./print-templates.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const AppError = require('../../utils/AppError')
const { rateLimit } = require('express-rate-limit')

const { validatePositiveIntParam } = require('../../utils/route')
const checkId = validatePositiveIntParam('id', '模板编号')

const router = Router()
router.use(authMiddleware)

router.get('/',           requirePermission(PERMISSIONS.PRINT_TEMPLATE_VIEW), ctrl.list)
router.get('/company-info', requirePermission(PERMISSIONS.PRINT_TEMPLATE_VIEW), ctrl.companyInfo)
// Template permission is checked first; preview must also obey its source business permission.
const previewPermissions = {
  1: PERMISSIONS.SALE_ORDER_VIEW, 2: PERMISSIONS.PURCHASE_ORDER_VIEW,
  3: PERMISSIONS.RETURN_ORDER_VIEW,
  5: PERMISSIONS.RACK_VIEW, 6: PERMISSIONS.INVENTORY_VIEW,
  7: PERMISSIONS.WAREHOUSE_TASK_VIEW, 8: PERMISSIONS.PRODUCT_VIEW,
  9: PERMISSIONS.INVENTORY_VIEW, 10: PERMISSIONS.LOCATION_VIEW,
  // 取货标签（批 B2 type 11）：来源业务是拣货任务，预览需同时具备任务查看权限
  11: PERMISSIONS.WAREHOUSE_TASK_VIEW,
  12: PERMISSIONS.SORTING_BIN_VIEW,
}
router.get('/preview-data', requirePermission(PERMISSIONS.PRINT_TEMPLATE_VIEW), (req, res, next) => {
  if (typeof req.query.type !== 'string' || !Object.hasOwn(previewPermissions, req.query.type)) {
    return next(new AppError('不支持的打印模板类型', 400, 'PRINT_TEMPLATE_TYPE_INVALID'))
  }
  return requirePermission(previewPermissions[Number(req.query.type)])(req, res, next)
}, ctrl.previewData)
// This endpoint renders supplied values only; source-record access stays in preview-data.
router.post('/render-label', requirePermission(PERMISSIONS.PRINT_TEMPLATE_VIEW), rateLimit({
  windowMs: 60_000, limit: 120, keyGenerator: req => String(req.user.userId),
  handler: (req, res, next) => next(new AppError('标签预览请求过于频繁，请稍后重试', 429)),
}), ctrl.renderLabel)
router.get('/:id',        requirePermission(PERMISSIONS.PRINT_TEMPLATE_VIEW), checkId, ctrl.detail)
router.post('/',          requirePermission(PERMISSIONS.PRINT_TEMPLATE_MANAGE), ctrl.create)
router.put('/:id',        requirePermission(PERMISSIONS.PRINT_TEMPLATE_MANAGE), checkId, ctrl.update)
router.post('/:id/default', requirePermission(PERMISSIONS.PRINT_TEMPLATE_MANAGE), checkId, ctrl.setDefault)
router.delete('/:id',     requirePermission(PERMISSIONS.PRINT_TEMPLATE_MANAGE), checkId, ctrl.remove)

module.exports = router
