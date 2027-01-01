'use strict'

// f 为资金流水、r 为收付款单、e 为退款往来事件。r 只判断是否指向这张单，e 非空才是
// 已核实的预收/预付退款。先用唯一索引定位事件，再逐字节复核编号，避免不区分大小写的匹配。
// 客户预收退款使用支出 5，供应商预付退回使用收入 10，普通的其他收支没有此关联。
const advanceRefundJoins = `
  LEFT JOIN payment_receipts r ON r.id=f.biz_id AND r.deleted_at IS NULL
    AND BINARY f.biz_no=BINARY CONCAT(r.receipt_no,'-RF')
  LEFT JOIN party_ledger_events e ON e.baseline_key=CONCAT('advance_refund:',f.id)
    AND BINARY e.baseline_key=BINARY CONCAT('advance_refund:',f.id)
    AND e.receipt_id=r.id AND e.type=r.type AND e.party_id <=> r.party_id
    AND BINARY e.party_name=BINARY r.party_name AND BINARY e.party_name=BINARY f.party_name
    AND ((r.type=2 AND f.biz_type=5 AND f.direction=2 AND BINARY e.event_type=BINARY 'CUSTOMER_ADVANCE_REFUND')
      OR (r.type=1 AND f.biz_type=10 AND f.direction=1 AND BINARY e.event_type=BINARY 'SUPPLIER_ADVANCE_REFUND'))
    AND f.amount>0 AND MOD(f.amount,0.01)=0
    AND BINARY e.document_no=BINARY f.biz_no AND e.delta=f.amount AND e.business_date=f.happened_at`

const refundOrderJoin = `LEFT JOIN refund_orders o ON f.biz_type=5 AND o.id=f.biz_id AND BINARY o.refund_no=BINARY f.biz_no`
const advanceRefundTotals = `
  COALESCE(SUM(IF(e.id IS NOT NULL AND o.id IS NULL,f.amount,0)),0) verified,
  COALESCE(SUM(e.id IS NOT NULL AND o.id IS NULL),0) verified_count,
  COALESCE(SUM(e.id IS NULL OR o.id IS NOT NULL),0) unverified_count`

// 在已锁定的收付款单下读关联分录、资金与往来。独立聚合避免相乘，三个子查询均按本单索引定位。
// 不反锁其他业务的资金账户或退款单。新建收付款单在同一事务内完成首次分配，无需再查历史。
const receiptSettlementSql = `SELECT p.entry_amount,p.fractional_count,a.verified,a.verified_count,a.unverified_count,v.refund_events
  FROM (SELECT COALESCE(SUM(amount),0) entry_amount,COALESCE(SUM(MOD(amount,0.01)<>0),0) fractional_count
    FROM payment_entries WHERE receipt_id=?) p
  CROSS JOIN (SELECT ${advanceRefundTotals}
    FROM finance_account_transactions f ${advanceRefundJoins} ${refundOrderJoin}
    WHERE f.biz_id=? AND f.biz_type IN (5,10) AND r.id IS NOT NULL) a
  CROSS JOIN (SELECT COUNT(*) refund_events FROM party_ledger_events
    WHERE receipt_id=? AND event_type IN ('CUSTOMER_ADVANCE_REFUND','SUPPLIER_ADVANCE_REFUND')) v`

module.exports = { advanceRefundJoins, refundOrderJoin, advanceRefundTotals, receiptSettlementSql }
