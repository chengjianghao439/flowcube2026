'use strict'
// 生产可用的只读检查；完整异常计数、有界样本，任何 SQL 失败显式记为 error。
const path = require('node:path')
const { reservationDocumentDelta } = require('./audit-reservation-ledger.cjs')
const { scanPurchasePayables } = require('./audit-purchase-payables.cjs')
const { scanShippedContainers } = require('./audit-shipped-containers.cjs')
const { scanOrdinaryReceivables } = require('./audit-ordinary-receivables.cjs')
const { saleReceivableProjection } = require('./audit-sale-receivables.cjs')
const { advanceRefundJoins, refundOrderJoin, advanceRefundTotals } = require('../src/modules/payments/advance-refund-proof')
const tables = ['sale_orders', 'sale_order_items', 'warehouse_tasks', 'warehouse_task_items',
  'sale_order_adjustments', 'sale_order_adjustment_items', 'sale_order_adjustment_container_returns',
  'purchase_orders', 'purchase_order_items', 'purchase_return_items', 'inbound_tasks', 'inbound_task_items',
  'sale_dispatch_groups', 'sale_dispatch_component_money', 'sale_commercial_groups', 'sale_commercial_refund_receipts',
  'sale_return_items', 'return_task_items', 'sale_ordinary_return_bases', 'sale_ordinary_return_receipts',
  'payment_records', 'payment_entries', 'payment_receipts', 'payment_adjustments', 'party_ledger_events',
  'reconciliation_statements', 'reconciliation_statement_items',
  'sale_returns', 'purchase_returns', 'return_tasks', 'refund_orders', 'fin_invoices',
  'acct_vouchers', 'acct_voucher_entries', 'finance_accounts', 'finance_account_transactions',
  'inventory_containers', 'inventory_stock', 'scan_logs', 'inventory_logs', 'stock_reservations', 'sale_order_expected_bindings', 'transfer_orders',
  'inventory_checks', 'inventory_disposal_orders', 'expense_claims', 'hr_payrolls', 'fixed_assets']
const checks = []
const add = (id, sql, interpretation = 'mismatch') => checks.push({ id, sql, interpretation })

for (const type of ['sale', 'purchase']) {
  add(`${type}_header_items`, `SELECT o.id,o.order_no,o.total_amount,COALESCE(i.amount,0) item_amount
    FROM ${type}_orders o LEFT JOIN (SELECT order_id,SUM(amount) amount FROM ${type}_order_items GROUP BY order_id)i ON i.order_id=o.id
    WHERE o.deleted_at IS NULL AND ABS(o.total_amount-COALESCE(i.amount,0))>0.01`)
  add(`${type}_line_amount`, `SELECT id,order_id,quantity,unit_price,amount FROM ${type}_order_items WHERE ABS(amount-quantity*unit_price)>0.01`)
  add(`${type}_line_orphan`, `SELECT i.id,i.order_id FROM ${type}_order_items i LEFT JOIN ${type}_orders o ON o.id=i.order_id WHERE o.id IS NULL`)
}
add('payment_source_identity', `SELECT p.id,p.type,p.order_id,p.order_no,
  CASE WHEN p.type=2 THEN s.order_no ELSE b.order_no END source_no
  FROM payment_records p LEFT JOIN sale_orders s ON p.type=2 AND s.id=p.order_id
  LEFT JOIN purchase_orders b ON p.type=1 AND b.id=p.order_id WHERE p.order_id IS NOT NULL
  AND (CASE WHEN p.type=2 THEN s.id ELSE b.id END IS NULL OR p.order_no<>CASE WHEN p.type=2 THEN s.order_no ELSE b.order_no END)`)
// 与单据往来账和授信同源。手工账款保留明确编号，原单与账款冲突须独立报告。
const paymentOwners = `owners AS (
  SELECT p.id,p.type,p.order_id,p.party_id,
    COALESCE(s.customer_id,b.supplier_id) source_id,
    COALESCE(s.customer_id,b.supplier_id,p.party_id) owner_id
  FROM payment_records p
  LEFT JOIN sale_orders s ON p.type=2 AND s.id=p.order_id
  LEFT JOIN purchase_orders b ON p.type=1 AND b.id=p.order_id
)`
add('payment_party_identity', `WITH ${paymentOwners}
  SELECT id,type,order_id,party_id,source_id FROM owners
  WHERE type NOT IN (1,2) OR party_id<=0 OR source_id<=0 OR party_id<>source_id`)
// 调账按账款归并，冲销单保留但不参与生效调整的归属核对。
add('payment_adjustment_identity', `WITH ${paymentOwners}, active AS (
    SELECT payment_record_id id,MIN(party_type) min_type,MAX(party_type) max_type,
      MIN(party_id) min_party,MAX(party_id) max_party,COUNT(*) adjustments
    FROM payment_adjustments WHERE status=1 AND payment_record_id IS NOT NULL GROUP BY payment_record_id
  )
  SELECT a.*,p.type,p.owner_id FROM active a LEFT JOIN owners p ON p.id=a.id
  WHERE p.id IS NULL OR a.min_type<>p.type OR a.max_type<>p.type OR a.min_party<=0
    OR a.min_party<>a.max_party OR a.min_party<>p.owner_id`)
