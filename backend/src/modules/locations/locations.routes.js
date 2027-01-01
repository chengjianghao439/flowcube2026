const { Router } = require('express')
const ctrl = require('./locations.controller')
const { authMiddleware, requirePermission, requireAnyPermission } = require('../../middleware/auth')
const { pdaSessionOptional } = require('../../middleware/pdaSession')
const { PERMISSIONS } = require('../../constants/permissions')
const { validatePositiveIntParam } = require('../../utils/route')

const router = Router()
router.use(authMiddleware)

router.get('/code/:code', pdaSessionOptional(), requireAnyPermission([
  PERMISSIONS.LOCATION_VIEW,
  PERMISSIONS.INBOUND_PUTAWAY_EXECUTE,
  PERMISSIONS.INVENTORY_CONTAINER_MOVE,
  PERMISSIONS.TRANSFER_ORDER_EXECUTE,
]), ctrl.findByCode)  // 按编码查库位（PDA 扫码用）
router.get('/by-warehouse/:warehouseId', pdaSessionOptional(), requirePermission(PERMISSIONS.LOCATION_VIEW), validatePositiveIntParam('warehouseId', '仓库编号'), ctrl.listByWarehouse)  // 入库任务上架等：按仓库拉库位列表
router.get('/',      pdaSessionOptional(), requirePermission(PERMISSIONS.LOCATION_VIEW), ctrl.list)
router.get('/:id',   pdaSessionOptional(), requirePermission(PERMISSIONS.LOCATION_VIEW), validatePositiveIntParam('id', '库位编号'), ctrl.detail)
router.post('/:id/print-label', pdaSessionOptional(), requirePermission(PERMISSIONS.LOCATION_VIEW), validatePositiveIntParam('id', '库位编号'), ctrl.printLabel)  // 库位标签打印（只读业务，无需写权限）
router.post('/',      pdaSessionOptional(), requirePermission(PERMISSIONS.LOCATION_CREATE), ctrl.create)
router.put('/:id',    pdaSessionOptional(), requirePermission(PERMISSIONS.LOCATION_UPDATE), validatePositiveIntParam('id', '库位编号'), ctrl.update)
router.delete('/:id', pdaSessionOptional(), requirePermission(PERMISSIONS.LOCATION_DELETE), validatePositiveIntParam('id', '库位编号'), ctrl.remove)

module.exports = router
