const AppError = require('../../utils/AppError')
const { assertBoundWarehouseInScope } = require('../../utils/warehouseScope')

const PURPOSES = {
  waybill: '电子面单', product_label: '产品条码', inventory_label: '库存标签',
  rack_label: '货架条码', location_label: '库位条码', container_label: '库存条码',
  package_label: '箱贴标签', pick_label: '取货标签',
}

// 同一仓的绑定、启停和区域编辑串行，防止两台设备同时放弃同一区域。
async function lockWarehouse(conn, warehouseId, scope) {
  const id = Number(warehouseId)
  assertBoundWarehouseInScope(scope, id || null, '仓库')
  if (!id) return
  const [[row]] = await conn.query(
    'SELECT id FROM inventory_warehouses WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
  if (!row) throw new AppError('仓库不存在', 404)
}

function covers(areaIds, needed) {
  return areaIds == null || needed.every(id => areaIds.includes(id))
}

async function checkCoverage(conn, warehouseId, previousTypes = []) {
  if (!warehouseId) return null
  const [areas] = await conn.query('SELECT id,name FROM warehouse_areas WHERE warehouse_id=? AND status=1 ORDER BY id', [warehouseId])
  if (!areas.length) return null
  const [bindings] = await conn.query(
    `SELECT b.print_type,b.area_ids,p.status,pc.credential_hash IS NOT NULL AND pc.revoked_at IS NULL AS usable
     FROM printer_bindings b
     LEFT JOIN printers p ON p.id=b.printer_id AND p.warehouse_id=b.warehouse_id AND p.type<>3
     LEFT JOIN print_clients pc ON pc.client_id=p.client_id AND (pc.warehouse_id IS NULL OR pc.warehouse_id=p.warehouse_id)
     WHERE b.warehouse_id=?`, [warehouseId])
  const missing = []
  for (const type of new Set([...previousTypes, ...bindings.map(r => r.print_type)])) {
    const active = bindings.filter(r => r.print_type === type && r.status === 1 && r.usable)
    const names = areas.filter(a => !active.some(r => covers(r.area_ids, [a.id]))).map(a => a.name)
    if (names.length) missing.push(`${names.join('、')}暂未绑定${PURPOSES[type] || type}打印机`)
  }
  if (!missing.length) return null
  const [[wh]] = await conn.query(
    `SELECT w.name, EXISTS(SELECT 1 FROM stock_init_batches b WHERE b.warehouse_id=w.id
       AND b.mode='opening' AND b.status IN (1,2,5,6) AND b.deleted_at IS NULL) AS opening
     FROM inventory_warehouses w WHERE w.id=?`, [warehouseId])
  const message = `${wh.name} ${missing.join('，')}`
  if (wh.opening) return message + '，期初建账期间可稍后完成配置。'
  throw new AppError(message + '，请先安排其他打印机覆盖。', 409, 'PRINT_AREA_UNCOVERED')
}

function canonicalUses(uses) {
  const ordered = uses.map(({ type, areaIds }) => [type, areaIds === null ? null : [...areaIds].sort((a, b) => a - b)])
  return JSON.stringify(ordered.sort(([a], [b]) => a.localeCompare(b)))
}

async function replaceUses(conn, printer, uses, expectedUses) {
  const { id, warehouse_id: wh, code } = printer
  if (!wh || !printer.client_id || printer.type === 3) throw new AppError('请先在所属电脑绑定标签或面单打印机', 400)
  const types = uses.map(u => u.type)
  if (new Set(types).size !== types.length || types.some(t => !Object.hasOwn(PURPOSES, t))) {
    throw new AppError('打印用途重复或无效', 400)
  }
  const [areas] = await conn.query('SELECT id FROM warehouse_areas WHERE warehouse_id=? AND status=1', [wh])
  const allowed = new Set(areas.map(a => a.id))
  const values = uses.map(({ type, areaIds }) => {
    if (areaIds !== null && (!Array.isArray(areaIds) || !areaIds.length || areaIds.some(i => !allowed.has(i)))) {
      throw new AppError('请选择当前仓库已启用的区域', 400, 'PRINT_AREA_INVALID')
    }
    return [wh, type, id, code, areaIds === null ? null : JSON.stringify([...new Set(areaIds)])]
  })
  const [prior] = await conn.query('SELECT print_type,area_ids FROM printer_bindings WHERE warehouse_id=? AND printer_id=? FOR UPDATE', [wh, id])
  if (expectedUses !== undefined) {
    const current = prior.map(r => ({ type: r.print_type, areaIds: r.area_ids }))
    if (canonicalUses(current) !== canonicalUses(expectedUses)) {
      throw new AppError('打印用途已变化，请重新打开核对', 409, 'PRINT_BINDING_CHANGED')
    }
  }
  await conn.query('DELETE FROM printer_bindings WHERE warehouse_id=? AND printer_id=?', [wh, id])
  if (values.length) await conn.query('INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code,area_ids) VALUES ?', [values])
  return checkCoverage(conn, wh, prior.map(r => r.print_type))
}

module.exports = { PURPOSES, lockWarehouse, checkCoverage, replaceUses, covers }
