'use strict'

// 保留旧估值供追溯。用已确认的成交、已退实际金额和生效折让独立计算套单应收。
// 只返回旧估值偏差超过一分的历史疑点、新凭据差异或来源不足的单据。
const saleReceivableProjection = `WITH legacy_sales AS (
  SELECT o.id,o.order_no,o.customer_id,o.commercial_model,o.deleted_at,
    p.id payment_id,p.total_amount recorded_amount,p.party_id,p.order_no payment_no,
    COALESCE(i.shipped,0) shipped,
    GREATEST(0,COALESCE(i.gross,0)-CASE WHEN o.total_amount>0 THEN LEAST(1,COALESCE(i.gross,0)/o.total_amount)*o.discount_amount
      ELSE 0 END-COALESCE(r.amount,0)) legacy_estimate
  FROM sale_orders o
  LEFT JOIN (SELECT order_id,SUM(shipped_qty*unit_price) gross,SUM(shipped_qty) shipped FROM sale_order_items GROUP BY order_id)i ON i.order_id=o.id
  LEFT JOIN (SELECT s.sale_order_id,SUM((ti.checked_qty-ti.rejected_qty)*si.unit_price) amount FROM sale_returns s
    JOIN return_tasks t ON t.return_id=s.id AND t.return_type='sale' AND t.deleted_at IS NULL
    JOIN return_task_items ti ON ti.task_id=t.id JOIN sale_return_items si ON si.id=ti.return_item_id
    WHERE s.status=3 AND s.deleted_at IS NULL GROUP BY s.sale_order_id)r ON r.sale_order_id=o.id
  LEFT JOIN payment_records p ON p.type=2 AND p.order_id=o.id
), discounts AS (
  SELECT payment_record_id,MIN(CASE WHEN status=1 THEN party_id END) min_party,
    MAX(CASE WHEN status=1 THEN party_id END) max_party,
    SUM(CASE WHEN status=1 THEN amount ELSE 0 END) adjusted,
    MAX(CASE WHEN status=2 THEN 0 WHEN status=1 AND party_type=2 AND amount>0 AND amount=ROUND(amount,2)
      AND (party_id IS NULL OR party_id>0) THEN 0 ELSE 1 END) bad
  FROM payment_adjustments WHERE payment_record_id IS NOT NULL GROUP BY payment_record_id
), dispatch AS (
  SELECT d.order_id,SUM(d.confirmed_gross) shipped_gross,MIN(d.order_gross_basis) original,MIN(d.discount_basis) discount,
    COUNT(DISTINCT d.order_gross_basis) gross_count,COUNT(DISTINCT d.discount_basis) discount_count,
    MAX(CASE WHEN d.basis_origin IN ('real_confirmation','legacy_verified') AND d.active=1 AND d.confirmed_gross>=0
      AND d.order_gross_basis>=0 AND d.discount_basis BETWEEN 0 AND d.order_gross_basis
      AND d.discount_basis=ROUND(d.discount_basis,2) AND w.sale_order_id=d.order_id
      AND w.task_type='sale_out' AND w.status=7 AND w.deleted_at IS NULL AND g.order_id=d.order_id
      THEN 0 ELSE 1 END) bad
  FROM sale_dispatch_groups d
  LEFT JOIN warehouse_tasks w ON w.id=d.task_id
  LEFT JOIN sale_commercial_groups g ON g.id=d.group_id
  WHERE d.confirmed_at IS NOT NULL GROUP BY d.order_id
), missing_kit_dispatch AS (
  SELECT DISTINCT w.sale_order_id FROM warehouse_tasks w
  LEFT JOIN sale_dispatch_groups d ON d.task_id=w.id AND d.order_id=w.sale_order_id AND d.active=1
  WHERE w.task_type='sale_out' AND w.status=7 AND w.deleted_at IS NULL AND d.confirmed_at IS NULL
), kit_returns AS (
  SELECT f.order_id,SUM(f.refund_amount) returned_gross,SUM(f.financial_amount) credited,
    MAX(CASE WHEN f.refund_amount>=0 AND f.financial_amount>=0 AND f.financial_amount=ROUND(f.financial_amount,2)
      AND f.qualified_qty>=0 AND f.qualified_qty=ti.checked_qty-ti.rejected_qty AND ti.putaway_qty=f.qualified_qty
      AND ti.return_item_id=si.id AND si.dispatch_component_id=f.dispatch_component_id
      AND s.sale_order_id=f.order_id AND s.status=3 AND s.deleted_at IS NULL
      AND t.return_type='sale' AND t.return_id=s.id AND t.deleted_at IS NULL
      AND d.order_id=f.order_id AND d.confirmed_at IS NOT NULL THEN 0 ELSE 1 END) bad
  FROM sale_commercial_refund_receipts f
  LEFT JOIN sale_return_items si ON si.id=f.return_item_id
  LEFT JOIN sale_returns s ON s.id=si.return_id
  LEFT JOIN return_task_items ti ON ti.id=f.return_task_item_id
  LEFT JOIN return_tasks t ON t.id=ti.task_id
  LEFT JOIN sale_dispatch_component_money m ON m.id=f.dispatch_component_id
  LEFT JOIN sale_dispatch_groups d ON d.id=m.dispatch_group_id
  GROUP BY f.order_id
), missing_kit_refund AS (
  SELECT DISTINCT s.sale_order_id FROM sale_returns s
  LEFT JOIN sale_return_items i ON i.return_id=s.id
  LEFT JOIN sale_commercial_refund_receipts r ON r.return_item_id=i.id AND r.order_id=s.sale_order_id
  WHERE s.status=3 AND s.deleted_at IS NULL AND r.id IS NULL
), kit_evidence AS (
  SELECT l.id,
    CAST(d.original*100 AS DECIMAL(20,0)) basis_units,
    CAST((d.original-d.discount)*100 AS DECIMAL(20,0)) net_units,
    CAST(d.shipped_gross*100 AS DECIMAL(24,0)) shipped_units,
    CAST(COALESCE(r.returned_gross,0)*100 AS DECIMAL(24,0)) return_units,
    COALESCE(r.credited,0) credited,COALESCE(a.adjusted,0) adjusted,
    CASE
      WHEN l.deleted_at IS NOT NULL OR l.payment_no<>l.order_no OR l.party_id<>l.customer_id THEN 'source_identity'
      WHEN d.order_id IS NULL OR unproved.sale_order_id IS NOT NULL THEN 'missing_dispatch'
      WHEN d.bad=1 OR d.gross_count<>1 OR d.discount_count<>1 OR d.shipped_gross>d.original THEN 'dispatch_basis'
      WHEN r.bad=1 OR m.sale_order_id IS NOT NULL OR r.returned_gross>d.shipped_gross THEN 'return_basis'
      WHEN a.bad=1 OR a.min_party<>a.max_party OR a.min_party<>l.customer_id THEN 'adjustment_source'
      WHEN l.recorded_amount<>ROUND(l.recorded_amount,2) THEN 'legacy_precision'
    END issue
  FROM legacy_sales l
  LEFT JOIN dispatch d ON d.order_id=l.id
  LEFT JOIN missing_kit_dispatch unproved ON unproved.sale_order_id=l.id
  LEFT JOIN kit_returns r ON r.order_id=l.id
  LEFT JOIN missing_kit_refund m ON m.sale_order_id=l.id
  LEFT JOIN discounts a ON a.payment_record_id=l.payment_id
  WHERE l.commercial_model='kit-v1' AND
    (unproved.sale_order_id IS NOT NULL OR d.order_id IS NOT NULL OR l.shipped<>0 OR l.payment_id IS NOT NULL OR r.order_id IS NOT NULL OR m.sale_order_id IS NOT NULL)
), kit_targets AS (
  -- 金额用十进制整数分。先将分子、分母各乘二再加一个原分母，整除实现正数四舍五入。
  -- 不能先取低精度小数再 ROUND，临近半分时会连续进位。
  SELECT e.*,
    CASE WHEN issue IS NOT NULL THEN NULL WHEN basis_units=0 THEN 0
      ELSE ((2*net_units*shipped_units+basis_units) DIV (2*basis_units))*0.01 END earned,
    CASE WHEN issue IS NOT NULL THEN NULL WHEN basis_units=0 THEN 0
      ELSE ((2*net_units*return_units+basis_units) DIV (2*basis_units))*0.01 END credit_target
  FROM kit_evidence e
), kit_checked AS (
  SELECT id,earned-credited-adjusted projected,
    CASE WHEN issue IS NOT NULL THEN issue
      WHEN credit_target<>credited THEN 'return_basis'
      WHEN earned-credited<adjusted THEN 'adjustment_source' END reason
  FROM kit_targets
), comparison AS (
  SELECT l.id,l.order_no,l.payment_id,l.recorded_amount,l.legacy_estimate,
    CASE WHEN l.commercial_model='kit-v1' THEN 'kit-v1' ELSE 'legacy' END basis,
    CASE WHEN k.reason IS NULL THEN
      CASE WHEN l.commercial_model='kit-v1' THEN k.projected ELSE l.legacy_estimate END END expected_amount,
    CASE WHEN k.reason IS NULL AND k.id IS NOT NULL THEN COALESCE(l.recorded_amount,0)<>k.projected END projection_mismatch,
    k.reason,ABS(COALESCE(l.recorded_amount,0)-l.legacy_estimate)>0.01 legacy_flag
  FROM legacy_sales l LEFT JOIN kit_checked k ON k.id=l.id
)
SELECT id,order_no,payment_id,recorded_amount,expected_amount,basis,legacy_estimate,projection_mismatch,
  CASE WHEN reason IS NOT NULL THEN reason
    WHEN projection_mismatch=0 AND legacy_flag THEN 'legacy_estimate_only'
    WHEN basis='legacy' THEN 'legacy_estimate' END review_reason
FROM comparison WHERE legacy_flag OR projection_mismatch=1 OR reason IS NOT NULL`

module.exports = { saleReceivableProjection }
