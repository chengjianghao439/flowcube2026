-- 307: 为既有业务角色初始化「使用小满（assistant.use）」与「查看知识库（knowledge.view）」默认授权（幂等）。
-- 管理员可在「权限管理」页随时按角色勾选或取消；超管（role_id=1）按既有规则恒有全部权限。
-- 严格排除受限验收角色 smoke_limited，避免改变其仅保留 dashboard.view / inbound.order.view 的门禁契约。

INSERT IGNORE INTO sys_role_permissions (role_id, permission)
SELECT DISTINCT rp.role_id, 'assistant.use'
FROM sys_role_permissions rp
JOIN sys_roles r ON r.id = rp.role_id
WHERE r.code <> 'smoke_limited'
  AND rp.permission IN ('dashboard.view', 'report.view');

INSERT IGNORE INTO sys_role_permissions (role_id, permission)
SELECT DISTINCT rp.role_id, 'knowledge.view'
FROM sys_role_permissions rp
JOIN sys_roles r ON r.id = rp.role_id
WHERE r.code <> 'smoke_limited'
  AND rp.permission IN ('product.view', 'sale.order.view', 'purchase.order.view', 'inventory.view');
