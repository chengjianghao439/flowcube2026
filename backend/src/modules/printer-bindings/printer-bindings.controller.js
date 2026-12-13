const svc = require('./printer-bindings.service')
const { successResponse } = require('../../utils/response')
const { assertBoundWarehouseInScope } = require('../../utils/warehouseScope')

// 与 printers.controller 同款：warehouseIds 为 null 表示不限仓（超管或未配 scope）
const scopeOf = (req) => req.user?.warehouseIds ?? null

const list = async (req, res, next) => { try { return successResponse(res, await svc.findAll(scopeOf(req)), '查询成功') } catch (e) { next(e) } }

const bind = async (req, res, next) => {
  try {
    const { type } = req.params
    // 历史公司级默认使用仓库 0，仓内用途按设备分别保存。
    const { printerId, warehouseId } = req.body
    // 公司级绑定对所有仓库生效，只允许不限仓用户设置；限仓用户只能绑自己范围内的仓库。
    // 此前两条路径都不校验，限仓用户可改全局绑定或替别的仓库绑打印机
    // （2026-09-26 一致性审查 · 任务 6）。
    assertBoundWarehouseInScope(scopeOf(req), warehouseId, '打印机绑定')
    const data = await svc.bind(type, printerId, warehouseId, scopeOf(req))
    return successResponse(res, data, '绑定成功')
  } catch (e) { next(e) }
}

const unbind = async (req, res, next) => {
  try {
    const { type } = req.params
    const { warehouseId } = req.query
    assertBoundWarehouseInScope(scopeOf(req), warehouseId, '打印机绑定')
    await svc.unbind(type, warehouseId, scopeOf(req))
    return successResponse(res, null, '已解除绑定')
  } catch (e) { next(e) }
}

module.exports = { list, bind, unbind }