add('receipt_entry_identity', `WITH ${paymentOwners}
  SELECT e.id,e.record_id,e.receipt_id,p.type record_type,r.type receipt_type,p.owner_id,r.party_id
  FROM payment_entries e LEFT JOIN payment_receipts r ON r.id=e.receipt_id
  LEFT JOIN owners p ON p.id=e.record_id
  WHERE e.receipt_id IS NOT NULL AND (r.id IS NULL OR r.deleted_at IS NOT NULL OR p.id IS NULL
    OR r.type<>p.type OR NOT (r.party_id<=>p.owner_id))`)
// 无编号的历史抬头允许全部未归属或全部同一单位。只看 MIN/MAX 会漏掉部分 NULL。
add('statement_party_identity', `WITH ${paymentOwners}, member_owners AS (
    SELECT i.statement_id,COUNT(*) members,COUNT(p.owner_id) known_members,
      MIN(p.type) min_type,MAX(p.type) max_type,MIN(p.owner_id) min_party,MAX(p.owner_id) max_party
    FROM reconciliation_statement_items i JOIN owners p ON p.id=i.record_id GROUP BY i.statement_id
  )
  SELECT s.id,s.type,s.party_id,m.members,m.known_members,m.min_type,m.max_type,m.min_party,m.max_party
  FROM reconciliation_statements s JOIN member_owners m ON m.statement_id=s.id
  WHERE s.deleted_at IS NULL AND (s.type<>m.min_type OR s.type<>m.max_type OR m.min_party<>m.max_party
    OR (m.known_members>0 AND m.known_members<m.members)
    OR (s.party_id IS NOT NULL AND NOT (s.party_id<=>m.min_party)))`)
// 原账与流水都是 DECIMAL 定点值，直接按原精度比较。明细乘单价等需分摊的估算另按各自规则核查。
add('payment_arithmetic', `SELECT id,type,total_amount,paid_amount,balance,status FROM payment_records
  WHERE balance<>GREATEST(0,total_amount-paid_amount) OR total_amount<0 OR paid_amount<0
  OR status<>CASE WHEN paid_amount>=total_amount THEN 3 WHEN paid_amount>0 THEN 2 ELSE 1 END`)
add('payment_entries_total', `SELECT p.id,p.paid_amount,COALESCE(e.amount,0) entry_amount FROM payment_records p
  LEFT JOIN (SELECT record_id,SUM(amount) amount FROM payment_entries GROUP BY record_id)e ON e.record_id=p.id
  WHERE p.paid_amount<>COALESCE(e.amount,0)`)
add('payment_entry_orphan', `SELECT e.id,e.record_id FROM payment_entries e LEFT JOIN payment_records p ON p.id=e.record_id WHERE p.id IS NULL`)
add('sale_shipping_projection', `SELECT i.order_id,i.product_id,i.warehouse_id,i.shipped_qty,COALESCE(t.shipped_qty,0) task_shipped_qty
  FROM (SELECT order_id,product_id,warehouse_id,SUM(shipped_qty) shipped_qty FROM sale_order_items GROUP BY order_id,product_id,warehouse_id)i
  LEFT JOIN (SELECT w.sale_order_id,w.warehouse_id,x.product_id,SUM(x.picked_qty) shipped_qty
    FROM warehouse_tasks w JOIN warehouse_task_items x ON x.task_id=w.id
    WHERE w.task_type='sale_out' AND w.status=7 AND w.deleted_at IS NULL GROUP BY w.sale_order_id,w.warehouse_id,x.product_id)t
    ON t.sale_order_id=i.order_id AND t.warehouse_id=i.warehouse_id AND t.product_id=i.product_id
  WHERE ABS(i.shipped_qty-COALESCE(t.shipped_qty,0))>0.0001`)
add('shipped_task_source', `SELECT w.id,w.task_no,w.sale_order_id,x.product_id FROM warehouse_tasks w
  JOIN warehouse_task_items x ON x.task_id=w.id LEFT JOIN sale_order_items i
  ON i.order_id=w.sale_order_id AND i.warehouse_id=w.warehouse_id AND i.product_id=x.product_id
  WHERE w.task_type='sale_out' AND w.status=7 AND w.deleted_at IS NULL AND i.id IS NULL`)
checks.push({ id: 'shipped_container_evidence', interpretation: 'review_source_completeness', scan: scanShippedContainers })
add('sale_receivable_projection', saleReceivableProjection, 'review_source_completeness')
checks.push({ id: 'ordinary_receivable_proof', interpretation: 'review_source_completeness', scan: scanOrdinaryReceivables })
// 混单按行验证。旧检查的缺行、错单、错品仍覆盖历史任务。新增的采购头与仓库核对只约束有效任务。
const inboundPurchaseLink = `SELECT t.id,t.task_no,i.id item_id,t.purchase_order_id header_purchase_id,
    i.purchase_order_id,i.purchase_item_id,p.order_id item_purchase_id,t.status task_status
  FROM inbound_tasks t JOIN inbound_task_items i ON i.task_id=t.id
  LEFT JOIN purchase_order_items p ON p.id=i.purchase_item_id
  LEFT JOIN purchase_orders o ON o.id=i.purchase_order_id
  WHERE t.deleted_at IS NULL AND (
    i.purchase_order_id IS NULL OR i.purchase_item_id IS NULL OR p.id IS NULL
    OR p.order_id<>i.purchase_order_id OR p.product_id<>i.product_id
    OR (t.status<>5 AND (o.id IS NULL OR o.deleted_at IS NOT NULL OR o.warehouse_id<>t.warehouse_id)))`

