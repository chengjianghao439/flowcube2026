'use strict'

const { effectiveWarehouseScope, scopeFilter } = require('../../utils/warehouseScope')
const { queryId } = require('../../utils/warehouseMasterParams')
const AppError = require('../../utils/AppError')
const { CONTAINER_STATUS, SOURCE_TYPE } = require('../../engine/containerEngine')
const { STATUS } = require('../print-jobs/print-jobs.status')

const MAX_SIZE = 200

function pendingPaging(query) {
  const page = queryId(query, 'page', '页码')
  const pageSize = queryId(query, 'pageSize', '每页条码数')
  const includeRevision = queryId(query, 'includeRevision', '清单版本标记')
  if (includeRevision != null && (includeRevision !== 1 || (page == null && pageSize == null))) {
    throw new AppError('清单版本仅支持分页查询，标记应为 1', 400, 'INVALID_FILTER')
  }
  if (page == null && pageSize == null) return {}
  const size = Math.min(pageSize ?? 100, MAX_SIZE)
  if (!Number.isSafeInteger((page ?? 1) * size)) throw new AppError('待确认条码分页超出范围', 400, 'INVALID_FILTER')
  return { page: page ?? 1, pageSize: size, ...(includeRevision ? { includeRevision } : {}) }
}

// 版本只用于识别翻页期间的变动，不代替权限检查和写入时的锁读。
// 每个容器在本仓清单中唯一。对固定长度的二进制摘要聚合，不依赖扫描顺序或字符串拼接上限。
const REVISION_SQL = `, CASE WHEN COUNT(*)=0 THEN REPEAT('0',64)
  ELSE HEX(BIT_XOR(UNHEX(SHA2(JSON_ARRAY(
    id, warehouse_id, product_id, barcode, remaining_qty, location_id, latest_print_job_id, latest_print_status
  ), 256)))) END AS revision`

// 只在本仓待确认条码上查最新任务。总数和待手动打印数来自同一句查询，
// 即使当前页为空也保留总数。旧版数组无须统计全部条码。
async function readPendingRows(db, scopeWarehouseIds, options) {
  const scope = scopeFilter(effectiveWarehouseScope(scopeWarehouseIds, options.pdaWarehouseId), 'c.warehouse_id')
  const { page, pageSize, includeRevision } = pendingPaging(options)
  const size = pageSize ?? MAX_SIZE
  const offset = page ? (page - 1) * size : 0
  const [rows] = await db.query(
    `WITH pending AS (
       SELECT c.id, pj.id AS latest_print_job_id, pj.status AS latest_print_status
              ${includeRevision ? ', c.warehouse_id, c.product_id, c.barcode, c.remaining_qty, c.location_id' : ''}
       FROM inventory_containers c
       LEFT JOIN LATERAL (
         SELECT j.id, j.status FROM print_jobs j
         WHERE j.ref_type='inventory_container' AND j.ref_id=c.id AND j.warehouse_id=c.warehouse_id
         ORDER BY j.ref_type DESC, j.ref_id DESC, j.id DESC LIMIT 1
       ) pj ON TRUE
       WHERE c.deleted_at IS NULL AND c.status=? AND c.source_type=?
         AND c.transfer_order_id IS NULL${scope.sql}
     ), selected AS (
       SELECT * FROM pending ORDER BY id DESC LIMIT ? OFFSET ?
     )
     SELECT c.id, c.barcode, c.container_type, c.product_id, c.warehouse_id, loc.id AS location_id,
            c.remaining_qty, c.unit, c.source_ref_type, c.created_at,
            p.code AS product_code, p.name AS product_name, w.name AS warehouse_name,
            loc.code AS location_code, parent_c.barcode AS parent_barcode,
            s.latest_print_job_id, s.latest_print_status
            ${page ? ', totals.total, totals.awaiting_print_total' : ''}
            ${includeRevision ? ', totals.revision' : ''}
     FROM ${page ? `(SELECT COUNT(*) AS total, COUNT(CASE WHEN latest_print_status=? THEN 1 END) AS awaiting_print_total
                    ${includeRevision ? REVISION_SQL : ''}
                    FROM pending) totals LEFT JOIN selected s ON TRUE` : 'selected s'}
     LEFT JOIN inventory_containers c ON c.id=s.id
     LEFT JOIN product_items p ON p.id=c.product_id
     LEFT JOIN inventory_warehouses w ON w.id=c.warehouse_id
     LEFT JOIN warehouse_locations loc ON loc.id=c.location_id AND loc.warehouse_id=c.warehouse_id AND loc.deleted_at IS NULL
     LEFT JOIN inventory_containers parent_c ON parent_c.id=c.parent_id AND parent_c.warehouse_id=c.warehouse_id
       AND parent_c.product_id=c.product_id AND parent_c.deleted_at IS NULL
     ORDER BY s.id DESC`,
    [CONTAINER_STATUS.PENDING_PUTAWAY, SOURCE_TYPE.CONTAINER_SPLIT, ...scope.params,
      size, offset, ...(page ? [STATUS.AWAITING_PRINT] : [])],
  )
  const counts = page ? {
    page, pageSize,
    total: Number(rows[0].total),
    ...(includeRevision ? { revision: rows[0].revision } : {}),
    awaitingPrintTotal: Number(rows[0].awaiting_print_total),
  } : null
  return { rows: rows.filter(r => r.id != null), counts }
}

module.exports = { readPendingRows, pendingPaging }
