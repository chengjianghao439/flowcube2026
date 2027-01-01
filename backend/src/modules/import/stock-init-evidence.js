'use strict'

const AppError = require('../../utils/AppError')
const { lockCountLabels, updateCountLabels } = require('../../engine/countLabelEvidence')
const { hasTooManyDecimals } = require('../../utils/qtyPrecision')

function parseSnapshot(raw) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { return null }
  }
  return Array.isArray(raw) ? raw : null
}

// 实物依据是箱号、确切条码和余量三者。调用方只传已按本仓和商品筛出的当前箱。
function originalBoxChanged(snap, barcode, remainingQty) {
  return snap.barcode !== barcode || Number(snap.remainingQty) !== Number(remainingQty)
}

function changedOriginalBoxes(snapshot, liveById) {
  const changes = []
  for (const snap of snapshot) {
    const containerId = Number(snap.containerId)
    const live = liveById.get(containerId)
    if (live && !originalBoxChanged(snap, live.barcode, live.remainingQty)) continue
    let reason = '已拆箱、耗尽、锁定或离开本仓'
    if (live) {
      const reasons = []
      if (snap.barcode !== live.barcode) reasons.push(`条码已变为 ${live.barcode}`)
      if (Number(snap.remainingQty) !== Number(live.remainingQty)) reasons.push(`当前在库量已变为 ${live.remainingQty}`)
      reason = reasons.join('，')
    }
    changes.push({
      containerId, barcode: snap.barcode, expectedQty: Number(snap.remainingQty),
      currentQty: live ? Number(live.remainingQty) : null, reason,
    })
  }
  return changes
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

  return collectEvidence(items, scans)
}

// 在核实中的行允许保留未复扫标签。正式送审、审批和落账仍只走 checkInitEvidence。
function collectEvidence(items, scans) {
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
      if (original.has(id) || (box.locationCode != null && typeof box.locationCode !== 'string')) mismatch()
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

const invalidRecordCodes = new Set([
  'STOCK_INIT_REVERIFY_REQUIRED', 'STOCK_INIT_EVIDENCE_MISMATCH',
  'STOCK_INIT_SNAPSHOT_CHANGED', 'STOCK_INIT_UNSCANNED_BOXES_REMAINING',
])

// 旧行不可信时仍须能打开、驳回和重核。不能退化成已核实的空快照。
function inspectInitEvidence(item, rows) {
  if (Number(item.status) === 1 && item.verified_qty == null && item.verified_at == null
    && item.verified_snapshot_json == null && !Number(item.zero_confirmed) && !rows.length) {
    return { snapshot: [], evidenceInvalid: false }
  }
  try {
    const { snapshot } = collectEvidence([item], rows).get(Number(item.id))
    return { snapshot, evidenceInvalid: false }
  } catch (error) {
    if (!(error instanceof AppError) || !invalidRecordCodes.has(error.code)) throw error
    return { snapshot: [], evidenceInvalid: true }
  }
}

function pendingChanged() {
  return new AppError('期初新标的数量、库位或归属已变化，请核对实物并重新核实', 409, 'STOCK_INIT_PENDING_CHANGED')
}

function initOwner(batch) {
  return { document: batch, refType: 'stock_init', changed: pendingChanged }
}

function lockInitLabels(conn, batch, labels, options) {
  return lockCountLabels(conn, initOwner(batch), labels, options)
}

function updateInitLabels(conn, batch, kept, removed) {
  return updateCountLabels(conn, initOwner(batch), kept, removed)
}

module.exports = { parseSnapshot, originalBoxChanged, changedOriginalBoxes, checkInitEvidence, inspectInitEvidence, lockInitLabels, updateInitLabels }