// 保留旧单号核对。无源历史仅有文本号时不反推原采购。按退货头计数，多条异常行只报一次。
const purchaseReturnSource = `SELECT r.id,r.return_no,r.purchase_order_id source_id,r.purchase_order_no source_no,r.status
  FROM purchase_returns r LEFT JOIN purchase_orders o ON o.id=r.purchase_order_id
  WHERE r.deleted_at IS NULL AND (
    (r.purchase_order_id IS NOT NULL AND (o.id IS NULL OR o.order_no<>r.purchase_order_no))
    OR (r.status<>4 AND (
      (r.purchase_order_id IS NOT NULL AND (
        o.deleted_at IS NOT NULL OR o.supplier_id<>r.supplier_id OR o.warehouse_id<>r.warehouse_id))
      OR EXISTS (SELECT 1 FROM purchase_return_items i LEFT JOIN purchase_order_items p ON p.id=i.purchase_item_id
        WHERE i.return_id=r.id AND (
          (r.purchase_order_id IS NULL AND i.purchase_item_id IS NOT NULL)
          OR (r.purchase_order_id IS NOT NULL AND (p.id IS NULL OR p.order_id<>r.purchase_order_id OR p.product_id<>i.product_id))))
    )))`

// 与收货结算的来源检查一致。原始量价只用于筛出疑点，不能代替冻结预算的分摊或补齐历史凭据。
// 先按来源汇总，UNION 将多条异常证据归到一张原单，避免每张差异单都遍历收货和采购退货明细。
// 原大于一分的异常全部保留。仅在旧口径整分且来源明确时，把刚好一分的差额也作为异常。
add('purchase_payable_projection', `WITH bad_inbound AS (
    SELECT DISTINCT b.purchase_order_id,b.item_purchase_id,b.header_purchase_id
    FROM (${inboundPurchaseLink}) b WHERE b.task_status<>5
  ), bad_return AS (
    SELECT DISTINCT r.id,r.source_id FROM (${purchaseReturnSource}) r WHERE r.status=3
  ), review_orders AS (
    SELECT purchase_order_id id FROM bad_inbound
    UNION SELECT item_purchase_id FROM bad_inbound
    UNION SELECT header_purchase_id FROM bad_inbound WHERE purchase_order_id IS NULL
    UNION SELECT source_ref_id FROM inventory_containers WHERE source_ref_type='purchase_order'
      AND deleted_at IS NULL AND status<>3 AND inbound_task_item_id IS NULL
    UNION SELECT source_id FROM bad_return
    UNION SELECT pi.order_id FROM bad_return r JOIN purchase_return_items ri ON ri.return_id=r.id
      JOIN purchase_order_items pi ON pi.id=ri.purchase_item_id
  )
  SELECT d.id,d.order_no,d.payment_id,d.recorded_amount,
    CASE WHEN d.review_reason IS NULL THEN d.projected END expected_amount,d.review_reason
  FROM (
    SELECT x.*,CASE
      WHEN x.frozen=1 THEN 'frozen_cash_basis'
      WHEN x.deleted_at IS NOT NULL OR bad.id IS NOT NULL THEN 'source_identity'
      WHEN x.gross<>ROUND(x.gross,2) OR x.credit<>ROUND(x.credit,2)
        OR x.recorded_amount<>ROUND(x.recorded_amount,2) THEN 'legacy_precision'
      ELSE NULL END review_reason
    FROM (SELECT o.id,o.order_no,o.deleted_at,o.cash_basis IS NOT NULL frozen,p.id payment_id,p.total_amount recorded_amount,
      COALESCE(i.gross,0) gross,COALESCE(r.amount,0) credit,
      GREATEST(0,COALESCE(i.gross,0)-COALESCE(r.amount,0)) projected FROM purchase_orders o
      LEFT JOIN (SELECT ti.purchase_order_id,SUM(ti.putaway_qty*pi.unit_price) gross FROM inbound_tasks t
        JOIN inbound_task_items ti ON ti.task_id=t.id JOIN purchase_order_items pi ON pi.id=ti.purchase_item_id
        WHERE t.deleted_at IS NULL AND t.status<>5 AND t.audit_status=1 GROUP BY ti.purchase_order_id)i ON i.purchase_order_id=o.id
      LEFT JOIN (SELECT purchase_order_id,SUM(total_amount) amount FROM purchase_returns WHERE status=3 AND deleted_at IS NULL GROUP BY purchase_order_id)r ON r.purchase_order_id=o.id
      LEFT JOIN payment_records p ON p.type=1 AND p.order_id=o.id)x
    LEFT JOIN review_orders bad ON bad.id=x.id
    WHERE ABS(COALESCE(x.recorded_amount,0)-x.projected)>=0.01
  )d WHERE d.review_reason IS NULL OR ABS(COALESCE(d.recorded_amount,0)-d.projected)>0.01`, 'review_source_completeness')
