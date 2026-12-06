-- 迁移 316：拆分高危「撤回收货」权限 inbound.order.void_receipt（幂等）
-- 将已持有 inbound.order.cancel 的角色平滑补授 inbound.order.void_receipt，保持现有岗位可用，
-- 同时允许管理员单独回收高危的财务/库存反冲权限。

INSERT IGNORE INTO `sys_role_permissions` (`role_id`, `permission`)
SELECT DISTINCT `role_id`, 'inbound.order.void_receipt'
  FROM `sys_role_permissions`
 WHERE `permission` = 'inbound.order.cancel';
