-- 339: 独立拆分期初核实审批权限 stock.init.approve
-- 仅授予原持有 import.stock.execute 且非普通仓库作业员的角色

INSERT IGNORE INTO sys_role_permissions (role_id, permission)
SELECT DISTINCT r.id, 'stock.init.approve'
  FROM sys_roles r
  JOIN sys_role_permissions rp ON rp.role_id = r.id
 WHERE rp.permission = 'import.stock.execute'
   AND r.code <> 'preset_warehouse_operator';