checks.push({ id: 'purchase_payable_proof', interpretation: 'review_source_completeness', scan: scanPurchasePayables })
add('inbound_purchase_link', inboundPurchaseLink)
add('inbound_completed_projection', `SELECT t.id,t.task_no,t.status,t.audit_status,i.id item_id,i.received_qty,i.putaway_qty
  FROM inbound_tasks t JOIN inbound_task_items i ON i.task_id=t.id WHERE t.deleted_at IS NULL AND t.status=4
  AND (t.audit_status<>1 OR ABS(i.received_qty-i.putaway_qty)>0.0001)`, 'review_legacy_completion')
add('inbound_terminal_purchase', `SELECT t.id,t.task_no,o.id purchase_id,o.order_no,o.status purchase_status,i.received_qty,i.putaway_qty
  FROM inbound_tasks t JOIN inbound_task_items i ON i.task_id=t.id
  JOIN purchase_orders o ON o.id=COALESCE(i.purchase_order_id,t.purchase_order_id)
  WHERE t.deleted_at IS NULL AND t.status IN (1,2,3) AND (o.status IN (3,4) OR o.deleted_at IS NOT NULL)`, 'review_receiving_state')
add('legacy_purchase_receiving_overlap', `SELECT t.id,t.task_no,o.id purchase_id,o.order_no,c.id legacy_container_id,c.barcode,
  c.initial_qty legacy_qty,i.received_qty,i.putaway_qty FROM inbound_tasks t JOIN inbound_task_items i ON i.task_id=t.id
  JOIN purchase_orders o ON o.id=COALESCE(i.purchase_order_id,t.purchase_order_id)
  JOIN inventory_containers c ON c.source_ref_type='purchase_order' AND c.source_ref_id=o.id
    AND c.product_id=i.product_id AND c.warehouse_id=t.warehouse_id AND c.deleted_at IS NULL
  WHERE t.deleted_at IS NULL AND t.status IN (2,3) AND i.received_qty>i.putaway_qty`, 'review_possible_duplicate_receipt')
add('inbound_quantities', `SELECT id,task_id,received_qty,putaway_qty FROM inbound_task_items WHERE received_qty<0 OR putaway_qty<0 OR putaway_qty>received_qty+0.0001`)
add('sale_return_source', `SELECT r.id,r.return_no,r.sale_order_id source_id,r.sale_order_no source_no
  FROM sale_returns r LEFT JOIN sale_orders o ON o.id=r.sale_order_id
  WHERE r.deleted_at IS NULL AND r.sale_order_id IS NOT NULL
    AND (o.id IS NULL OR o.order_no<>r.sale_order_no OR NOT (r.customer_id<=>o.customer_id))`)
add('purchase_return_source', purchaseReturnSource)
add('return_quantities', `SELECT id,task_id,received_qty,checked_qty,rejected_qty,putaway_qty FROM return_task_items
  WHERE received_qty<0 OR checked_qty<0 OR rejected_qty<0 OR putaway_qty<0 OR checked_qty>received_qty+0.0001
    OR rejected_qty>checked_qty+0.0001 OR putaway_qty>checked_qty-rejected_qty+0.0001`)
add('refund_source', `SELECT r.id,r.payment_record_id,r.sale_order_id,p.order_id,p.type,p.party_id,s.customer_id
  FROM refund_orders r LEFT JOIN payment_records p ON p.id=r.payment_record_id
  LEFT JOIN sale_orders s ON s.id=r.sale_order_id
  WHERE (r.payment_record_id IS NOT NULL AND p.id IS NULL)
    OR (r.deleted_at IS NULL AND r.status IN (1,2,3) AND (s.id IS NULL OR s.deleted_at IS NOT NULL OR p.id IS NULL
      OR p.type<>2 OR NOT (p.order_id<=>s.id) OR NOT (BINARY p.order_no<=>BINARY s.order_no)
      OR NOT (BINARY r.sale_order_no<=>BINARY s.order_no) OR p.party_id<>s.customer_id OR p.party_id<=0 OR s.customer_id<=0))`)
