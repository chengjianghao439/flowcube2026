-- 338: 拆分 ERP 决策权限与 PDA 现场执行权限，并修正预置岗位职责边界
-- 1) 新增库房现场作业资格 pda.warehouse.execute（不授给管理员/销售/采购/财务/库存专员）
-- 2) 拆分 stock.outbound.execute / stockcheck.approve / inbound.order.void_execute / stock.init.execute
-- 3) 回收销售员误授的 return.order.execute；为预置「仓库作业员」与「仓库管理员」补齐 PDA 执行权

-- A. 回收销售员（code='sales'）持有的退货实物执行权（销售只在 ERP 建单确认，实物收货/质检/上架由仓员在 PDA 完成）
DELETE rp
  FROM sys_role_permissions rp
  JOIN sys_roles r ON r.id = rp.role_id
 WHERE r.code = 'sales'
   AND rp.permission = 'return.order.execute';

-- B. 盘点 ERP 差异确认权（stockcheck.approve）：授予库存专员与已有 stockcheck.submit 的非纯作业员角色（平滑兼容）
INSERT IGNORE INTO sys_role_permissions (role_id, permission)
SELECT DISTINCT r.id, 'stockcheck.approve'
  FROM sys_roles r
  JOIN sys_role_permissions rp ON rp.role_id = r.id
 WHERE rp.permission = 'stockcheck.submit'
   AND r.code <> 'preset_warehouse_operator';

-- C. 为预置「仓库作业员」（preset_warehouse_operator）与内置「仓库管理员」（warehouse_manager / warehouse）授予库房现场作业资格与完整 PDA 执行权
INSERT IGNORE INTO sys_role_permissions (role_id, permission)
SELECT r.id, p.permission
  FROM sys_roles r
  CROSS JOIN (
    SELECT 'pda.warehouse.execute' AS permission
    UNION ALL SELECT 'sorting.bin.view'
    UNION ALL SELECT 'inbound.print.reprint'
    UNION ALL SELECT 'return.order.view'
    UNION ALL SELECT 'return.order.execute'
    UNION ALL SELECT 'stock.outbound.execute'
    UNION ALL SELECT 'inventory.disposal.view'
    UNION ALL SELECT 'inventory.disposal.execute'
    UNION ALL SELECT 'stockcheck.view'
    UNION ALL SELECT 'stockcheck.update'
    UNION ALL SELECT 'stockcheck.submit'
    UNION ALL SELECT 'inbound.order.void_execute'
    UNION ALL SELECT 'stock.init.execute'
    UNION ALL SELECT 'inventory.container.move'
    UNION ALL SELECT 'inventory.container.split'
    UNION ALL SELECT 'transfer.order.view'
    UNION ALL SELECT 'transfer.order.execute'
    UNION ALL SELECT 'warehouse.task.ship'
    UNION ALL SELECT 'warehouse.task.adjust'
    UNION ALL SELECT 'warehouse.task.adjust.view'
    UNION ALL SELECT 'warehouse.task.cancel_return'
    UNION ALL SELECT 'warehouse.task.cancel_return.view'
  ) p
 WHERE r.code IN ('preset_warehouse_operator', 'warehouse_manager', 'warehouse');
