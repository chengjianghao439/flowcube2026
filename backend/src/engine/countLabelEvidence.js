'use strict'

const { hasTooManyDecimals } = require('../utils/qtyPrecision')

// 只接受这两种现场建标，来源由调用入口指定，不能使用客户端提交的类型。
function labelSource(refType) {
  if (refType === 'stock_init') return 'import'
  if (refType === 'stockcheck_surplus') return 'stockcheck'
  throw new TypeError('无效的盘点或期初条码来源')
}

// 持有单头和对应扫描记录锁，执行落账时还必须已持有本仓全部相关库存维度锁。
// 同批多箱按容器号一次锁读，核实、审批共享，落账与作废排他。
async function lockCountLabels(conn, owner, labels, { execute = false, discard = new Set() } = {}) {
  if (!labels.length) return
  const { document, refType, changed } = owner
  const byId = new Map(labels.map(label => [Number(label.container_id), label]))
  if (byId.size !== labels.length) throw changed()
  const lock = execute || discard.size ? 'FOR UPDATE OF c FOR SHARE OF loc' : 'FOR SHARE OF c, loc'
  const [rows] = await conn.query(
    `SELECT c.id, c.product_id, c.barcode, c.initial_qty, c.remaining_qty, c.location_id,
            loc.code AS location_code
       FROM inventory_containers c
       LEFT JOIN warehouse_locations loc ON loc.id=c.location_id AND loc.warehouse_id=c.warehouse_id
         AND loc.status=1 AND loc.deleted_at IS NULL
      WHERE c.id IN (?) AND c.warehouse_id=? AND c.status=4 AND c.deleted_at IS NULL
        AND c.source_type=? AND c.source_ref_type=? AND c.source_ref_id=?
        AND c.locked_by_task_id IS NULL AND c.transfer_order_id IS NULL
      ORDER BY c.id ASC ${lock}`,
    [[...byId.keys()], document.warehouse_id, labelSource(refType), refType, document.id],
  )
  if (rows.length !== labels.length) throw changed()
  for (const box of rows) {
    const scan = byId.get(Number(box.id))
    if (!scan || Number(scan.product_id) !== Number(box.product_id) || scan.barcode !== box.barcode ||
        // 原库位停用或改码不阻止撤掉未上架的旧标，但归属、原箱及其数量仍需完整一致。
        !Number(scan.location_id) || Number(scan.location_id) !== Number(box.location_id) ||
        (!discard.has(Number(box.id)) && (!box.location_code || scan.location_code !== box.location_code)) ||
        !(Number(scan.qty) > 0) || hasTooManyDecimals(scan.qty) ||
        Number(scan.qty) !== Number(box.initial_qty) || Number(scan.qty) !== Number(box.remaining_qty)) {
      throw changed()
    }
  }
}

// 先同时锁定保留与移除的原箱，不能将一只箱既保留又作废。返回实际作废的箱号供同事务终止打印。
async function updateCountLabels(conn, owner, kept, removed) {
  const { document, refType, changed } = owner
  const ids = removed.map(s => Number(s.container_id)).sort((a, b) => a - b)
  await lockCountLabels(conn, owner, [...kept, ...removed], { discard: new Set(ids) })
  for (let start = 0; start < ids.length; start += 500) {
    const group = ids.slice(start, start + 500)
    const [result] = await conn.query(
      `UPDATE inventory_containers SET status=3
        WHERE id IN (?) AND warehouse_id=? AND status=4 AND deleted_at IS NULL
          AND source_type=? AND source_ref_type=? AND source_ref_id=?
          AND locked_by_task_id IS NULL AND transfer_order_id IS NULL`,
      [group, document.warehouse_id, labelSource(refType), refType, document.id],
    )
    if (result.affectedRows !== group.length) throw changed()
  }
  return ids
}

module.exports = { lockCountLabels, updateCountLabels, labelSource }
