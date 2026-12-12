-- 老版桌面端默认写公司级绑定。已有归属仓的设备按实际仓库接续，没有明确归属的旧记录保持原样。
-- 仓内已设专用打印机的场景保留原优先级，不额外加一台。
UPDATE printer_bindings b
JOIN printers p ON p.id=b.printer_id
LEFT JOIN printer_bindings own ON own.warehouse_id=p.warehouse_id AND own.print_type=b.print_type
SET b.warehouse_id=p.warehouse_id
WHERE b.warehouse_id=0 AND p.warehouse_id>0 AND own.id IS NULL;

-- 将过去库存标签机兼任的用途显式落库，升级后只按用途分配。
INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code,area_ids)
SELECT b.warehouse_id,t.print_type,b.printer_id,b.printer_code,b.area_ids
FROM printer_bindings b
JOIN printers p ON p.id=b.printer_id AND p.status=1 AND p.type<>3
CROSS JOIN (
  SELECT 'container_label' AS print_type UNION ALL SELECT 'location_label'
  UNION ALL SELECT 'rack_label' UNION ALL SELECT 'pick_label'
) t
LEFT JOIN printer_bindings existing
  ON existing.print_type=t.print_type AND existing.warehouse_id IN (0,b.warehouse_id)
WHERE b.print_type='inventory_label' AND existing.id IS NULL;
