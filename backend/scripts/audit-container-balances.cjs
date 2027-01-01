'use strict'

const { retentionDays } = require('./audit-shipped-containers.cjs')

// 保留原扫描的全部候选。普通库存码、负量和证据不完整的盒均须复核。
const candidates = 'deleted_at IS NULL AND (remaining_qty<0 OR remaining_qty>initial_qty)'

// 同一来源串行拆分。一份转移先写来源、后写目标，两行之间可以夹有别的来源。
// 不凭备注或同数量匹配，避免等量多箱相乘或单边流水被多次使用。
const evidenceSql = `WITH review AS (
    SELECT id,barcode,container_type,status,initial_qty,remaining_qty,product_id,warehouse_id,
           source_type,source_ref_type,source_ref_id,created_at,has_transfer_history
      FROM inventory_containers WHERE ${candidates}
  ), boxes AS (
    SELECT * FROM review
     WHERE container_type=2 AND barcode LIKE 'B%' AND status=1 AND initial_qty>=0 AND remaining_qty>0
       AND has_transfer_history=0 AND created_at BETWEEN DATE_SUB(NOW(), INTERVAL ? DAY) AND NOW()
       AND ((source_type='manual' AND source_ref_type='plastic_box_create' AND source_ref_id IS NULL AND initial_qty=0)
         OR (source_type='container_split' AND source_ref_type='container_split' AND source_ref_id>0 AND initial_qty>0))
  ), sources AS (
    SELECT DISTINCT l.ref_id FROM boxes b JOIN inventory_logs l ON l.container_id=b.id
     WHERE l.ref_type='container_split' AND l.ref_id>0
  ), sequence_rows AS (
    SELECT l.id,l.container_id,l.ref_id,l.product_id,l.warehouse_id,l.operator_id,
           l.before_qty,l.after_qty,l.quantity,l.move_type,l.type,l.log_source_type,l.log_source_ref_id,l.created_at,
           ROW_NUMBER() OVER (PARTITION BY l.ref_id ORDER BY l.id) seq,
           COUNT(*) OVER (PARTITION BY l.ref_id) leg_count
      FROM sources s JOIN inventory_logs l ON l.ref_id=s.ref_id AND l.ref_type='container_split'
  ), pairs AS (
    SELECT a.id sent,z.id received,a.container_id src,z.container_id dst,a.quantity,a.leg_count,
           src.container_type src_kind,src.initial_qty src_initial,
           COUNT(*) OVER (PARTITION BY a.ref_id) pair_count,
           SUM(a.quantity) OVER (PARTITION BY a.ref_id) transferred
      FROM sequence_rows a JOIN sequence_rows z ON z.ref_id=a.ref_id AND z.seq=a.seq+1
      JOIN inventory_containers src ON src.id=a.ref_id AND src.deleted_at IS NULL
      JOIN inventory_containers dst ON dst.id=z.container_id AND dst.deleted_at IS NULL
     WHERE MOD(a.seq,2)=1 AND a.container_id=a.ref_id AND z.container_id<>a.ref_id
       AND a.quantity=z.quantity AND a.quantity>0 AND a.operator_id=z.operator_id
       AND a.created_at>=src.created_at AND z.created_at>=dst.created_at AND z.created_at BETWEEN a.created_at AND NOW()
       AND a.before_qty=a.after_qty AND a.before_qty=z.before_qty AND z.before_qty=z.after_qty
       AND a.type=3 AND z.type=3 AND a.move_type=12 AND z.move_type=12
       AND a.log_source_type='container_split' AND z.log_source_type='container_split'
       AND a.log_source_ref_id=a.ref_id AND z.log_source_ref_id=a.ref_id
       AND src.product_id=a.product_id AND dst.product_id=a.product_id AND a.product_id=z.product_id
       AND src.warehouse_id=a.warehouse_id AND dst.warehouse_id=a.warehouse_id AND a.warehouse_id=z.warehouse_id
       AND ((src.container_type=1 AND src.status=2 AND src.remaining_qty=0
             AND (dst.container_type=2 OR (dst.container_type=1 AND dst.source_type='container_split'
                  AND dst.source_ref_id=src.id AND dst.initial_qty=a.quantity)))
         OR (src.container_type=2 AND dst.container_type=1 AND dst.source_type='container_split'
             AND dst.source_ref_id=src.id AND dst.initial_qty=a.quantity))
  ), validated AS (
    SELECT * FROM pairs WHERE pair_count*2=leg_count AND (src_kind=2 OR transferred=src_initial)
  ), movements AS (
    SELECT received log_id,quantity delta FROM validated WHERE src_kind=1
    UNION ALL
    SELECT sent,-quantity FROM validated WHERE src_kind=2
  ), history AS (
    SELECT b.id,b.remaining_qty,b.initial_qty,b.source_ref_id,l.id log_id,l.ref_id,m.delta,
           ROW_NUMBER() OVER (PARTITION BY b.id ORDER BY l.id) seq,
           SUM(m.delta) OVER (PARTITION BY b.id ORDER BY l.id) running
      FROM boxes b JOIN inventory_logs l ON l.container_id=b.id
      LEFT JOIN movements m ON m.log_id=l.id AND l.created_at>=b.created_at
  ), explained AS (
    SELECT id FROM history GROUP BY id
     HAVING COUNT(delta)=COUNT(*) AND MIN(running)>=0 AND SUM(delta)=MAX(remaining_qty)
        AND MAX(CASE WHEN seq=1 AND (initial_qty=0 OR (source_ref_id=ref_id AND delta=initial_qty)) THEN 1 ELSE 0 END)=1
  )
  SELECT r.id,r.barcode,r.status,r.initial_qty,r.remaining_qty,COUNT(*) OVER () finding_count
    FROM review r LEFT JOIN explained e ON e.id=r.id WHERE e.id IS NULL ORDER BY r.id LIMIT 100`

async function scanContainerBalances(conn) {
  const days = retentionDays(process.env.INVENTORY_LOG_TTL_DAYS)
  const [[total]] = await conn.query(`SELECT COUNT(*) n FROM inventory_containers WHERE ${candidates}`)
  const reviewed = Number(total.n)
  const [rows] = reviewed ? await conn.query(evidenceSql, [days]) : [[]]
  const count = Number(rows[0]?.finding_count || 0)
  return {
    window_days: days, reviewed, explained: reviewed - count, count,
    samples: rows.map(row => {
      const sample = { ...row }
      delete sample.finding_count
      return sample
    }),
  }
}

module.exports = { scanContainerBalances }
