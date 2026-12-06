-- 320: 为轻量工资管理模块启用独立权限码 hr.payroll.view / hr.payroll.manage，与已下线的重型会计权限脱钩（幂等）。
-- 自动继承原有 accounting.ledger.view -> hr.payroll.view、accounting.voucher.manage -> hr.payroll.manage 的角色授权，
-- 避免既有财务/人事角色升级后出现 403；严格排除受限验收角色 smoke_limited。

INSERT IGNORE INTO sys_role_permissions (role_id, permission)
SELECT DISTINCT rp.role_id, 'hr.payroll.view'
FROM sys_role_permissions rp
JOIN sys_roles r ON r.id = rp.role_id
WHERE r.code <> 'smoke_limited'
  AND rp.permission = 'accounting.ledger.view';

INSERT IGNORE INTO sys_role_permissions (role_id, permission)
SELECT DISTINCT rp.role_id, 'hr.payroll.manage'
FROM sys_role_permissions rp
JOIN sys_roles r ON r.id = rp.role_id
WHERE r.code <> 'smoke_limited'
  AND rp.permission = 'accounting.voucher.manage';
