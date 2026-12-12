const crypto = require('crypto')
const { roundQty } = require('../../utils/unitConversion')
const AppError = require('../../utils/AppError')
const { countEvidence, scopeLockedError } = require('./stockcheck.scope')

// 旧客户端可能重试已成功的请求，必须在范围校验与回放之后才要求版本。
function assertFormalVersion(currentFormalVersion, expected, target) {
  if (typeof expected !== 'string' || !expected.trim()) {
    throw new AppError('缺少盘点记录版本，请更新 PDA 并重新打开盘点单', 409, 'FORMAL_VERSION_REQUIRED')
  }
  if (expected === 'locked') throw scopeLockedError()
  if (currentFormalVersion !== expected.trim()) {
    throw new AppError(`同事刚刚更新了本${target}的正式盘点结果，请先刷新核对后再提交`, 409, 'FORMAL_SCANS_CHANGED', { currentFormalVersion })
  }
}

// 查询回显和提交前的版本检查共用同一算法，盘零与未盘生成不同版本。
function isCountedZero(item) {
  return item.actual_qty != null && Number(item.actual_qty) === 0
}

function computeFormalScansVersion(rows, zeroProductIds = [], generation = 0) {
  if (!rows.length && !zeroProductIds.length && !generation) return 'empty'
  const canonical = rows
    .map(r => [
      Number(r.container_id ?? r.containerId),
      roundQty(Number(r.counted_qty ?? r.countedQty)).toFixed(2),
      r.scanned_location_id ?? r.scannedLocationId ?? '',
      r.expected_location_id ?? r.expectedLocationId ?? '',
      Number(r.location_mismatch ?? r.locationMismatch ?? 0),
    ].join(':'))
    .concat([...new Set(zeroProductIds)].map(id => `zero:${id}`))
    .concat(generation ? [`refresh:${generation}`] : [])
    .sort()
    .join('|')
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

// 空位也能扫到任意商品的串位箱。进行中不能增删明细，每刷新一行，全单的库位版本随之递增一次。
function locationGeneration(items) {
  return items.reduce((sum, item) => sum + (countEvidence(item)?.generation ?? 0), 0)
}

function itemVersion(item, rows) {
  const markers = isCountedZero(item) ? [item.product_id] : []
  const evidence = countEvidence(item)
  // 原箱在其他位置扫到时，最后一处核空可能只改变核对范围，正式扫码行完全不变。
  markers.push(...(evidence?.locations ?? []).map(id => 'location-' + id))
  // 核空后再登记盘盈也不会改动扫码行，保留已核对位置对应的实盘总数。
  if (evidence && !evidence.baseline && (!rows.length || evidence.locations.length) && Number(item.actual_qty) > 0) {
    markers.push(`counted-${item.product_id}-${roundQty(Number(item.actual_qty))}`)
  }
  return computeFormalScansVersion(rows, markers, evidence?.generation)
}

// 仅看状态 4 无法区分驳回前后两轮审批。送审时间精度为秒，同秒重盘还须比对实盘内容。
function reviewVersion(check, items, scansByItem) {
  const rows = items.map(item => [
    Number(item.id), Number(item.product_id), Number(item.book_qty),
    item.actual_qty == null ? null : Number(item.actual_qty),
    itemVersion(item, scansByItem.get(Number(item.id)) ?? []),
  ])
  return crypto.createHash('sha256')
    .update(JSON.stringify([Number(check.id), check.approval_requested_at, rows]))
    .digest('hex').slice(0, 32)
}

// 未扫箱的账面位置已核对时，盘盈或其他库位的实盘数不能抹去原箱的零数量事实。
function countedAtLocation(item, locationId) {
  return isCountedZero(item) || countEvidence(item)?.locations.includes(locationId ?? 0)
}

function locationVersion(items, locationId, rows, generation) {
  const zeroIds = items.filter(item => countedAtLocation(item, locationId))
    .map(item => Number(item.product_id))
  return computeFormalScansVersion(rows, zeroIds, generation)
}

module.exports = { assertFormalVersion, reviewVersion, countedAtLocation, computeFormalScansVersion, itemVersion, locationVersion, locationGeneration }
