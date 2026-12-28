const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./printers.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { pdaSessionOptional } = require('../../middleware/pdaSession')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')
const { PRINT_MODES } = require('./print-mode')

const { printClientRequired } = require('./print-client-auth')
const router = Router()
const checkId = validatePositiveIntParam('id', '打印机编号')
const printModeSchema = z.enum(PRINT_MODES)

// 兼容旧端提交完整打印机对象，zod 丢弃未列出的展示字段。
const updateSchema = z.object({
  name:        z.string().trim().min(1, '名称不能为空').max(100).optional(),
  code:        z.string().trim().min(1, '编码不能为空').max(50).optional(),
  type:        z.number().int().min(0).max(9).optional(),
  printMode:   printModeSchema.optional(),
  description: z.string().max(200).optional().nullable(),
  status:      z.union([z.literal(0), z.literal(1)]).optional(),
  warehouseId: z.union([z.number().int().positive(), z.string(), z.null()]).optional(),
  clientId:    z.union([z.string().max(200), z.null()]).optional(),
})

const purposeTypes = Object.keys(require('../printer-bindings/coverage').PURPOSES)
const usesSchema = z.array(z.object({
  type: z.enum(purposeTypes),
  areaIds: z.array(z.number().int().positive()).min(1).nullable(),
}).strict()).max(purposeTypes.length)

// 新端编辑时回传打开弹窗时读到的配置。旧端未传时保留原协议。
const expectedBinding = z.object({
  name: z.string().max(100), type: z.number().int().min(0).max(9),
  printMode: printModeSchema.optional(),
  warehouseId: z.number().int().positive().nullable(),
  clientId: z.string().max(200).nullable(),
  uses: usesSchema,
}).strict().optional()

router.use(authMiddleware)
router.post('/bind-local', requirePermission(PERMISSIONS.PRINT_PRINTER_MANAGE), printClientRequired, validateBody(z.object({
  printerId: z.number().int().positive().optional(), warehouseId: z.number().int().positive(),
  name: z.string().trim().min(1).max(100), type: z.union([z.literal(1), z.literal(2)]),
  printMode: printModeSchema.optional(), uses: usesSchema.min(1), expectedBinding,
}).strict()), ctrl.bindLocal)
router.put('/:id/uses', requirePermission(PERMISSIONS.PRINT_PRINTER_MANAGE), checkId, validateBody(z.object({ uses: usesSchema, expectedBinding }).strict()), ctrl.setUses)
router.post('/:id/test-print', pdaSessionOptional(), requirePermission(PERMISSIONS.PRINT_PRINTER_MANAGE), checkId, ctrl.testPrint)
router.post('/client-heartbeat', requirePermission(PERMISSIONS.PRINT_CLIENT_CONSUME), printClientRequired, ctrl.heartbeatClient)
router.get('/registration-warehouses', requirePermission(PERMISSIONS.PRINT_PRINTER_MANAGE), ctrl.registrationWarehouses)
router.post('/clients/register', requirePermission(PERMISSIONS.PRINT_PRINTER_MANAGE), validateBody(z.object({ clientId: z.string().min(1).max(200), hostname: z.string().min(1).max(200), warehouseId: z.number().int().positive().nullable() }).strict()), ctrl.registerClient)
router.post('/clients/:clientId/revoke', requirePermission(PERMISSIONS.PRINT_PRINTER_MANAGE), ctrl.revokeClient)
router.get('/online-clients', requirePermission(PERMISSIONS.PRINT_PRINTER_VIEW), ctrl.listOnlineClients)
router.get('/all-clients', requirePermission(PERMISSIONS.PRINT_PRINTER_VIEW), ctrl.listAllClients)
router.put('/clients/:clientId/alias', requirePermission(PERMISSIONS.PRINT_PRINTER_MANAGE), ctrl.updateClientAlias)
router.get('/', requirePermission(PERMISSIONS.PRINT_PRINTER_VIEW), ctrl.list)
router.get('/:id', requirePermission(PERMISSIONS.PRINT_PRINTER_VIEW), ctrl.detail)
router.post('/', requirePermission(PERMISSIONS.PRINT_PRINTER_MANAGE), ctrl.create)
router.put('/:id', requirePermission(PERMISSIONS.PRINT_PRINTER_MANAGE), validateBody(updateSchema), ctrl.update)
router.delete('/:id', requirePermission(PERMISSIONS.PRINT_PRINTER_MANAGE), ctrl.remove)
module.exports = router
