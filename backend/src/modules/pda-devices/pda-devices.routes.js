const { Router } = require('express')
const { createSchema, updateSchema, statusSchema } = require('./pda-devices.schema')
const ctrl = require('./pda-devices.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')

const router = Router()

router.use(authMiddleware)

router.get('/',    requirePermission(PERMISSIONS.PDA_DEVICE_VIEW), ctrl.list)
router.get('/:id', requirePermission(PERMISSIONS.PDA_DEVICE_VIEW), ctrl.detail)
router.post('/',   requirePermission(PERMISSIONS.PDA_DEVICE_MANAGE), validateBody(createSchema), ctrl.create)
router.put('/:id', requirePermission(PERMISSIONS.PDA_DEVICE_MANAGE), validateBody(updateSchema), ctrl.update)
router.put('/:id/status', requirePermission(PERMISSIONS.PDA_DEVICE_MANAGE), validateBody(statusSchema), ctrl.setStatus)
router.delete('/:id', requirePermission(PERMISSIONS.PDA_DEVICE_MANAGE), validatePositiveIntParam('id', '设备编号'), ctrl.remove)
// 重置密钥单独一个动作：旧密钥立即作废且吊销全部票据，误点代价大，不与改名改仓混在一起
router.post('/:id/reset-secret', requirePermission(PERMISSIONS.PDA_DEVICE_MANAGE), ctrl.resetSecret)

module.exports = router
