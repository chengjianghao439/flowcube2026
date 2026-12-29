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

module.exports = { advanceRefundJoins }
