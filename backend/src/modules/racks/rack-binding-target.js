'use strict'

// b 为定位记录。整架记录没有库位，具体库位必须仍在同仓同架。
// 将条件放进货架内连接，避免库位不匹配时被 LEFT JOIN 降格为整架记录。
// 与 PDA 绑定的去空白、区分大小写的编码比较一致。
const BINDING_TARGET_JOINS = `
  LEFT JOIN warehouse_locations l ON l.id = b.location_id AND l.warehouse_id = b.warehouse_id AND l.deleted_at IS NULL
  JOIN warehouse_racks r ON r.id = b.rack_id AND r.warehouse_id = b.warehouse_id AND r.deleted_at IS NULL
    AND (b.location_id IS NULL OR (l.id IS NOT NULL AND CAST(TRIM(l.rack) AS BINARY) = CAST(TRIM(r.code) AS BINARY)))`

module.exports = { BINDING_TARGET_JOINS }
