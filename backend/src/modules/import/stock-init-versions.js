'use strict'

const { createHash } = require('node:crypto')
const { parseSnapshot } = require('./stock-init-evidence')

function initItemVersion(batch, item, scans, bookContainers) {
  const state = [
    item.batch_id, item.id, item.product_id, item.target_qty, item.status, batch.approval_requested_at, [1, 2].includes(Number(batch.status)),
    item.verified_qty, item.zero_confirmed, item.verified_at, parseSnapshot(item.verified_snapshot_json),
    scans.map(s => [s.id, s.entryType, s.containerId, s.barcode, s.locationId, s.locationCode,
      s.qty, s.missingReason, s.printJobId, Boolean(s.labelConfirmedAt)]),
    bookContainers,
  ]
  // 首次送审前保留原摘要，既有核实页面可继续保存。同秒退回也必须重新取版本。
  if (Number(batch.approval_round) > 0) state.push(Number(batch.approval_round))
  return createHash('sha256').update(JSON.stringify(state)).digest('hex')
}

// 调用方按主键升序读出批次的全部原行。逐行追加，避免为每批重新扫描和拼接大段 JSON。
// 审批与落账复核原箱。后来上架的独立箱只影响重新核实，不进入已经核实的审批范围。
function initReviewVersions(batches, items, scans) {
  const hashes = new Map()
  for (const b of batches) {
    hashes.set(Number(b.id), createHash('sha256').update(JSON.stringify([
      'stock_init.review.v1', b.id, b.batch_no, b.warehouse_id, b.mode, b.status,
      b.approval_round, b.approval_requested_at, b.approved_by, b.approved_at, b.reject_reason,
    ])))
  }
  for (const i of items) {
    hashes.get(Number(i.batch_id)).update(JSON.stringify([
      'item', i.id, i.row_index, i.product_id, i.product_code, i.product_name, i.unit, i.item_mode,
      i.target_qty, i.book_qty_snapshot, i.status, i.verified_qty, i.zero_confirmed, i.verified_at, i.verified_snapshot_json,
    ]))
  }
  for (const s of scans) {
    hashes.get(Number(s.batch_id)).update(JSON.stringify([
      'scan', s.id, s.item_id, s.entry_type, s.container_id, s.barcode, s.location_id, s.location_code,
      s.qty, s.missing_reason, s.print_job_id, s.label_confirmed_at, s.scanned_by, s.scanned_at, s.device_id,
    ]))
  }
  const versions = new Map()
  for (const [id, hash] of hashes) versions.set(id, hash.digest('hex'))
  return versions
}

module.exports = { initItemVersion, initReviewVersions }
