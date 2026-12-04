-- 迁移 317：销售全链路闭环结构补齐（幂等）
-- 1. sale_returns.executed_at：固化销售退货入库完成时刻，避免凭证锚定易变的 updated_at
-- 2. trg_party_ledger_record_insert：手工应收/应付（order_id IS NULL）保留显式 NEW.party_id，
--    确保手工账款进入对应客户/供应商往来明细账，不掉入未归属队列

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_returns' AND COLUMN_NAME = 'executed_at') = 0,
  'ALTER TABLE `sale_returns` ADD COLUMN `executed_at` DATETIME NULL COMMENT ''销售退货执行入库完成时间'' AFTER `status`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE `sale_returns`
   SET `executed_at` = `updated_at`,
       `updated_at` = `updated_at`
 WHERE `status` = 3 AND `executed_at` IS NULL;

UPDATE `party_ledger_events` e
  JOIN `payment_records` pr ON pr.id = e.record_id
   SET e.party_id = pr.party_id
 WHERE e.party_id IS NULL
   AND pr.order_id IS NULL
   AND pr.party_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_party_ledger_record_insert;
CREATE TRIGGER trg_party_ledger_record_insert AFTER INSERT ON payment_records
FOR EACH ROW
INSERT INTO party_ledger_events
 (type,party_id,party_name,record_id,order_id,document_no,event_type,delta,business_date)
VALUES (NEW.type, CASE WHEN NEW.type=2 AND NEW.order_id IS NOT NULL THEN
      (SELECT customer_id FROM sale_orders WHERE id=NEW.order_id)
    WHEN NEW.type=1 AND NEW.order_id IS NOT NULL THEN
      (SELECT supplier_id FROM purchase_orders WHERE id=NEW.order_id)
    ELSE NEW.party_id END, NEW.party_name,NEW.id,NEW.order_id,NEW.order_no,
 'CHARGE',NEW.total_amount-NEW.paid_amount,DATE(NEW.created_at));
