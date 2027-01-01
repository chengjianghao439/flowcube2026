'use strict'

const { createHash } = require('node:crypto')
const AppError = require('../../utils/AppError')

function reviewerOf(req) {
  return [req.user.userId, req.user.roleId, req.pda?.deviceId ?? null]
}

// 版本仅用于发现确认后变化的范围或数量，不能代替权限检查。计算内容不依赖列表顺序、
// 估值、展示名称或预览上限。只看实物的报表不能因版本变化推断隐藏的预占变动。
function stockReviewVersion(reviewer, scopeWarehouseIds, drifted, reserved) {
  const hash = createHash('sha256')
  const scope = scopeWarehouseIds === null ? null : [...new Set(scopeWarehouseIds)].sort((a, b) => a - b)
  hash.update(JSON.stringify(['inventory-review-v1', reviewer, scope, reserved != null]))
  function append(kind, rows, cache, facts) {
    const ordered = [...rows].sort((a, b) => a.productId - b.productId || a.warehouseId - b.warehouseId)
    for (const row of ordered) {
      hash.update(JSON.stringify([kind, Number(row.productId), Number(row.warehouseId), Number(row[cache]), Number(row[facts])]))
    }
  }
  append('quantity', drifted, 'cacheQty', 'containerQty')
  if (reserved) append('reserved', reserved, 'cacheReserved', 'ledgerReserved')
  return hash.digest('hex')
}

function readStockConfirmation(req) {
  // 保留旧客户端直接发起校正的调用方式。有版本时必须完整匹配，不能降级。
  if (!Object.hasOwn(req.body ?? {}, 'reviewVersion')) return null
  const version = req.body.reviewVersion
  if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
    throw new AppError('对账版本无效，请重新核对', 400, 'INVENTORY_REVIEW_VERSION_INVALID')
  }
  const { hasPermission } = require('../../middleware/auth')
  const { PERMISSIONS } = require('../../constants/permissions')
  if (!hasPermission(req, PERMISSIONS.REPORT_VIEW)) {
    throw new AppError('当前账号已无对账查看权限', 403, 'PERMISSION_DENIED')
  }
  return { version, reviewer: reviewerOf(req), includeReserved: hasPermission(req, PERMISSIONS.INVENTORY_VIEW) }
}

function assertStockConfirmation(confirmation, scopeWarehouseIds, drifted, reserved) {
  if (!confirmation) return
  const { reviewer, includeReserved, version } = confirmation
  const current = stockReviewVersion(reviewer, scopeWarehouseIds, drifted, includeReserved ? reserved : null)
  if (current !== version) {
    throw new AppError('对账差异或操作范围已变更，请重新核对后再校正', 409, 'INVENTORY_REVIEW_CHANGED')
  }
}

module.exports = { reviewerOf, stockReviewVersion, readStockConfirmation, assertStockConfirmation }
