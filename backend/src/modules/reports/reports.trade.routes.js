const { Router } = require('express')
const ctrl = require('./reports.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { pdaSessionOptional } = require('../../middleware/pdaSession')
const { PERMISSIONS } = require('../../constants/permissions')
const { validatePositiveIntParam } = require('../../utils/route')

const router = Router()
const checkId = validatePositiveIntParam('id', '对象编号')
router.use(authMiddleware)

router.get('/sale-trade', requirePermission(PERMISSIONS.SALE_ORDER_VIEW), pdaSessionOptional(), ctrl.saleTrade)
router.get('/purchase-trade', requirePermission(PERMISSIONS.PURCHASE_ORDER_VIEW), pdaSessionOptional(), ctrl.purchaseTrade)
router.get('/customer-profile/:id', requirePermission(PERMISSIONS.SALE_ORDER_VIEW), pdaSessionOptional(), checkId, ctrl.customerProfile)
router.get('/supplier-profile/:id', requirePermission(PERMISSIONS.PURCHASE_ORDER_VIEW), pdaSessionOptional(), checkId, ctrl.supplierProfile)

module.exports = router