// 先分别汇总再关联，重复支出与重复分录相互独立。分录只留方法和原退款单号备注，无法匹配时供复核。
add('refund_cash_projection', `WITH funds AS (
    SELECT biz_id,BINARY biz_no refund_key,COUNT(*) n,SUM(amount) amount,
      MIN(account_id) account_id,MIN(direction) direction,MIN(happened_at) paid_on
    FROM finance_account_transactions WHERE biz_type=5 GROUP BY biz_id,BINARY biz_no
  ), entries AS (
    SELECT BINARY remark entry_key,COUNT(*) n,SUM(amount) amount,MIN(record_id) record_id,
      COUNT(receipt_id) receipt_count,MIN(payment_date) paid_on
    FROM payment_entries WHERE method='refund' AND remark LIKE '退货退款 %' GROUP BY BINARY remark
  )
  SELECT r.id,r.status,r.amount,r.payment_record_id,r.account_id,COALESCE(f.n,0) fund_count,
    f.amount fund_amount,COALESCE(e.n,0) entry_count,e.amount entry_amount
  FROM refund_orders r LEFT JOIN funds f ON f.biz_id=r.id AND f.refund_key=BINARY r.refund_no
  LEFT JOIN entries e ON e.entry_key=BINARY CONCAT('退货退款 ',r.refund_no)
  WHERE CASE WHEN r.status=3 AND r.deleted_at IS NULL THEN
    r.amount<=0 OR MOD(r.amount,0.01)<>0 OR f.n IS NULL OR f.n<>1 OR f.direction<>2
    OR NOT (f.account_id<=>r.account_id) OR f.amount<>r.amount OR (r.refund_date IS NOT NULL AND r.refund_date<>f.paid_on)
    OR e.n IS NULL OR e.n<>1 OR e.receipt_count<>0 OR NOT (e.record_id<=>r.payment_record_id)
    OR e.amount<>-r.amount OR e.paid_on<>f.paid_on
  ELSE f.n IS NOT NULL OR e.n IS NOT NULL END`, 'review_refund_cash_and_entry')
add('refund_pending_capacity', `SELECT d.sale_order_id id,d.n pending_count,d.amount pending_amount,d.invalid_count,p.paid_amount
  FROM (SELECT sale_order_id,COUNT(*) n,SUM(amount) amount,SUM(amount<=0 OR MOD(amount,0.01)<>0) invalid_count
    FROM refund_orders WHERE status IN (1,2) AND deleted_at IS NULL GROUP BY sale_order_id)d
  LEFT JOIN payment_records p ON p.type=2 AND p.order_id=d.sale_order_id
  WHERE d.invalid_count>0 OR p.id IS NULL OR MOD(p.paid_amount,0.01)<>0 OR d.amount>p.paid_amount`)
add('receipt_arithmetic', `SELECT id,receipt_no,amount,settled_amount,balance,status FROM payment_receipts
  WHERE deleted_at IS NULL AND (balance<>amount-settled_amount OR amount<0 OR settled_amount<0 OR settled_amount>amount
    OR status<>CASE WHEN settled_amount=0 THEN 1 WHEN settled_amount>=amount THEN 3 ELSE 2 END)`)
// 退货退款和预收退款各自编号。支出必须能且只能归属其中一种业务。预付款收回只检查带原单的其他收入。
add('refund_fund_origin', `SELECT f.id,f.biz_type,f.biz_id,f.direction,f.amount,o.id refund_id,r.id receipt_id,e.id event_id
  FROM finance_account_transactions f ${advanceRefundJoins} ${refundOrderJoin}
  WHERE (f.biz_type=5 OR (f.biz_type=10 AND f.biz_id IS NOT NULL AND f.biz_no LIKE '%-RF'))
    AND ((o.id IS NULL AND e.id IS NULL) OR (o.id IS NOT NULL AND e.id IS NOT NULL))`,
'review_refund_fund_origin')
// 单头自洽不能说明已核销额可信。核销分录的净额加逐笔证明的退回额才是已占用额度。
// 迁移 238 的 OPENING_ADVANCE 只表示启用时余额，既不是新退款也不是完整的历史分录。
add('receipt_settlement', `WITH entries AS (
    SELECT receipt_id,SUM(amount) amount,SUM(MOD(amount,0.01)<>0) fractional_count
    FROM payment_entries WHERE receipt_id IS NOT NULL GROUP BY receipt_id
  ), advances AS (
    SELECT r.id,${advanceRefundTotals}
    FROM finance_account_transactions f ${advanceRefundJoins} ${refundOrderJoin}
    WHERE f.biz_type IN (5,10) AND r.id IS NOT NULL GROUP BY r.id
  ), events_by_receipt AS (
    SELECT receipt_id,SUM(event_type IN ('CUSTOMER_ADVANCE_REFUND','SUPPLIER_ADVANCE_REFUND')) refund_events,
      MAX(event_type='OPENING_ADVANCE') has_opening
    FROM party_ledger_events WHERE receipt_id IS NOT NULL GROUP BY receipt_id
  )
  SELECT r.id,r.type,r.settled_amount,COALESCE(p.amount,0) entry_amount,COALESCE(a.verified,0) verified_refund,
    COALESCE(p.fractional_count,0) fractional_count,COALESCE(a.unverified_count,0) unverified_count,COALESCE(a.verified_count,0) verified_count,
    COALESCE(v.refund_events,0) refund_events,COALESCE(v.has_opening,0) has_opening
  FROM payment_receipts r LEFT JOIN entries p ON p.receipt_id=r.id
  LEFT JOIN advances a ON a.id=r.id LEFT JOIN events_by_receipt v ON v.receipt_id=r.id
  WHERE r.deleted_at IS NULL AND (p.amount<0 OR p.fractional_count>0 OR r.settled_amount<>COALESCE(p.amount,0)+COALESCE(a.verified,0)
    OR a.unverified_count>0 OR COALESCE(v.refund_events,0)<>COALESCE(a.verified_count,0))`, 'review_receipt_settlement')
