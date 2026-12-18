const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./price-lists.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')
const router = Router()
router.use(authMiddleware)

// 价格表列表
router.get('/', requirePermission(PERMISSIONS.PRICE_LIST_VIEW), ctrl.list)

// 价格表明细（含商品价格）
router.get('/:id/items', requirePermission(PERMISSIONS.PRICE_LIST_VIEW), ctrl.listItems)

// 查询某客户对某商品的定价（下销售单时调用）
router.get('/customer-price', requirePermission(PERMISSIONS.PRICE_LIST_VIEW), ctrl.getCustomerPrice)

// 创建价格表
router.post('/', requirePermission(PERMISSIONS.PRICE_LIST_CREATE), validateBody(z.object({ name:z.string().min(1), remark:z.string().optional() })), ctrl.create)

// 批量更新价格表明细（覆盖写入）
router.put('/:id/items', requirePermission(PERMISSIONS.PRICE_LIST_UPDATE), validatePositiveIntParam('id', '价格表编号'), ctrl.updateItems)

// 更新客户关联的价格表
// **必须注册在 `/:id` 之前**：Express 按注册顺序匹配，`/:id` 会先命中 `bind-customer`
// （id='bind-customer'）而静默走 update（曾返回 200「更新成功」但绑定不生效）。
router.put('/bind-customer', requirePermission(PERMISSIONS.PRICE_LIST_UPDATE), ctrl.bindCustomer)

// 更新价格表基本信息
router.put('/:id', requirePermission(PERMISSIONS.PRICE_LIST_UPDATE), validateBody(z.object({ name:z.string().min(1).optional(), remark:z.string().optional(), isActive:z.boolean().optional() })), ctrl.update)

// 删除价格表
router.delete('/:id', requirePermission(PERMISSIONS.PRICE_LIST_DELETE), ctrl.remove)

module.exports = router
