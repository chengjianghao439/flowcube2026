-- 复核、装箱使用独立系统岗位。若预留编码已被自定义岗位占用，唯一键冲突中止，避免误授权。
INSERT INTO sys_roles (code, name, remark, is_system)
SELECT 'preset_warehouse_reviewer', '复核员', '负责出库复核与装箱，可查看同仓任务，不可拣货', 1
 WHERE NOT EXISTS (
   SELECT 1 FROM sys_roles
    WHERE BINARY code = 'preset_warehouse_reviewer' AND is_system = 1
 );

INSERT IGNORE INTO sys_role_permissions (role_id, permission)
SELECT r.id, p.permission
  FROM sys_roles r
 CROSS JOIN (
   SELECT 'pda.warehouse.execute' AS permission
   UNION ALL SELECT 'warehouse.task.view'
   UNION ALL SELECT 'warehouse.task.check'
   UNION ALL SELECT 'warehouse.task.check_done'
   UNION ALL SELECT 'warehouse.task.pack'
   UNION ALL SELECT 'warehouse.task.pack_done'
   UNION ALL SELECT 'sorting.bin.view'
   UNION ALL SELECT 'scan.log.view'
   UNION ALL SELECT 'scan.log.create'
   UNION ALL SELECT 'print.job.reprint'
 ) p
 WHERE r.code = 'preset_warehouse_reviewer' AND r.is_system = 1;

-- 不自动改派员工。系统管理员保持原有权限。
DELETE rp FROM sys_role_permissions rp
  JOIN sys_roles r ON r.id = rp.role_id
 WHERE r.id <> 1
   AND ((r.code <> 'preset_warehouse_reviewer' AND rp.permission IN
         ('warehouse.task.check', 'warehouse.task.check_done', 'warehouse.task.pack', 'warehouse.task.pack_done'))
     OR (r.code = 'preset_warehouse_reviewer' AND rp.permission IN ('warehouse.task.pick', 'picking.wave.manage')));

UPDATE sys_roles
   SET remark = '系统预置岗位：收货、上架、拣货与分拣'
 WHERE code = 'preset_warehouse_operator' AND is_system = 1
   AND remark = '系统预置岗位：收货、上架、拣货、复核与打包';