// 与 realShaped / refreshSettlement 同口径。保留原始超收线索，单独标识已按上限正确核销的单据。
add('statement_projection', `WITH live AS (
    SELECT s.id,s.statement_no,s.total_amount,s.settled_amount,s.balance,s.status,
      COALESCE(i.amount,0) source_amount,COALESCE(i.paid,0) source_paid,COALESCE(i.members,0) members
    FROM reconciliation_statements s LEFT JOIN (
      SELECT x.statement_id,SUM(p.total_amount) amount,SUM(p.paid_amount) paid,COUNT(*) members
      FROM reconciliation_statement_items x JOIN payment_records p ON p.id=x.record_id GROUP BY x.statement_id
    )i ON i.statement_id=s.id WHERE s.deleted_at IS NULL
  ), expected AS (
    SELECT live.*,LEAST(source_amount,source_paid) expected_settled,GREATEST(0,source_amount-source_paid) expected_balance,
      CASE WHEN status=1 THEN 1 WHEN members>0 AND source_amount>=0 AND source_paid>=source_amount THEN 3 ELSE 2 END expected_status
    FROM live
  ), compared AS (
    SELECT expected.*,(total_amount<>source_amount OR settled_amount<>expected_settled
      OR balance<>expected_balance OR status<>expected_status) projection_mismatch,
      CASE WHEN source_paid>source_amount THEN 'excess_paid' END review_reason
    FROM expected
  )
  SELECT * FROM compared WHERE projection_mismatch OR review_reason IS NOT NULL`)
add('statement_orphan', `SELECT x.id,x.statement_id,x.record_id FROM reconciliation_statement_items x
  LEFT JOIN reconciliation_statements s ON s.id=x.statement_id LEFT JOIN payment_records p ON p.id=x.record_id WHERE s.id IS NULL OR p.id IS NULL`)
add('finance_account_balance', `SELECT a.id,a.opening_balance,a.current_balance,COALESCE(t.delta,0) transaction_delta FROM finance_accounts a
  LEFT JOIN (SELECT account_id,SUM(CASE WHEN direction=1 THEN amount ELSE -amount END) delta FROM finance_account_transactions GROUP BY account_id)t ON t.account_id=a.id
  WHERE a.current_balance<>a.opening_balance+COALESCE(t.delta,0)`)
add('invoice_arithmetic', `SELECT id,source_type,source_id,amount_no_tax,tax_amount,amount_with_tax FROM fin_invoices
  WHERE deleted_at IS NULL AND amount_with_tax<>amount_no_tax+tax_amount`)
add('voucher_balance', `SELECT v.id,v.voucher_no,v.total_debit,v.total_credit,COALESCE(e.debit,0) entry_debit,COALESCE(e.credit,0) entry_credit FROM acct_vouchers v
  LEFT JOIN (SELECT voucher_id,SUM(IF(direction=1,amount,0)) debit,SUM(IF(direction=2,amount,0)) credit FROM acct_voucher_entries GROUP BY voucher_id)e ON e.voucher_id=v.id
  WHERE v.total_debit<>v.total_credit OR v.total_debit<>COALESCE(e.debit,0) OR v.total_credit<>COALESCE(e.credit,0)`)
add('inventory_stock_projection', `SELECT d.product_id,d.warehouse_id,COALESCE(s.quantity,0) stock_qty,COALESCE(c.qty,0) container_qty FROM
  (SELECT product_id,warehouse_id FROM inventory_stock UNION SELECT product_id,warehouse_id FROM inventory_containers WHERE status=1 AND deleted_at IS NULL)d
  LEFT JOIN inventory_stock s ON s.product_id=d.product_id AND s.warehouse_id=d.warehouse_id
  LEFT JOIN (SELECT product_id,warehouse_id,SUM(remaining_qty) qty FROM inventory_containers WHERE status=1 AND deleted_at IS NULL GROUP BY product_id,warehouse_id)c
    ON c.product_id=d.product_id AND c.warehouse_id=d.warehouse_id WHERE ABS(COALESCE(s.quantity,0)-COALESCE(c.qty,0))>0.0001`)
add('inventory_reserved_projection', `SELECT d.product_id,d.warehouse_id,COALESCE(s.reserved,0) stock_reserved,COALESCE(r.qty,0) reservation_qty FROM
  (SELECT product_id,warehouse_id FROM inventory_stock UNION SELECT product_id,warehouse_id FROM stock_reservations WHERE status=1)d
  LEFT JOIN inventory_stock s ON s.product_id=d.product_id AND s.warehouse_id=d.warehouse_id
  LEFT JOIN (SELECT product_id,warehouse_id,SUM(qty) qty FROM stock_reservations WHERE status=1 GROUP BY product_id,warehouse_id)r
    ON r.product_id=d.product_id AND r.warehouse_id=d.warehouse_id WHERE ABS(COALESCE(s.reserved,0)-COALESCE(r.qty,0))>0.0001`)
add('reservation_source_identity', `SELECT r.id,r.ref_id,r.ref_no,o.order_no FROM stock_reservations r LEFT JOIN sale_orders o ON o.id=r.ref_id
  WHERE r.ref_type='sale_order' AND (o.id IS NULL OR r.ref_no<>o.order_no)`, 'review_historical_snapshot')
