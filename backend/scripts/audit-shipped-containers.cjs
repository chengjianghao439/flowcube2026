'use strict'

// 按任务创建时间取两类日志都应保留的交集。起点由数据库给出，不依赖运行脚本的主机时间。
function retentionDays(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 180
}

// 先按任务明细解析唯一的来源单价。聚合后再关联 PICK，避免历史重复来源放大数量。
// 价格和数量均留在 MySQL DECIMAL 上核对，同箱多笔同价可以合并，不同单价不得抵销。
const evidenceSql = `WITH shipped AS (
    SELECT id,task_type,warehouse_id,sale_order_id,return_id
      FROM warehouse_tasks WHERE status=7 AND deleted_at IS NULL AND created_at>=?
  ), source_lines AS (
    SELECT t.id,t.warehouse_id,i.id item_id,i.product_id,i.required_qty,i.picked_qty,
      CASE WHEN COUNT(COALESCE(o.id,p.id,r.id))=1
           THEN MIN(COALESCE(o.unit_price,p.unit_price,r.unit_price)) END unit_price
    FROM shipped t
    LEFT JOIN warehouse_task_items i ON i.task_id=t.id
    LEFT JOIN sale_order_items o ON t.task_type='sale_out' AND o.order_id=t.sale_order_id
      AND o.warehouse_id=t.warehouse_id AND o.product_id=i.product_id
    LEFT JOIN purchase_return_items p ON t.task_type='purchase_return' AND p.return_id=t.return_id
      AND p.product_id=i.product_id AND (i.purchase_return_item_id IS NULL OR p.id=i.purchase_return_item_id)
    LEFT JOIN sale_return_items r ON t.task_type='sale_return_out' AND r.return_id=t.return_id
      AND r.product_id=i.product_id AND (i.sale_return_item_id IS NULL OR r.id=i.sale_return_item_id)
    GROUP BY t.id,t.warehouse_id,i.id,i.product_id,i.required_qty,i.picked_qty
  ), picks AS (
    SELECT t.id,t.warehouse_id,s.item_id,s.product_id,s.container_id,l.unit_price,
      SUM(s.qty) qty,MAX(s.qty<=0 OR s.container_id=0 OR l.unit_price IS NULL) invalid_source
    FROM shipped t JOIN scan_logs s ON s.task_id=t.id AND COALESCE(s.scan_purpose,1)=1
    LEFT JOIN source_lines l ON l.id=t.id AND l.item_id=s.item_id AND l.product_id=s.product_id
    GROUP BY t.id,t.warehouse_id,s.item_id,s.product_id,s.container_id,l.unit_price
  ), line_issues AS (
    SELECT l.id,l.warehouse_id,l.product_id,l.item_id,NULL container_id,'pick_line' reason,
      l.required_qty expected_qty,COALESCE(SUM(p.qty),0) observed_qty
    FROM source_lines l LEFT JOIN picks p ON p.id=l.id AND p.item_id=l.item_id AND p.product_id=l.product_id
    GROUP BY l.id,l.warehouse_id,l.item_id,l.product_id,l.required_qty,l.picked_qty
    HAVING l.item_id IS NULL OR l.picked_qty<=0 OR l.picked_qty<>l.required_qty OR l.picked_qty<>COALESCE(SUM(p.qty),0)
  ), movements AS (
    SELECT id,warehouse_id,product_id,container_id,unit_price,qty picked,0 moved,invalid_source,0 bad_dimension,0 bad_delta
      FROM picks
    UNION ALL
    SELECT t.id,t.warehouse_id,m.product_id,m.container_id,m.unit_price,0,m.quantity,0,
      (m.warehouse_id<>t.warehouse_id OR m.container_id IS NULL OR m.type<>2
        OR NOT (m.log_source_type <=> 'sale_task') OR NOT (m.log_source_ref_id <=> t.id)),
      (m.quantity<=0 OR m.after_qty<0 OR NOT (m.before_qty-m.after_qty <=> m.quantity))
    FROM inventory_logs m JOIN shipped t ON t.id=m.ref_id
    WHERE m.ref_type='warehouse_task' AND m.move_type=8
  ), prices AS (
    SELECT id,warehouse_id,product_id,container_id,unit_price,SUM(picked) picked,SUM(moved) moved,
      MAX(invalid_source) invalid_source,MAX(bad_dimension) bad_dimension,MAX(bad_delta) bad_delta
    FROM movements GROUP BY id,warehouse_id,product_id,container_id,unit_price
  ), boxes AS (
    SELECT id,warehouse_id,product_id,NULL item_id,container_id,
      CASE WHEN MAX(bad_dimension) THEN 'log_dimension'
           WHEN MAX(bad_delta) THEN 'log_delta'
           WHEN MAX(invalid_source) THEN 'pick_source'
           WHEN SUM(picked)<>SUM(moved) THEN 'box_quantity'
           WHEN MAX(picked<>moved) THEN 'box_price' END reason,
      SUM(picked) expected_qty,SUM(moved) observed_qty
    FROM prices GROUP BY id,warehouse_id,product_id,container_id
  ), findings AS (
    SELECT * FROM line_issues
    UNION ALL
    SELECT * FROM boxes WHERE reason IS NOT NULL
  )
  SELECT findings.*,COUNT(*) OVER() AS finding_count FROM findings
  ORDER BY id,product_id,item_id,container_id LIMIT 100`

async function scanShippedContainers(conn) {
  const days = Math.min(retentionDays(process.env.SCAN_LOG_TTL_DAYS),retentionDays(process.env.INVENTORY_LOG_TTL_DAYS))
  const [[window]] = await conn.query(
    `SELECT DATE_FORMAT(DATE_SUB(NOW(),INTERVAL ? DAY),'%Y-%m-%d %H:%i:%s') AS cutoff,
        COUNT(*) total,COUNT(CASE WHEN created_at>=DATE_SUB(NOW(),INTERVAL ? DAY) THEN 1 END) covered
       FROM warehouse_tasks WHERE status=7 AND deleted_at IS NULL`, [days,days])
  if (!window.cutoff) throw new Error('扫码与库存流水的共同保留期无效')
  const [rows] = Number(window.covered) ? await conn.query(evidenceSql, [window.cutoff]) : [[]]
  return {
    window_days: days, cutoff: window.cutoff, covered_tasks: Number(window.covered),
    outside_window: Number(window.total) - Number(window.covered), count: Number(rows[0]?.finding_count || 0),
    samples: rows.map(row => {
      const sample = { ...row }
      delete sample.finding_count
      return sample
    }),
  }
}

module.exports = { retentionDays, scanShippedContainers }
