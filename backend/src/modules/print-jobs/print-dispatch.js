const { pool } = require('../../config/db')
const { getHealthMap } = require('./printer-health')
const { heartbeatScore, printerScore, defaultDispatchPolicy } = require('./print-policy')
const { covers } = require('../printer-bindings/coverage')

/** contentType / 业务 type → printer_bindings.print_type */
function normalizeJobType(jobType, contentType) {
  const j = String(jobType || '').trim().toLowerCase()
  if (j === 'container_label') return 'container_label'
  if (j === 'rack_label') return 'rack_label'
  if (j === 'location_label') return 'location_label'
  if (j === 'package_label') return 'package_label'
  if (j === 'pda_label' || j === 'label') return 'product_label'
  // 取货标签（批 B2）：扫盒取货生成的独立取货码，**不得用库存标签假充**
  if (j === 'pick_label') return 'pick_label'
  if (
    ['waybill', 'product_label', 'inventory_label', 'pick_label', 'rack_label', 'container_label', 'package_label', 'location_label'].includes(j)
  ) {
    return j
  }
  const ct = String(contentType || '').toLowerCase()
  if (ct === 'zpl') return 'product_label'
  return j || 'product_label'
}

// 库位沿用原有的同仓货架编码。直接从当前业务对象解析，PDA 不提交区域或设备偏好。
async function sourceAreas(db, warehouseId, rows) {
  if (!warehouseId) return []
  const refs = type => rows.filter(r => r.ref_type === type && r.ref_id).map(r => r.ref_id)
  const racks = refs('warehouse_rack')
  const locations = refs('warehouse_location')
  const containers = refs('inventory_container')
  if (!racks.length && !locations.length && !containers.length) return []
  const parts = [], args = []
  if (racks.length) {
    parts.push('SELECT area_id FROM warehouse_racks WHERE warehouse_id=? AND id IN (?) AND deleted_at IS NULL')
    args.push(warehouseId, racks)
  }
  const fromRack = `JOIN warehouse_racks r ON r.warehouse_id=l.warehouse_id AND r.code=TRIM(l.rack) AND r.deleted_at IS NULL
                    WHERE l.warehouse_id=? AND l.deleted_at IS NULL`
  if (locations.length) {
    parts.push(`SELECT r.area_id FROM warehouse_locations l ${fromRack} AND l.id IN (?)`)
    args.push(warehouseId, locations)
  }
  if (containers.length) {
    parts.push(`SELECT r.area_id FROM inventory_containers c
                JOIN warehouse_locations l ON l.id=c.location_id AND l.warehouse_id=c.warehouse_id
                ${fromRack} AND c.id IN (?) AND c.deleted_at IS NULL`)
    args.push(warehouseId, containers)
  }
  const [areas] = await db.query(parts.join(' UNION '), args)
  return [...new Set(areas.map(r => Number(r.area_id)).filter(Boolean))]
}

