'use strict'

const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')
const { locationScope, countEvidence } = require('./stockcheck.scope')

const STATUS = { 0:'草稿', 1:'进行中', 2:'已完成', 3:'已取消', 4:'待审批', 5:'待落账' }
const formatCheck = r => ({ id:r.id, checkNo:r.check_no, warehouseId:r.warehouse_id, warehouseName:r.warehouse_name, checkType:r.check_type!=null?Number(r.check_type):1, scopeType:r.scope_type||null, scopeValue:r.scope_value||null, sourceType:r.source_type||'manual', status:Number(r.status), statusName:STATUS[Number(r.status)]||'进行中', remark:r.remark, operatorId:r.operator_id, operatorName:r.operator_name, approvalRequestedAt:r.approval_requested_at||null, approvedByName:r.approved_by_name||null, approvedAt:r.approved_at||null, rejectReason:r.reject_reason||null, createdAt:r.created_at })

// 由调用方提供已开启的只读快照或本次提审事务，复用相同的仓库范围校验和明细。
async function readDetail(conn, id, scopeWarehouseIds) {
  const [rows] = await conn.query('SELECT * FROM inventory_checks WHERE id=? AND deleted_at IS NULL',[id])
  if(!rows[0]) throw new AppError('盘点单不存在',404)
  assertInScope(scopeWarehouseIds, rows[0].warehouse_id, '盘点单')
  const check = formatCheck(rows[0])
  // 历史坏单仍可查看。作业接口严格拒绝无效清单。
  let scopeLocationIds = []
  try { scopeLocationIds = locationScope(rows[0]) } catch (error) {
    if (error.code !== 'STOCKCHECK_SCOPE_INVALID') throw error
  }
  if (scopeLocationIds.length) {
    const [locRows] = await conn.query(
      `SELECT id, code, name FROM warehouse_locations WHERE warehouse_id=? AND id IN (?) AND deleted_at IS NULL ORDER BY code ASC`,
      [rows[0].warehouse_id, scopeLocationIds],
    )
    check.scopeLocations = locRows.map((l) => ({ id: Number(l.id), code: l.code, name: l.name || null }))
  } else {
    check.scopeLocations = []
  }
  const [items] = await conn.query(
    `SELECT ici.*, p.article_number, p.spec, p.color,
            (SELECT COUNT(*) FROM inventory_check_item_containers s WHERE s.check_item_id = ici.id) AS scanned_container_count,
            (SELECT COUNT(*) FROM inventory_check_item_containers s WHERE s.check_item_id = ici.id AND s.location_mismatch = 1) AS mismatch_count
       FROM inventory_check_items ici
       JOIN product_items p ON p.id = ici.product_id
       WHERE ici.check_id=? ORDER BY ici.id ASC`, [id])
  check.items = items.map(r=>({ id:r.id, productId:r.product_id, productCode:r.product_code, productName:r.product_name, unit:r.unit, articleNumber:r.article_number||null, spec:r.spec||null, color:r.color||null, bookQty:Number(r.book_qty), actualQty:r.actual_qty!=null?Number(r.actual_qty):null, diffQty:r.diff_qty!=null?Number(r.diff_qty):null,
    // 标记是否已有现场盘点依据。所有明细在电脑上均只读。
    scanDriven: Number(r.scanned_container_count) > 0 || (r.count_scope_json != null && !countEvidence(r)?.baseline),
    scannedContainerCount: Number(r.scanned_container_count),
    mismatchCount: Number(r.mismatch_count || 0),
  }))
  const [mismatchRows] = await conn.query(
    `SELECT s.id, s.check_item_id, s.container_id, s.barcode, s.counted_qty,
            sl.id AS scanned_location_id, el.id AS expected_location_id, s.scanned_by_name, s.created_at,
            ici.product_id, ici.product_code, ici.product_name, ici.unit,
            sl.code AS scanned_location_code,
            el.code AS expected_location_code
       FROM inventory_check_item_containers s
       JOIN inventory_check_items ici ON ici.id = s.check_item_id
       LEFT JOIN warehouse_locations sl ON sl.id = s.scanned_location_id AND sl.warehouse_id = ?
       LEFT JOIN warehouse_locations el ON el.id = s.expected_location_id AND el.warehouse_id = ?
      WHERE ici.check_id = ? AND s.location_mismatch = 1
      ORDER BY s.id ASC`,
    [rows[0].warehouse_id, rows[0].warehouse_id, id],
  )
  check.mismatchRecords = mismatchRows.map((m) => ({
    id: Number(m.id),
    checkItemId: Number(m.check_item_id),
    containerId: Number(m.container_id),
    barcode: m.barcode,
    productId: Number(m.product_id),
    productCode: m.product_code,
    productName: m.product_name,
    unit: m.unit || '',
    countedQty: Number(m.counted_qty),
    expectedLocationId: m.expected_location_id != null ? Number(m.expected_location_id) : null,
    expectedLocationCode: m.expected_location_code || null,
    scannedLocationId: m.scanned_location_id != null ? Number(m.scanned_location_id) : null,
    scannedLocationCode: m.scanned_location_code || null,
    scannedByName: m.scanned_by_name || null,
    createdAt: m.created_at,
  }))
  return check
}

module.exports = { STATUS, formatCheck, readDetail }
