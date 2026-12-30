'use strict'

const AppError = require('../../utils/AppError')
const { hasTooManyDecimals } = require('../../utils/qtyPrecision')

function parseSnapshot(raw) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { return null }
  }
  return Array.isArray(raw) ? raw : null
}

function mismatch() {
  throw new AppError('期初逐箱记录与核实依据或总量不一致，请退回 PDA 重新核实', 409, 'STOCK_INIT_EVIDENCE_MISMATCH')
}

function units(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) mismatch()
  if (hasTooManyDecimals(value)) mismatch()
  const n = Math.round(Number(value) * 100)
  if (!Number.isSafeInteger(n) || n < 0) mismatch()
  return n
}

function boxId(id, barcode) {
  if (typeof id !== 'number' && !(typeof id === 'string' && /^\d+$/.test(id))) mismatch()
  const cid = Number(id)
  if (!Number.isSafeInteger(cid) || cid <= 0 || typeof barcode !== 'string' || !barcode.trim()) mismatch()
  return cid
}

// 一次按批次读取的明细与逐箱记录。导入目标仅供对照，不替代 PDA 实盘量。
function checkInitEvidence(items, scans) {
  const unconfirmed = scans.filter(s => s.entry_type === 'new_container' && !s.label_confirmed_at)
  if (unconfirmed.length) {
    throw new AppError(`还有 ${unconfirmed.length} 个新建期初条码（如 ${unconfirmed[0].barcode}）未复扫确认标签`, 409, 'STOCK_INIT_LABELS_UNCONFIRMED')
  }

  const result = new Map()
  for (const item of items) {
    const snapshot = parseSnapshot(item.verified_snapshot_json)
    if (!snapshot) {
      throw new AppError(`商品「${item.product_name}」缺少核实依据，请在 PDA 重新核实后再落账`, 409, 'STOCK_INIT_REVERIFY_REQUIRED')
    }
    result.set(Number(item.id), { itemScans: [], snapshot })
  }
  const scanned = new Set()
  for (const scan of scans) {
    const group = result.get(Number(scan.item_id))
    const id = boxId(scan.container_id, scan.barcode)
    if (!group || scanned.has(id)) mismatch()
    scanned.add(id)
    group.itemScans.push(scan)
  }
  for (const item of items) {
    const { itemScans, snapshot } = result.get(Number(item.id))
    const original = new Map()
    for (const box of snapshot) {
      const id = boxId(box?.containerId, box?.barcode)
      if (original.has(id)) mismatch()
      units(box.remainingQty)
      original.set(id, box.barcode)
    }
    if (![0, 1, '0', '1'].includes(item.zero_confirmed)) mismatch()
    const zero = Number(item.zero_confirmed) === 1
    if (!zero && !itemScans.length) mismatch()
    let total = 0
    for (const scan of itemScans) {
      const id = Number(scan.container_id)
      const qty = units(scan.qty)
      if (scan.entry_type === 'new_container') {
        if (zero || qty === 0 || original.has(id)) mismatch()
      } else {
        if (scan.entry_type !== 'existing' && scan.entry_type !== 'missing') mismatch()
        if (!original.has(id)) {
          throw new AppError('存在核实依据之外的已扫条码，请在 PDA 重新核实', 409, 'STOCK_INIT_SNAPSHOT_CHANGED')
        }
        if (original.get(id) !== scan.barcode) mismatch()
        if (scan.entry_type === 'missing') {
          if (qty !== 0 || !String(scan.missing_reason || '').trim()) mismatch()
        } else if (zero) mismatch()
        original.delete(id)
      }
      total += qty
    }
    if (original.size) {
      throw new AppError(`商品「${item.product_name}」有条码未逐箱核实或登记缺失原因，禁止直接清零`, 409, 'STOCK_INIT_UNSCANNED_BOXES_REMAINING')
    }
    if (total !== units(item.verified_qty)) mismatch()
  }
  return result
}

function pendingChanged() {
  return new AppError('期初新标的数量、库位或归属已变化，请核对实物并重新核实', 409, 'STOCK_INIT_PENDING_CHANGED')
}

// 调用前持批次锁和相应明细、扫描锁。落账另先持有全部库存维度锁。
// 同批多箱按容器号一次锁读，只允许同仓、同来源、未被作业占用的待上架期初箱。
async function lockInitLabels(conn, batch, labels, { execute = false, discard = new Set() } = {}) {
  if (!labels.length) return
  const byId = new Map(labels.map(label => [Number(label.container_id), label]))
  if (byId.size !== labels.length) throw pendingChanged()
  const lock = execute || discard.size ? 'FOR UPDATE OF c FOR SHARE OF loc' : 'FOR SHARE OF c, loc'
  const [rows] = await conn.query(
    `SELECT c.id, c.product_id, c.barcode, c.initial_qty, c.remaining_qty, c.location_id,
            loc.code AS location_code
       FROM inventory_containers c
       LEFT JOIN warehouse_locations loc ON loc.id=c.location_id AND loc.warehouse_id=c.warehouse_id
         AND loc.status=1 AND loc.deleted_at IS NULL
      WHERE c.id IN (?) AND c.warehouse_id=? AND c.status=4 AND c.deleted_at IS NULL
        AND c.source_type='import' AND c.source_ref_type='stock_init' AND c.source_ref_id=?
        AND c.locked_by_task_id IS NULL AND c.transfer_order_id IS NULL
      ORDER BY c.id ASC ${lock}`,
    [[...byId.keys()], batch.warehouse_id, batch.id],
  )
  if (rows.length !== labels.length) throw pendingChanged()
  for (const box of rows) {
    const scan = byId.get(Number(box.id))
    if (!scan || Number(scan.product_id) !== Number(box.product_id) || scan.barcode !== box.barcode ||
        // 原库位停用或改码不阻止撤掉未上架的旧标，但归属、原箱及其数量仍需完整一致。
        Number(scan.location_id) !== Number(box.location_id) ||
        (!discard.has(Number(box.id)) && (!box.location_code || scan.location_code !== box.location_code)) ||
        !(Number(scan.qty) > 0) || units(scan.qty) !== units(box.initial_qty) || units(scan.qty) !== units(box.remaining_qty)) {
      throw pendingChanged()
    }
  }
}

// 两条作废路径共用相同来源核对。保留与移除同批锁定，不允许同一只箱同时出现在两组。
async function updateInitLabels(conn, batch, kept, removed) {
  const ids = removed.map(s => Number(s.container_id)).sort((a, b) => a - b)
  await lockInitLabels(conn, batch, [...kept, ...removed], { discard: new Set(ids) })
  for (let start = 0; start < ids.length; start += 500) {
    const group = ids.slice(start, start + 500)
    const [result] = await conn.query(
      `UPDATE inventory_containers SET status=3
        WHERE id IN (?) AND warehouse_id=? AND status=4 AND deleted_at IS NULL
          AND source_type='import' AND source_ref_type='stock_init' AND source_ref_id=?
          AND locked_by_task_id IS NULL AND transfer_order_id IS NULL`,
      [group, batch.warehouse_id, batch.id],
    )
    if (result.affectedRows !== group.length) throw pendingChanged()
  }
  return ids
}

module.exports = { parseSnapshot, checkInitEvidence, lockInitLabels, updateInitLabels }