add('reservation_document_delta', reservationDocumentDelta)
add('active_reservation_state', `SELECT r.id,r.ref_id,r.ref_no,o.status,o.deleted_at FROM stock_reservations r LEFT JOIN sale_orders o ON o.id=r.ref_id
  WHERE r.ref_type='sale_order' AND r.status=1 AND (o.id IS NULL OR o.deleted_at IS NOT NULL OR o.status IN (1,4,5))`)
// 缓存与明细可以同时正确，实物和在途合起来仍不够。先分别按销售单、采购明细核对，
// 汇总只取两边都可能覆盖的上限，避免把同一采购行在多条绑定或多次上架中重复相乘。
add('reservation_coverage', `WITH bindings AS (
    SELECT b.id,b.sale_order_id,b.purchase_item_id,b.product_id,b.warehouse_id,b.qty,pi.quantity ordered_qty,
      CASE WHEN b.qty>0 AND s.deleted_at IS NULL AND s.status IN (2,3,6)
        AND si.order_id=s.id AND si.product_id=b.product_id AND si.warehouse_id=b.warehouse_id
        AND p.deleted_at IS NULL AND p.status=2 AND p.warehouse_id=b.warehouse_id
        AND pi.order_id=p.id AND pi.product_id=b.product_id THEN 1 ELSE 0 END usable
    FROM sale_order_expected_bindings b
    LEFT JOIN sale_orders s ON s.id=b.sale_order_id LEFT JOIN sale_order_items si ON si.id=b.sale_order_item_id
    LEFT JOIN purchase_orders p ON p.id=b.purchase_order_id LEFT JOIN purchase_order_items pi ON pi.id=b.purchase_item_id
    WHERE b.released_at IS NULL
  ), demand AS (
    SELECT product_id,warehouse_id,sale_order_id,SUM(reservation) reserved_qty,SUM(binding) bound_qty
    FROM (
      SELECT product_id,warehouse_id,CASE WHEN ref_type='sale_order' THEN ref_id END sale_order_id,
        qty reservation,0 binding FROM stock_reservations WHERE status=1 AND qty>0
      UNION ALL SELECT product_id,warehouse_id,sale_order_id,0,qty FROM bindings WHERE usable=1
    ) d GROUP BY product_id,warehouse_id,sale_order_id
  ), purchase_totals AS (
    SELECT purchase_item_id,product_id,warehouse_id,ordered_qty,SUM(qty) bound_qty
    FROM bindings WHERE usable=1 GROUP BY purchase_item_id,product_id,warehouse_id,ordered_qty
  ), supply AS (
    SELECT p.purchase_item_id,p.product_id,p.warehouse_id,p.bound_qty,
      GREATEST(0,p.ordered_qty-SUM(IF(t.id IS NULL,0,i.putaway_qty))) open_qty
    FROM purchase_totals p LEFT JOIN inbound_task_items i ON i.purchase_item_id=p.purchase_item_id
    LEFT JOIN inbound_tasks t ON t.id=i.task_id AND t.deleted_at IS NULL AND t.status<>5
    GROUP BY p.purchase_item_id,p.product_id,p.warehouse_id,p.ordered_qty,p.bound_qty
  ), physical AS (
    SELECT d.product_id,d.warehouse_id,d.reserved_qty-LEAST(d.sale_bound,COALESCE(p.purchase_bound,0)) required_qty
    FROM (SELECT product_id,warehouse_id,SUM(reserved_qty) reserved_qty,SUM(LEAST(reserved_qty,bound_qty)) sale_bound
      FROM demand GROUP BY product_id,warehouse_id) d
    LEFT JOIN (SELECT product_id,warehouse_id,SUM(LEAST(open_qty,bound_qty)) purchase_bound
      FROM supply GROUP BY product_id,warehouse_id) p ON p.product_id=d.product_id AND p.warehouse_id=d.warehouse_id
  )
  SELECT 'invalid_binding' reason,id,product_id,warehouse_id,qty required_qty,0 covered_qty FROM bindings WHERE usable=0
  UNION ALL SELECT 'invalid_reservation',id,product_id,warehouse_id,qty,0 FROM stock_reservations WHERE status=1 AND qty<=0
  UNION ALL SELECT 'sale_excess',sale_order_id,product_id,warehouse_id,bound_qty,reserved_qty FROM demand WHERE bound_qty>reserved_qty
  UNION ALL SELECT 'purchase_shortage',purchase_item_id,product_id,warehouse_id,bound_qty,open_qty FROM supply WHERE bound_qty>open_qty
  UNION ALL SELECT 'physical_shortage',0,d.product_id,d.warehouse_id,d.required_qty,COALESCE(SUM(c.remaining_qty),0)
    FROM physical d LEFT JOIN inventory_containers c ON c.product_id=d.product_id AND c.warehouse_id=d.warehouse_id
      AND c.status=1 AND c.deleted_at IS NULL
    GROUP BY d.product_id,d.warehouse_id,d.required_qty HAVING d.required_qty>COALESCE(SUM(c.remaining_qty),0)`)
