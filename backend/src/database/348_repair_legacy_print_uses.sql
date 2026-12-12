-- 346 把停用占位也当成了本仓专机。先接续被挡住的公司库存机及三种独立用途。
-- 保留原绑定的时间。缺失 346 回执，或设备、绑定晚于其执行时间时不订正。
UPDATE printer_bindings b
JOIN printers p ON p.id=b.printer_id AND p.status=1 AND p.type<>3
JOIN db_migrations m ON m.filename='346_preserve_legacy_print_uses.sql'
JOIN printer_bindings old ON old.warehouse_id=p.warehouse_id AND old.print_type=b.print_type
LEFT JOIN (printer_bindings own LEFT JOIN printers op ON op.id=own.printer_id)
  ON own.warehouse_id=p.warehouse_id AND own.print_type=b.print_type
  AND (own.area_ids IS NOT NULL OR NOT (op.status <=> 0) OR own.updated_at>m.executed_at OR op.updated_at>m.executed_at)
SET b.warehouse_id=p.warehouse_id,b.updated_at=b.updated_at
WHERE b.warehouse_id=0 AND p.warehouse_id>0 AND b.area_ids IS NULL AND own.id IS NULL
  AND b.print_type IN ('inventory_label','product_label','package_label','waybill')
  AND b.updated_at<=m.executed_at AND p.updated_at<=m.executed_at;

-- 346 只会被同用途的全局或本仓记录挡住。先按这些证据补本仓旧用途，再移动全局记录。
-- 缺少占位证据时不推断用户是否主动解绑。已有专用、人工区域和无仓归属的默认机优先。
INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code,area_ids)
SELECT DISTINCT b.warehouse_id,blocked.print_type,b.printer_id,b.printer_code,NULL
FROM printer_bindings b
JOIN printers p ON p.id=b.printer_id AND p.warehouse_id=b.warehouse_id AND p.status=1 AND p.type<>3
JOIN db_migrations m ON m.filename='346_preserve_legacy_print_uses.sql'
JOIN printer_bindings blocked ON blocked.warehouse_id IN (0,b.warehouse_id)
  AND blocked.print_type IN ('container_label','location_label','rack_label','pick_label')
  AND blocked.area_ids IS NULL AND blocked.updated_at<=m.executed_at
JOIN printers bp ON bp.id=blocked.printer_id AND bp.updated_at<=m.executed_at
LEFT JOIN (printer_bindings stock
  JOIN printers sp ON sp.id=stock.printer_id AND sp.warehouse_id IS NULL AND sp.status=1 AND sp.type<>3
  JOIN print_clients sc ON sc.client_id=sp.client_id AND sc.warehouse_id IS NULL)
  ON stock.warehouse_id=0 AND stock.print_type='inventory_label' AND stock.area_ids IS NULL
  AND stock.updated_at<=m.executed_at AND sp.updated_at<=m.executed_at
LEFT JOIN (printer_bindings existing LEFT JOIN printers ep ON ep.id=existing.printer_id)
  ON existing.print_type=blocked.print_type
  AND (existing.warehouse_id=b.warehouse_id
       OR (existing.warehouse_id=0 AND (ep.warehouse_id IS NULL OR ep.warehouse_id=b.warehouse_id)))
  AND (existing.area_ids IS NOT NULL OR NOT (ep.status <=> 0) OR existing.updated_at>m.executed_at OR ep.updated_at>m.executed_at)
  -- 346 同秒从无仓库存机生成的公司用途晚于三份旧绑定，不能抢走本仓原有的库存回退。
  -- 必须另有本仓同用途停用占位。早于回执的公司专机及人工区域继续优先。
  AND NOT (stock.id IS NOT NULL AND existing.warehouse_id=0 AND existing.area_ids IS NULL
    AND existing.printer_id=stock.printer_id AND existing.printer_code=stock.printer_code
    AND existing.updated_at=m.executed_at AND existing.id>GREATEST(stock.id,b.id,blocked.id)
    AND blocked.warehouse_id=b.warehouse_id AND (bp.warehouse_id <=> b.warehouse_id) AND bp.status=0)
WHERE b.print_type='inventory_label' AND b.warehouse_id>0 AND b.area_ids IS NULL AND existing.id IS NULL
  AND b.updated_at<=m.executed_at AND p.updated_at<=m.executed_at;

-- 被停用专机挡住的有效公司默认，以及 346 为上述库存机生成的全局用途，归入设备所在仓。
-- 无仓库存机仍可派生公司用途时保留原专机槽位，避免重放 346 时给其他仓新增默认机。
UPDATE printer_bindings b
JOIN printers p ON p.id=b.printer_id AND p.status=1 AND p.type<>3
JOIN db_migrations m ON m.filename='346_preserve_legacy_print_uses.sql'
JOIN printer_bindings old ON old.warehouse_id=p.warehouse_id AND old.area_ids IS NULL
  AND (old.print_type=b.print_type OR (old.print_type='inventory_label' AND old.printer_id=b.printer_id))
  AND old.updated_at<=m.executed_at
LEFT JOIN (printer_bindings stock JOIN printers sp ON sp.id=stock.printer_id
  AND sp.warehouse_id IS NULL AND sp.status=1 AND sp.type<>3)
  ON stock.warehouse_id=0 AND stock.print_type='inventory_label'
LEFT JOIN (printer_bindings own LEFT JOIN printers op ON op.id=own.printer_id)
  ON own.warehouse_id=p.warehouse_id AND own.print_type=b.print_type
  AND (own.area_ids IS NOT NULL OR NOT (op.status <=> 0) OR own.updated_at>m.executed_at OR op.updated_at>m.executed_at)
SET b.warehouse_id=p.warehouse_id,b.updated_at=b.updated_at
WHERE b.warehouse_id=0 AND p.warehouse_id>0 AND b.area_ids IS NULL AND own.id IS NULL AND stock.id IS NULL
  AND b.print_type IN ('container_label','location_label','rack_label','pick_label')
  AND b.updated_at<=m.executed_at AND p.updated_at<=m.executed_at;
