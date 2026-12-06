-- 迁移 317：销售全链路闭环结构补齐（幂等）
-- 1. sale_returns.executed_at：固化销售退货入库完成时刻，避免凭证锚定易变的 updated_at
-- 2. 回填历史手工应收/应付（order_id IS NULL）在 party_ledger_events 中缺失的 party_id
--    （新增手工账款由 payments.service.create 在同事务写回 party_ledger_events.party_id，
--     不在迁移中新建/重建 TRIGGER，确保生产 binlog 开启且 log_bin_trust_function_creators=0 时预检通过）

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