add('container_quantities', `SELECT id,barcode,status,initial_qty,remaining_qty FROM inventory_containers WHERE deleted_at IS NULL AND (remaining_qty<0 OR remaining_qty>initial_qty+0.0001)`)
// 2026-09-17 验收新增：孤儿容器与锁泄漏。全库只有 1 个外键、4 个触发器，
// 引用完整性几乎完全靠应用层，物理删除脚本一旦介入就会留下这类脏数据
// （实测开发库：11 个 ACTIVE 容器指向不存在的商品，合计 5,003 单位）。
add('container_product_orphan', `SELECT c.id,c.barcode,c.product_id,c.status,c.remaining_qty FROM inventory_containers c
  LEFT JOIN product_items p ON p.id=c.product_id
  WHERE c.deleted_at IS NULL AND p.id IS NULL AND c.remaining_qty<>0`)
add('container_warehouse_orphan', `SELECT c.id,c.barcode,c.warehouse_id,c.status,c.remaining_qty FROM inventory_containers c
  LEFT JOIN inventory_warehouses w ON w.id=c.warehouse_id
  WHERE c.deleted_at IS NULL AND w.id IS NULL AND c.remaining_qty<>0`)
// 缺失、软删或已完结（已出库 7 / 已取消 8）的任务不应再锁定有余量的实物。
add('task_lock_leak', `SELECT c.id,c.barcode,c.remaining_qty,c.locked_by_task_id,t.task_no,t.status FROM inventory_containers c
  LEFT JOIN warehouse_tasks t ON t.id=c.locked_by_task_id
  WHERE c.deleted_at IS NULL AND c.remaining_qty>0 AND c.locked_by_task_id IS NOT NULL
    AND (t.id IS NULL OR t.deleted_at IS NOT NULL OR t.status IN (7,8))`)
add('transfer_quantities', `SELECT id,order_id,quantity,deducted_qty,received_qty FROM transfer_order_items
  WHERE quantity<0 OR deducted_qty<0 OR received_qty<0 OR deducted_qty>quantity+0.0001 OR received_qty>deducted_qty+0.0001`)
add('stockcheck_arithmetic', `SELECT id,check_id,book_qty,actual_qty,diff_qty FROM inventory_check_items
  WHERE actual_qty IS NOT NULL AND ABS(diff_qty-(actual_qty-book_qty))>0.0001`)
add('disposal_amount', `SELECT d.id,d.disposal_no,d.total_value,COALESCE(i.amount,0) item_amount FROM inventory_disposal_orders d
  LEFT JOIN (SELECT disposal_id,SUM(quantity*unit_value) amount FROM inventory_disposal_items GROUP BY disposal_id)i ON i.disposal_id=d.id
  WHERE d.deleted_at IS NULL AND ABS(d.total_value-COALESCE(i.amount,0))>0.01`)
add('expense_amount', `SELECT c.id,c.claim_no,c.total_amount,COALESCE(i.amount,0) item_amount FROM expense_claims c
  LEFT JOIN (SELECT claim_id,SUM(amount) amount FROM expense_claim_items GROUP BY claim_id)i ON i.claim_id=c.id
  WHERE c.deleted_at IS NULL AND c.total_amount<>COALESCE(i.amount,0)`)

async function audit(conn) {
  await conn.query('SET SESSION MAX_EXECUTION_TIME=10000')
  await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
  await conn.query('SET TRANSACTION READ ONLY')
  await conn.beginTransaction()
  const result = { observedAt: new Date().toISOString(), counts: {}, checks: [] }
  try {
    for (const table of tables) {
      const [[row]] = await conn.query(`SELECT COUNT(*) n FROM ${table}`)
      result.counts[table] = Number(row.n)
    }
    for (const { id, sql, interpretation, scan } of checks) {
      try {
        if (scan) {
          result.checks.push({ id, interpretation, ...await scan(conn) })
          continue
        }
        const [rows] = await conn.query(`SELECT audit_rows.*,COUNT(*) OVER() finding_count FROM (${sql}) audit_rows LIMIT 100`)
        const samples = rows.map(row => {
          const sample = { ...row }
          delete sample.finding_count
          return sample
        })
        result.checks.push({ id, interpretation, count: Number(rows[0]?.finding_count || 0), samples })
      } catch (error) { result.checks.push({ id, error: error.code || error.message }) }
    }
    return result
  } finally { await conn.rollback() }
}
async function main() {
  for (const key of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_NAME', 'DB_PASSWORD']) {
    if (process.env[key] === undefined) throw new Error(`缺少 ${key}；不自动加载真实 .env`)
  }
  const mysql = require(require.resolve('mysql2/promise', { paths: [process.cwd(), path.join(__dirname, '..')] }))
  const c = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, database: process.env.DB_NAME, dateStrings: true, connectTimeout: 10000 })
  try {
    const result = await audit(c)
    console.log(JSON.stringify(result, null, 2))
    if (result.checks.some(c => c.error)) process.exitCode = 1
    else if (result.checks.some(c => c.count)) process.exitCode = 2
  } finally { await c.end() }
}
if (require.main === module) main().catch(e => { console.error(e.code || e.message); process.exitCode = 1 })
module.exports = { audit, checks }
