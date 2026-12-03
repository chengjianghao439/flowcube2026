/**
 * 打印调度：绑定/兜底 → 当前系统负载 → 设备分（错误率/延迟/心跳）→ 自适应探索选次优（策略见 print-policy 环境变量）
 */
const { pool } = require('../../config/db')
const { getHealthMap } = require('./printer-health')
const {
  heartbeatScore,
  printerScore,
  computeExplorationRate,
  pickWithExploration,
  defaultDispatchPolicy,
} = require('./print-policy')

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

/** 专用绑定无配置时回退到 inventory_label，兼容旧配置仅绑「库存标签机」 */
function bindingFallbackChain(primary) {
  const map = {
    rack_label: ['rack_label', 'inventory_label'],
    container_label: ['container_label', 'inventory_label'],
    location_label: ['location_label', 'inventory_label'],
    package_label: ['package_label'],
    // 取货标签：优先专用绑定，未配置时回退「库存标签机」——与收货标签同一约定
    pick_label: ['pick_label', 'inventory_label'],
    waybill: ['waybill'],
    product_label: ['product_label'],
    inventory_label: ['inventory_label'],
  }
  return map[primary] || [primary]
}

/**
 * 取指定用途的绑定候选。
 *
 * INNER JOIN printers 是必须的：绑定表无外键约束，可能残留指向已删除打印机的悬空记录；
 * 若把它们当作候选返回，会让候选集「非空但全部不可用」，从而跳过后续 binding fallback 链，
 * 最终兜底到全库第一台打印机 —— 表现为绑定配置整体失效、跨仓库出纸。
 * 同理排除已停用（status<>1）的打印机，让解析继续沿 fallback 链走到真正可用的机器。
 */
async function fetchBindingCandidates(printType, whNum, db = pool) {
  const params = [printType]
  let sql = `SELECT b.printer_id, b.warehouse_id FROM printer_bindings b
     INNER JOIN printers p ON p.id = b.printer_id AND p.status = 1
     WHERE b.print_type = ?`
  if (whNum) {
    sql += ` AND (b.warehouse_id = 0 OR b.warehouse_id = ?)`
    params.push(whNum)
  } else {
    sql += ` AND b.warehouse_id = 0`
  }
  if (whNum) {
    sql += ` ORDER BY CASE WHEN b.warehouse_id = ? THEN 0 ELSE 1 END, b.printer_id ASC`
    params.push(whNum)
  } else {
    sql += ` ORDER BY b.printer_id ASC`
  }
  const [bindRows] = await db.query(sql, params)
  if (whNum) {
    const exactIds = bindRows
      .filter((r) => Number(r.warehouse_id) === whNum)
      .map((r) => Number(r.printer_id))
      .filter(Boolean)
    if (exactIds.length) return exactIds
  }
  return bindRows.map((r) => Number(r.printer_id)).filter(Boolean)
}

function printerTypeForContentType(contentType) {
  const ct = String(contentType || '').toLowerCase()
  if (ct === 'zpl') return 1
  if (ct === 'html' || ct === 'pdf') return 3
  return 1
}

async function fetchHeartbeatMap(printerIds, db = pool) {
  const ids = [...new Set(printerIds.map(Number).filter((n) => n > 0))]
  if (!ids.length) return new Map()
  const [rows] = await db.query(
    `SELECT p.id, pc.last_seen
     FROM printers p
     LEFT JOIN print_clients pc ON pc.client_id = p.client_id
     WHERE p.id IN (${ids.map(() => '?').join(',')})`,
    ids,
  )
  return new Map(rows.map((r) => [Number(r.id), r.last_seen]))
}

/**
 * @param {{
 *   warehouseId?: number|null,
 *   jobType?: string|null,
 *   contentType?: string,
 *   requireBinding?: boolean,
 *   allowBindingFallback?: boolean,
 *   conn?: object|null,
 * }} opts
 * @returns {Promise<{ printerId: number|null, dispatchReason: string|null, explorationRate?: number }>}
 */
async function resolvePrinterForJob({ warehouseId, jobType, contentType, requireBinding = false, allowBindingFallback = true, conn = null }) {
  const db = conn || pool
  const wh = warehouseId != null && warehouseId !== '' ? Number(warehouseId) : null
  const ptype = normalizeJobType(jobType, contentType)
  const whNum = Number.isFinite(wh) && wh > 0 ? wh : null

  let candidates = []
  let fromBinding = false

  if (ptype) {
    const chain = allowBindingFallback ? bindingFallbackChain(ptype) : [ptype]
    for (const pt of chain) {
      const ids = await fetchBindingCandidates(pt, whNum, db)
      if (ids.length) {
        candidates = ids
        fromBinding = true
        break
      }
    }
  }

  if (!candidates.length && requireBinding) {
    return { printerId: null, dispatchReason: null }
  }

  if (!candidates.length) {
    const type = printerTypeForContentType(contentType)
    const params = [type]
    let sql = `SELECT p.id FROM printers p
     WHERE p.status = 1 AND p.type = ?`
    if (whNum) {
      sql += ' AND (p.warehouse_id IS NULL OR p.warehouse_id = ?)'
      params.push(whNum)
    }
    sql += ' ORDER BY p.id ASC LIMIT 16'
    const [rows] = await db.query(sql, params)
    candidates = rows.map((r) => Number(r.id))
  }

  if (!candidates.length) return { printerId: null, dispatchReason: null }

  const uniq = [...new Set(candidates)]
  const dispatchPolicy = defaultDispatchPolicy()
  const healthMap = await getHealthMap(uniq, db)
  const explorationRate = computeExplorationRate(healthMap, uniq, dispatchPolicy)
  const hbMap = await fetchHeartbeatMap(uniq, db)

  const [loads] = await db.query(
    `SELECT printer_id, COUNT(*) AS load_cnt
     FROM print_jobs
     WHERE status IN (0, 1) AND printer_id IN (${uniq.map(() => '?').join(',')})
     GROUP BY printer_id`,
    uniq,
  )
  const loadMap = new Map(loads.map((r) => [Number(r.printer_id), Number(r.load_cnt)]))

  uniq.sort((a, b) => {
    const la = loadMap.get(a) ?? 0
    const lb = loadMap.get(b) ?? 0
    if (la !== lb) return la - lb
    const ha = healthMap.get(a)
    const hb = healthMap.get(b)
    const sa = printerScore(ha, heartbeatScore(hbMap.get(a)), dispatchPolicy)
    const sb = printerScore(hb, heartbeatScore(hbMap.get(b)), dispatchPolicy)
    if (sb !== sa) return sb - sa
    return a - b
  })

  const [onlineRows] = await db.query(
    `SELECT id FROM printers WHERE status = 1 AND id IN (${uniq.map(() => '?').join(',')})`,
    uniq,
  )
  const onlineSet = new Set(onlineRows.map((r) => Number(r.id)))
  const onlineOrdered = uniq.filter((id) => onlineSet.has(id))

  if (!onlineOrdered.length) return { printerId: null, dispatchReason: null }

  const chosen = pickWithExploration(onlineOrdered, explorationRate)
  const multi = uniq.length > 1
  const dispatchReason = fromBinding
    ? (multi ? 'load_balance' : 'binding')
    : (multi ? 'load_balance' : 'fallback')

  return { printerId: chosen, dispatchReason, explorationRate }
}

module.exports = {
  normalizeJobType,
  resolvePrinterForJob,
}