async function resolvePrinterForJob({
  warehouseId, jobType, contentType, conn = null, areaIds, sources = [], scopeWarehouseIds = null,
  onlineOnly = false, pinnedId = null, lockTarget = false,
}) {
  const db = conn || pool
  const wh = Number(warehouseId ?? 0)
  if (!Number.isSafeInteger(wh) || wh < 0) return { printerId: null, dispatchReason: null }
  const type = normalizeJobType(jobType, contentType)
  const none = { printerId: null, dispatchReason: null }
  if (Array.isArray(scopeWarehouseIds) && (!scopeWarehouseIds.length || (wh && !scopeWarehouseIds.includes(wh)))) return none

  // 有仓库专属规则时，区域缺口不能回退给公司级打印机。无仓商品只能自动定位到唯一可选仓库。
  const bindingSql =
    `SELECT b.id AS binding_id,b.printer_id,b.warehouse_id,b.area_ids,p.warehouse_id AS owner_wh,p.status,p.client_id,pc.last_seen,
            pc.last_seen >= DATE_SUB(NOW(),INTERVAL 30 SECOND) AND pc.credential_hash IS NOT NULL
            AND pc.revoked_at IS NULL AS online,
            pc.revoked_at IS NOT NULL OR pc.credential_hash IS NULL AS unavailable
     FROM printer_bindings b
     JOIN printers p ON p.id=b.printer_id AND p.type<>3
     LEFT JOIN print_clients pc ON pc.client_id=p.client_id
     WHERE b.print_type=? AND (b.warehouse_id=0 OR b.warehouse_id=? OR ?=0)
       AND (p.warehouse_id IS NULL OR ?=0 OR p.warehouse_id=?)
       AND (b.warehouse_id=0 OR p.warehouse_id IS NULL OR b.warehouse_id=p.warehouse_id)
       AND (pc.warehouse_id IS NULL OR pc.warehouse_id=p.warehouse_id)`
  const params = [type, wh, wh, wh, wh]
  const [rows] = await db.query(bindingSql, params)
  const visible = rows.filter(r => !Array.isArray(scopeWarehouseIds) || scopeWarehouseIds.includes(Number(r.owner_wh)))
  const exact = visible.filter(r => wh ? Number(r.warehouse_id) === wh : !Number(r.warehouse_id))
  let bindings = exact.length ? exact : visible
  // 唯一旧专机停用时，保留公司槽位的同仓机仍按实际归属接单，无仓机仅供不限仓使用。
  // 仅对未改动的原用途生效，不放宽分区或整批改派。额外核对包括主查询过滤掉的配置。
  if (wh && !lockTarget && exact.length === 1
      && exact[0].status === 0 && exact[0].area_ids === null && Number(exact[0].owner_wh) === wh) {
    const company = visible.find(r => Number(r.warehouse_id) === 0
      && (Number(r.owner_wh) === wh || (!Array.isArray(scopeWarehouseIds) && r.owner_wh === null))
      && r.status === 1 && !r.unavailable && r.area_ids === null)
    if (company) {
      const [[legacy]] = await db.query(
        `SELECT COUNT(*)=2 AND SUM(b.id IN (?) AND b.updated_at<=m.executed_at AND p.updated_at<=m.executed_at)=2 AS intact
         FROM printer_bindings b LEFT JOIN printers p ON p.id=b.printer_id
         JOIN db_migrations m ON m.filename='346_preserve_legacy_print_uses.sql'
         WHERE b.print_type=? AND b.warehouse_id IN (0,?)`,
        [[exact[0].binding_id, company.binding_id], type, wh])
      if (legacy.intact) bindings = [company]
    }
  }
  const usable = bindings.filter(r => r.status === 1 && !r.unavailable)
  if (!wh) {
    // 商品没有来源仓。停用占位不计入可选仓，暂时离线的有效设备仍计入，不能按在线状态猜仓。
    const choices = type === 'product_label' ? usable : bindings
    if (new Set(choices.map(r => r.owner_wh)).size > 1) return none
  }
  const needed = areaIds ?? await sourceAreas(db, wh, sources)
  const eligible = usable.filter(r => covers(r.area_ids, needed)
    && (!pinnedId || Number(r.printer_id) === Number(pinnedId)))
  const online = eligible.filter(r => r.online)
  const candidates = online.length || onlineOnly ? online : eligible
  if (!candidates.length) return none

  // 先选在线电脑和准确分区，再按排队量、健康分及固定 ID 排序。整批只选一次。
  const targeted = needed.length ? candidates.filter(r => r.area_ids != null) : []
  const ids = [...new Set((targeted.length ? targeted : candidates).map(r => Number(r.printer_id)))]
  if (ids.length > 1) {
    const [loads] = await db.query(
      'SELECT printer_id,COUNT(*) AS n FROM print_jobs WHERE status IN (0,1) AND printer_id IN (?) GROUP BY printer_id', [ids])
    const load = new Map(loads.map(r => [Number(r.printer_id), Number(r.n)]))
    const health = await getHealthMap(ids, db)
    const policy = defaultDispatchPolicy()
    const score = id => printerScore(health.get(id), heartbeatScore(candidates.find(r => r.printer_id === id)?.last_seen), policy)
    ids.sort((a, b) => (load.get(a) || 0) - (load.get(b) || 0) || score(b) - score(a) || a - b)
  }
  if (lockTarget) {
    // 仅改派时锁定选中的绑定、打印机和电脑。配置或领取正在写入时留到下个周期，避免反向等锁。
    const selected = candidates.find(r => Number(r.printer_id) === ids[0])
    try {
      const [[current]] = await conn.query(bindingSql + ' AND b.id=? FOR SHARE NOWAIT', [...params, selected.binding_id])
      if (!current?.online || current.status !== 1 || current.printer_id !== selected.printer_id
        || current.client_id !== selected.client_id || current.warehouse_id !== selected.warehouse_id
        || current.owner_wh !== selected.owner_wh || !covers(current.area_ids, needed)) return { ...none, targetChanged: true }
    } catch (error) {
      if (error.code === 'ER_LOCK_NOWAIT') return { ...none, targetChanged: true }
      throw error
    }
  }
  return { printerId: ids[0], dispatchReason: ids.length > 1 ? 'load_balance' : 'binding' }
}

module.exports = {
  normalizeJobType,
  resolvePrinterForJob,
}
