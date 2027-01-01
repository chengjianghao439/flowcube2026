const { Router } = require('express')
const multer = require('multer')
const { z } = require('zod')
const usersController = require('./users.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validatePositiveIntParam } = require('../../utils/route')
const AppError = require('../../utils/AppError')

const router = Router()
const checkId = validatePositiveIntParam('id', '用户编号')

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fields: 0, fieldArrayIndexLimit: 0, fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/png', 'image/jpeg', 'image/webp']
    if (allowed.includes(file.mimetype)) cb(null, true)
    else cb(new AppError('仅支持 PNG / JPEG / WebP 图片（≤2MB）', 400, 'AVATAR_TYPE_UNSUPPORTED'))
  },
})

function handleAvatarUpload(req, res, next) {
  avatarUpload.single('file')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return next(new AppError('头像文件超过 2MB 上限', 400, 'AVATAR_TOO_LARGE'))
      }
      return next(err)
    }
    next()
  })
}

function validateBody(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body)
    if (!result.success) {
      const message = result.error.issues.map((e) => e.message).join('；')
      return res.status(400).json({ success: false, message, data: null })
    }
    req.body = result.data
    next()
  }
}

// 角色可动态创建；管理员角色仍由专用引导流程维护，赋予边界由 service 校验。
const NON_ADMIN_ROLE = z.number().int().min(2).max(Number.MAX_SAFE_INTEGER)

const createSchema = z.object({
  username: z.string().trim().min(2, '账号至少 2 个字符').max(50),
  password: z.string().min(6, '密码至少 6 位').max(100),
  realName: z.string().trim().min(1, '姓名不能为空').max(50),
  roleId: NON_ADMIN_ROLE,
  departmentId: z.number().int().positive().nullable().optional(),
})

// allowSelfApprove 是提权类字段（豁免「申请人不得批自己的单」内控），schema 放行但
// service 层 assertCanGrantSelfApprove 限定只有超管能设；不传 = 保持原值。
const updateSchema = z.object({
  username: z.string().trim().min(2, '账号至少 2 个字符').max(50).optional(),
  realName: z.string().trim().min(1, '姓名不能为空').max(50),
  roleId: NON_ADMIN_ROLE.optional(),
  isActive: z.boolean(),
  departmentId: z.number().int().positive().nullable().optional(),
  allowSelfApprove: z.boolean().optional(),
})

const resetPasswordSchema = z.object({
  newPassword: z.string().min(6, '新密码至少 6 位').max(100),
})

// 本人自助资料更新：strict() 拒绝角色/账号/部门/启用/自行审批等任何提权字段
const updateMyProfileSchema = z.object({
  realName: z.string().trim().min(1, '姓名不能为空').max(50, '姓名最多 50 个字符'),
  phone: z.string().trim().max(30, '联系电话最多 30 个字符').optional().default(''),
  email: z.string().trim().max(100, '邮箱最多 100 个字符')
    .refine(v => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), '邮箱格式不正确')
    .optional().default(''),
  jobTitle: z.string().trim().max(60, '岗位/职务最多 60 个字符').optional().default(''),
  bio: z.string().trim().max(200, '个人简介最多 200 个字符').optional().default(''),
}).strict()

router.use(authMiddleware)

router.get('/',              requirePermission(PERMISSIONS.USER_VIEW), usersController.list)
router.get('/assignable-roles', usersController.assignableRoles)
router.get('/options',       usersController.options)
// 登录者查看与维护自己的个人资料、头像与仓库授权，不要求其拥有管理其他用户的 user.view / user.update。
router.get('/me',            usersController.myDetail)
router.put('/me',            validateBody(updateMyProfileSchema), usersController.updateMyProfile)
router.get('/me/avatar',     usersController.myAvatar)
router.post('/me/avatar',    handleAvatarUpload, usersController.uploadMyAvatar)
router.delete('/me/avatar',  usersController.removeMyAvatar)
router.get('/me/warehouse-scope', usersController.myWarehouseScope)
router.get('/:id',           requirePermission(PERMISSIONS.USER_VIEW), checkId, usersController.detail)
router.post('/',             requirePermission(PERMISSIONS.USER_CREATE), validateBody(createSchema),        usersController.create)
router.put('/:id',           requirePermission(PERMISSIONS.USER_UPDATE), checkId, validateBody(updateSchema),        usersController.update)
router.put('/:id/password',  requirePermission(PERMISSIONS.USER_RESET_PASSWORD), checkId, validateBody(resetPasswordSchema), usersController.resetPassword)
// 空数组代表不限仓，要求主动确认。修改前核对管理端读取的原范围。
router.get('/:id/warehouse-scope', requirePermission(PERMISSIONS.USER_VIEW), checkId, usersController.warehouseScope)
router.put('/:id/warehouse-scope', requirePermission(PERMISSIONS.USER_UPDATE), checkId, validateBody(z.object({
  warehouseIds: z.array(z.number().int().positive().max(2147483647)).max(100),
  unrestricted: z.boolean().optional(),
  reviewVersion: z.string().regex(/^[a-f0-9]{64}$/, '原仓库范围版本无效').optional(),
}).strict()), usersController.setWarehouseScope)
router.delete('/:id',        requirePermission(PERMISSIONS.USER_DELETE), checkId, usersController.remove)

module.exports = router
