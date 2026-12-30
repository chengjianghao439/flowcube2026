const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertInScope, scopeFilter } = require('../../utils/warehouseScope')
const { BINDING_TARGET_JOINS } = require('./rack-binding-target')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { findProductForScan } = require('../products/products.scan')

function fmtBindingRow(r) {
  return {
    id: Number(r.id),
    warehouseId: Number(r.warehouse_id),
    warehouseName: r.warehouse_name || null,
    productId: Number(r.product_id),
    productCode: r.product_code || null,
    productName: r.product_name || null,
    productBarcode: r.product_barcode || null,
    articleNumber: r.article_number || null,
    spec: r.spec || null,
    color: r.color || null,
    unit: r.unit || null,
    rackId: Number(r.rack_id),
    rackCode: r.rack_code || null,
    rackName: r.rack_name || null,
    rackBarcode: r.rack_barcode || null,
    rackZone: r.rack_zone || null,
    locationId: r.location_id != null ? Number(r.location_id) : null,
    locationCode: r.location_code || null,
    locationBarcode: r.location_barcode || null,
    isPrimary: Number(r.is_primary) === 1,
    createdByName: r.created_by_name || null,
    updatedByName: r.updated_by_name || null,
    createdAt: r.created_at || null,
    updatedAt: r.updated_at || null,
  }
}

const BINDING_SELECT_SQL = `
  SELECT b.id, b.warehouse_id, b.product_id, b.rack_id, b.location_id, b.is_primary,
         b.created_by_name, b.updated_by_name, b.created_at, b.updated_at,
         w.name AS warehouse_name,
         p.code AS product_code, p.name AS product_name, p.barcode AS product_barcode,
         p.article_number, p.spec, p.color, p.unit,
         r.code AS rack_code, r.name AS rack_name, r.barcode AS rack_barcode, r.zone AS rack_zone,
         l.code AS location_code, l.barcode AS location_barcode
    FROM product_rack_bindings b
    JOIN inventory_warehouses w ON w.id = b.warehouse_id AND w.deleted_at IS NULL
    JOIN product_items p ON p.id = b.product_id AND p.deleted_at IS NULL
    ${BINDING_TARGET_JOINS}
`

function normalizeEffectiveScope(scopeWarehouseIds, pdaWarehouseId) {
  if (pdaWarehouseId != null) {
    const wh = Number(pdaWarehouseId)
    if (!Number.isSafeInteger(wh) || wh <= 0) return []
    if (Array.isArray(scopeWarehouseIds) && !scopeWarehouseIds.map(Number).includes(wh)) return []
    return [wh]
  }
  return scopeWarehouseIds ?? null
}

/**
 * 批量加载商品在有效仓库范围内的活跃货架/库位绑定（按主位优先排序）。
 * 返回 Map<productId, Binding[]>，供按商品找货与库存查询复用，避免循环查库。
 */
async function loadProductBindingsMap(db, productIds, effectiveScopeWarehouseIds = null, warehouseId = null) {
  const map = new Map()
  const ids = [...new Set((productIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))]
  if (!ids.length) return map

  const conds = ['b.deleted_at IS NULL', 'b.product_id IN (?)', 'r.status = 1', '(b.location_id IS NULL OR l.status = 1)']
  const params = [ids]
  if (warehouseId != null) {
    conds.push('b.warehouse_id = ?')
    params.push(Number(warehouseId))
  }
  const scope = scopeFilter(effectiveScopeWarehouseIds, 'b.warehouse_id')
  const [rows] = await db.query(
    `${BINDING_SELECT_SQL}
     WHERE ${conds.join(' AND ')}${scope.sql}
     ORDER BY b.product_id ASC, b.is_primary DESC, b.id ASC`,
    [...params, ...scope.params],
  )
  for (const row of rows) {
    const formatted = fmtBindingRow(row)
    const list = map.get(formatted.productId) || []
    list.push(formatted)
    map.set(formatted.productId, list)
  }
  return map
}

async function queryBindingsByTarget({ warehouseId, rackId, locationId = null }, db = pool) {
  const conds = ['b.deleted_at IS NULL', 'b.warehouse_id = ?', 'b.rack_id = ?']
  const params = [Number(warehouseId), Number(rackId)]
  if (locationId != null) {
    conds.push('(b.location_id = ? OR b.location_id IS NULL)')
    params.push(Number(locationId))
  }
  const [rows] = await db.query(
    `${BINDING_SELECT_SQL}
     WHERE ${conds.join(' AND ')}
     ORDER BY (b.location_id IS NULL) ASC, b.is_primary DESC, p.code ASC, b.id ASC`,
    params,
  )
  return rows.map(fmtBindingRow)
}

/**
 * 解析 PDA 扫描的货架码（H…/RCK…/编码）或库位码（R…/LOC…/编码），
 * 返回标准化目标（货架 + 可选库位）及该位置当前已绑定的商品列表。
 */
async function resolveTarget(rawCode, { scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const code = String(rawCode || '').trim()
  if (!code) throw new AppError('请扫描货架码或库位码', 400)
  const effectiveScope = normalizeEffectiveScope(scopeWarehouseIds, pdaWarehouseId)
  return withReadSnapshot(pool, conn => readTarget(conn, code, effectiveScope, scopeWarehouseIds, pdaWarehouseId))
}

async function readTarget(conn, code, effectiveScope, scopeWarehouseIds, pdaWarehouseId) {
  const up = code.toUpperCase()

  const isExplicitRackBarcode = /^(?:H|RCK)\d+$/i.test(code)
  const isExplicitLocationBarcode = /^R\d+$/i.test(code) || /^LOC[-A-Z0-9]+$/i.test(code)

  let rackRow = null
  let locRow = null

  if (!isExplicitLocationBarcode) {
    const rScope = scopeFilter(effectiveScope, 'r.warehouse_id')
    const [rackRows] = await conn.query(
      `SELECT r.*, w.name AS warehouse_name
         FROM warehouse_racks r
         JOIN inventory_warehouses w ON w.id = r.warehouse_id AND w.deleted_at IS NULL
        WHERE r.deleted_at IS NULL
          AND (UPPER(r.barcode) = ? OR UPPER(r.code) = ?)
          ${rScope.sql}
        ORDER BY (UPPER(r.barcode) = ?) DESC, r.id ASC
        LIMIT 2`,
      [up, up, ...rScope.params, up],
    )
    if (rackRows.length > 1) {
      throw new AppError(`编码 ${code} 命中多个仓库的货架，请扫描货架条码（H…）或绑定设备仓库后重试`, 400)
    }
    if (rackRows.length === 1) {
      rackRow = rackRows[0]
    }
  }

  if (!rackRow && !isExplicitRackBarcode) {
    const lScope = scopeFilter(effectiveScope, 'wl.warehouse_id')
    const [locRows] = await conn.query(
      `SELECT wl.*, w.name AS warehouse_name
         FROM warehouse_locations wl
         JOIN inventory_warehouses w ON w.id = wl.warehouse_id AND w.deleted_at IS NULL
        WHERE wl.deleted_at IS NULL
          AND (UPPER(wl.barcode) = ? OR UPPER(wl.code) = ?)
          ${lScope.sql}
        ORDER BY (UPPER(wl.barcode) = ?) DESC, wl.id ASC
        LIMIT 2`,
      [up, up, ...lScope.params, up],
    )
    if (locRows.length > 1) {
      throw new AppError(`编码 ${code} 命中多个仓库的库位，请扫描库位条码（R…）或绑定设备仓库后重试`, 400)
    }
    if (locRows.length === 1) {
      locRow = locRows[0]
    }
  }

  if (!rackRow && !locRow) {
    throw new AppError(`未在本仓找到货架或库位「${code}」，请核对条码后重试`, 404, 'RACK_OR_LOCATION_NOT_FOUND')
  }

  if (locRow) {
    assertInScope(scopeWarehouseIds, locRow.warehouse_id, '库位')
    if (pdaWarehouseId != null && Number(locRow.warehouse_id) !== Number(pdaWarehouseId)) {
      throw new AppError('该库位不属于当前 PDA 绑定仓库', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    if (Number(locRow.status) !== 1) {
      throw new AppError(`库位 ${locRow.code} 已停用，无法绑定商品`, 400, 'LOCATION_DISABLED')
    }
    const locRackCode = String(locRow.rack || '').trim()
    if (!locRackCode) {
      throw new AppError(`库位 ${locRow.code} 未设置所属货架编码，请先在库位管理中维护货架归属`, 400, 'RACK_NOT_FOUND_FOR_LOCATION')
    }
    const [[matchedRack]] = await conn.query(
      `SELECT r.*, w.name AS warehouse_name
         FROM warehouse_racks r
         JOIN inventory_warehouses w ON w.id = r.warehouse_id AND w.deleted_at IS NULL
        WHERE r.warehouse_id = ? AND TRIM(r.code) = ? AND r.deleted_at IS NULL
        LIMIT 1`,
      [locRow.warehouse_id, locRackCode],
    )
    if (!matchedRack) {
      throw new AppError(`库位 ${locRow.code} 指向的货架「${locRackCode}」尚未建档，请先在货架管理中创建该货架`, 400, 'RACK_NOT_FOUND_FOR_LOCATION')
    }
    if (Number(matchedRack.status) !== 1) {
      throw new AppError(`库位 ${locRow.code} 所属货架「${matchedRack.code}」已停用，无法绑定商品`, 400, 'RACK_DISABLED')
    }
    rackRow = matchedRack
  } else {
    assertInScope(scopeWarehouseIds, rackRow.warehouse_id, '货架')
    if (pdaWarehouseId != null && Number(rackRow.warehouse_id) !== Number(pdaWarehouseId)) {
      throw new AppError('该货架不属于当前 PDA 绑定仓库', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    if (Number(rackRow.status) !== 1) {
      throw new AppError(`货架 ${rackRow.code} 已停用，无法绑定商品`, 400, 'RACK_DISABLED')
    }
  }

  const [[locCntRow]] = await conn.query(
    `SELECT COUNT(*) AS c
       FROM warehouse_locations
      WHERE warehouse_id = ? AND TRIM(rack) = ? AND status = 1 AND deleted_at IS NULL`,
    [rackRow.warehouse_id, String(rackRow.code || '').trim()],
  )

  const bindings = await queryBindingsByTarget({
    warehouseId: rackRow.warehouse_id,
    rackId: rackRow.id,
    locationId: locRow ? locRow.id : null,
  }, conn)

  return {
    targetType: locRow ? 'location' : 'rack',
    warehouseId: Number(rackRow.warehouse_id),
    warehouseName: rackRow.warehouse_name || null,
    rack: {
      id: Number(rackRow.id),
      code: rackRow.code,
      name: rackRow.name || '',
      barcode: rackRow.barcode || null,
      zone: rackRow.zone || '',
      activeLocationCount: Number(locCntRow?.c || 0),
    },
    location: locRow
      ? {
          id: Number(locRow.id),
          code: locRow.code,
          barcode: locRow.barcode || null,
          name: locRow.name || '',
        }
      : null,
    bindings,
  }
}

async function listBindings({ productId = null, rackId = null, locationId = null, warehouseId = null, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const effectiveScope = normalizeEffectiveScope(scopeWarehouseIds, pdaWarehouseId)
  const conds = ['b.deleted_at IS NULL']
  const params = []
  if (productId != null) { conds.push('b.product_id = ?'); params.push(Number(productId)) }
  if (rackId != null) { conds.push('b.rack_id = ?'); params.push(Number(rackId)) }
  if (locationId != null) { conds.push('b.location_id = ?'); params.push(Number(locationId)) }
  if (warehouseId != null) { conds.push('b.warehouse_id = ?'); params.push(Number(warehouseId)) }
  const scope = scopeFilter(effectiveScope, 'b.warehouse_id')
  const [rows] = await pool.query(
    `${BINDING_SELECT_SQL}
     WHERE ${conds.join(' AND ')}${scope.sql}
     ORDER BY b.is_primary DESC, p.code ASC, b.id ASC
     LIMIT 200`,
    [...params, ...scope.params],
  )
  return rows.map(fmtBindingRow)
}

const CONTAINER_CODE = /^(?:I|CNT|B)\d+$/i

function assertBindingProduct(row) {
  if (!row) throw new AppError('商品不存在', 404, 'PRODUCT_NOT_FOUND')
  if (Number(row.is_active) !== 1) throw new AppError(`商品「${row.name}」已停用，无法绑定`, 400, 'PRODUCT_DISABLED')
  return row
}

async function lockBindingProduct(conn, id) {
  // 包含首次绑定的空集合。与停用、删除、设主和解绑共用商品行锁。
  const [[row]] = await conn.query(
    'SELECT id, name, is_active FROM product_items WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
    [Number(id)],
  )
  return assertBindingProduct(row)
}

async function containerProductId(conn, raw, warehouseId) {
  // 迁移 016 的条码唯一索引不区分大小写。绑定不移动实物，箱码正在被作业改写时要求重扫。
  let c
  try {
    const [[container]] = await conn.query(
      `SELECT c.id, c.barcode, c.warehouse_id, c.status, c.container_type, c.product_id
         FROM inventory_containers c WHERE c.barcode = ? AND c.deleted_at IS NULL FOR SHARE NOWAIT`,
      [raw.toUpperCase()],
    )
    c = container
  } catch (error) {
    if (error.code === 'ER_LOCK_NOWAIT') throw new AppError('箱码正在作业中，请稍后重新扫描', 409, 'BINDING_CONTAINER_BUSY')
    throw error
  }
  if (!c) throw new AppError(`未找到库存条码「${raw}」`, 404, 'CONTAINER_NOT_FOUND')
  if (Number(c.warehouse_id) !== Number(warehouseId)) {
    throw new AppError(`库存条码「${c.barcode}」不属于当前仓库`, 403, 'PDA_WAREHOUSE_MISMATCH')
  }
  const isPlasticBox = Number(c.container_type) === 2 || /^B/i.test(String(c.barcode || ''))
  if (![1, 4].includes(Number(c.status)) && !(isPlasticBox && Number(c.status) === 2 && c.product_id)) {
    throw new AppError(`库存条码「${c.barcode}」已失效，请扫有效箱码或商品条码`, 404, 'BARCODE_UNRECOGNIZED')
  }
  if (!c.product_id) throw new AppError(`条码「${c.barcode}」当前未关联商品`, 400, 'PRODUCT_NOT_FOUND')
  return c.product_id
}

async function scanBindingProduct(conn, raw) {
  // 与移库共用编码、条码和旧编号解析。货号可能跨颜色或规格，停用商品也参与歧义判断。
  const exact = await findProductForScan(conn, raw)
  if (exact) return assertBindingProduct(exact)
  const [rows] = await conn.query(
    'SELECT id, name, is_active FROM product_items WHERE deleted_at IS NULL AND article_number = ? LIMIT 2', [raw],
  )
  if (rows.length > 1) throw new AppError('该货号对应多个商品，请扫描具体商品条码', 409, 'PRODUCT_ARTICLE_AMBIGUOUS')
  if (!rows.length) throw new AppError(`未找到条码或编码为「${raw}」的商品`, 404, 'PRODUCT_NOT_FOUND')
  return assertBindingProduct(rows[0])
}

async function resolveProductForBinding(conn, { productId, raw, warehouseId }) {
  if (!raw) {
    if (productId == null) throw new AppError('请扫描商品条码或库存箱码', 400)
    return lockBindingProduct(conn, productId)
  }

  const isContainer = CONTAINER_CODE.test(raw)
  const id = isContainer ? await containerProductId(conn, raw, warehouseId) : (await scanBindingProduct(conn, raw)).id
  if (productId != null && Number(productId) !== Number(id)) {
    throw new AppError('商品与所扫条码不一致，请重新扫描', 409, 'RACK_PRODUCT_MISMATCH')
  }
  const product = await lockBindingProduct(conn, id)
  if (!isContainer && Number((await scanBindingProduct(conn, raw)).id) !== Number(product.id)) {
    throw new AppError('条码对应的商品已变更，请重新扫描', 409, 'RACK_PRODUCT_MISMATCH')
  }
  return product
}

async function fetchBindingById(db, id) {
  const [[row]] = await db.query(
    `${BINDING_SELECT_SQL}
     WHERE b.id = ? AND b.deleted_at IS NULL
     LIMIT 1`,
    [id],
  )
  return row ? fmtBindingRow(row) : null
}

/**
 * PDA 绑定商品到本仓货架（可选细化具体库位）。
 * 幂等：同仓同商品同货架/库位已绑定时直接返回已有记录（不报错）；
 * 并发安全：事务内按 (warehouse_id, product_id) 行锁串行化主位切换。
 */
async function bindProductToRack(
  { rackId, locationId = null, productId = null, scanCode = null, setAsPrimary = false },
  operator = null,
  { scopeWarehouseIds = null, pdaWarehouseId = null } = {},
) {
  if (!Number.isSafeInteger(Number(pdaWarehouseId)) || Number(pdaWarehouseId) <= 0) {
    throw new AppError('该 PDA 设备未绑定具体仓库，无法绑定商品货架', 403, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
  }
  const whId = Number(pdaWarehouseId)
  assertInScope(scopeWarehouseIds, whId, '货架绑定')

  const conn = await pool.getConnection()
  try {
    const raw = String(scanCode ?? '').trim()
    // 商品码或货号须先定位，再锁主档。避免等锁前的查询冻结快照，漏掉并发绑定或条码变化。
    if (raw && !CONTAINER_CODE.test(raw)) await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()

    const [[rack]] = await conn.query(
      'SELECT id, warehouse_id, code, name, status FROM warehouse_racks WHERE id = ? AND deleted_at IS NULL FOR SHARE',
      [Number(rackId)],
    )
    if (!rack) throw new AppError('货架不存在', 404)
    if (Number(rack.warehouse_id) !== whId) {
      throw new AppError('该货架不属于当前 PDA 绑定仓库，无法绑定', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    if (Number(rack.status) !== 1) throw new AppError(`货架 ${rack.code} 已停用，无法绑定商品`, 400, 'RACK_DISABLED')

    let normalizedLocationId = null
    if (locationId != null) {
      const [[loc]] = await conn.query(
        'SELECT id, warehouse_id, code, rack, status FROM warehouse_locations WHERE id = ? AND deleted_at IS NULL FOR SHARE',
        [Number(locationId)],
      )
      if (!loc) throw new AppError('库位不存在', 404)
      if (Number(loc.warehouse_id) !== whId) {
        throw new AppError('该库位不属于当前 PDA 绑定仓库，无法绑定', 403, 'PDA_WAREHOUSE_MISMATCH')
      }
      if (Number(loc.status) !== 1) throw new AppError(`库位 ${loc.code} 已停用，无法绑定商品`, 400, 'LOCATION_DISABLED')
      if (String(loc.rack || '').trim() !== String(rack.code || '').trim()) {
        throw new AppError(`库位 ${loc.code} 不属于货架 ${rack.code}`, 400, 'LOCATION_RACK_MISMATCH')
      }
      normalizedLocationId = Number(loc.id)
    }

    const product = await resolveProductForBinding(conn, { productId, raw, warehouseId: whId })
    const [existingRows] = await conn.query(
      `SELECT id, rack_id, location_id, is_primary
         FROM product_rack_bindings
        WHERE warehouse_id = ? AND product_id = ? AND deleted_at IS NULL
        ORDER BY id ASC
        FOR UPDATE`,
      [whId, product.id],
    )

    const matched = existingRows.find(
      r => Number(r.rack_id) === Number(rack.id)
        && (r.location_id == null ? null : Number(r.location_id)) === normalizedLocationId,
    )

    const opUserId = operator?.userId ?? null
    const opUserName = operator?.realName || operator?.username || null
    let bindingId
    let alreadyBound = false
    let promotedToPrimary = false

    if (matched) {
      alreadyBound = true
      bindingId = Number(matched.id)
      if (setAsPrimary === true && Number(matched.is_primary) !== 1) {
        await conn.query(
          `UPDATE product_rack_bindings
              SET is_primary = 0, updated_by = ?, updated_by_name = ?
            WHERE warehouse_id = ? AND product_id = ? AND is_primary = 1 AND deleted_at IS NULL`,
          [opUserId, opUserName, whId, product.id],
        )
        await conn.query(
          `UPDATE product_rack_bindings
              SET is_primary = 1, updated_by = ?, updated_by_name = ?
            WHERE id = ? AND deleted_at IS NULL`,
          [opUserId, opUserName, bindingId],
        )
        promotedToPrimary = true
      }
    } else {
      const shouldBePrimary = existingRows.length === 0 || setAsPrimary === true
      if (shouldBePrimary && existingRows.some(r => Number(r.is_primary) === 1)) {
        await conn.query(
          `UPDATE product_rack_bindings
              SET is_primary = 0, updated_by = ?, updated_by_name = ?
            WHERE warehouse_id = ? AND product_id = ? AND is_primary = 1 AND deleted_at IS NULL`,
          [opUserId, opUserName, whId, product.id],
        )
      }
      const [insertRes] = await conn.query(
        `INSERT INTO product_rack_bindings
           (warehouse_id, product_id, rack_id, location_id, is_primary, created_by, created_by_name, updated_by, updated_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [whId, product.id, Number(rack.id), normalizedLocationId, shouldBePrimary ? 1 : 0, opUserId, opUserName, opUserId, opUserName],
      )
      bindingId = Number(insertRes.insertId)
      promotedToPrimary = shouldBePrimary
    }

    // 回执与页面清单来自一次查询，同连接提交前读完，避免先提交后借第二条连接。
    const targetBindings = await queryBindingsByTarget({
      warehouseId: whId,
      rackId: rack.id,
      locationId: normalizedLocationId,
    }, conn)
    const binding = targetBindings.find(b => b.id === bindingId && b.productId === Number(product.id) && b.locationId === normalizedLocationId)
    if (!binding) throw new AppError('货架绑定结果不完整，请重新核对', 409, 'RACK_BINDING_INCOMPLETE')
    await conn.commit()
    return {
      binding,
      alreadyBound,
      promotedToPrimary,
      targetBindings,
    }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function setPrimaryBinding(bindingId, operator = null, { scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  if (!Number.isSafeInteger(Number(pdaWarehouseId)) || Number(pdaWarehouseId) <= 0) {
    throw new AppError('该 PDA 设备未绑定具体仓库，无法设置主货架', 403, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
  }
  const whId = Number(pdaWarehouseId)
  assertInScope(scopeWarehouseIds, whId, '货架绑定')

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[ref]] = await conn.query(
      'SELECT id, warehouse_id, product_id, rack_id, location_id FROM product_rack_bindings WHERE id = ? AND deleted_at IS NULL',
      [Number(bindingId)],
    )
    if (!ref) throw new AppError('绑定记录不存在或已解绑', 404)
    if (Number(ref.warehouse_id) !== whId) {
      throw new AppError('该绑定记录不属于当前 PDA 绑定仓库', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    assertInScope(scopeWarehouseIds, ref.warehouse_id, '货架绑定')

    await conn.query('SELECT id FROM product_items WHERE id = ? FOR UPDATE', [ref.product_id])
    const [rows] = await conn.query(
      `SELECT id, is_primary FROM product_rack_bindings
        WHERE warehouse_id = ? AND product_id = ? AND deleted_at IS NULL
        ORDER BY id ASC
        FOR UPDATE`,
      [whId, ref.product_id],
    )
    const target = rows.find(r => Number(r.id) === Number(bindingId))
    if (!target) throw new AppError('绑定记录不存在或已解绑', 404)

    const opUserId = operator?.userId ?? null
    const opUserName = operator?.realName || operator?.username || null
    if (Number(target.is_primary) !== 1) {
      await conn.query(
        `UPDATE product_rack_bindings
            SET is_primary = 0, updated_by = ?, updated_by_name = ?
          WHERE warehouse_id = ? AND product_id = ? AND is_primary = 1 AND deleted_at IS NULL`,
        [opUserId, opUserName, whId, ref.product_id],
      )
      await conn.query(
        `UPDATE product_rack_bindings
            SET is_primary = 1, updated_by = ?, updated_by_name = ?
          WHERE id = ? AND deleted_at IS NULL`,
        [opUserId, opUserName, Number(bindingId)],
      )
    }

    const binding = await fetchBindingById(conn, Number(bindingId))
    await conn.commit()
    return binding
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function unbindProduct(bindingId, operator = null, { scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  if (!Number.isSafeInteger(Number(pdaWarehouseId)) || Number(pdaWarehouseId) <= 0) {
    throw new AppError('该 PDA 设备未绑定具体仓库，无法解除货架绑定', 403, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
  }
  const whId = Number(pdaWarehouseId)
  assertInScope(scopeWarehouseIds, whId, '货架绑定')

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[ref]] = await conn.query(
      'SELECT id, warehouse_id, product_id, is_primary FROM product_rack_bindings WHERE id = ? AND deleted_at IS NULL',
      [Number(bindingId)],
    )
    if (!ref) throw new AppError('绑定记录不存在或已解绑', 404)
    if (Number(ref.warehouse_id) !== whId) {
      throw new AppError('该绑定记录不属于当前 PDA 绑定仓库', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    assertInScope(scopeWarehouseIds, ref.warehouse_id, '货架绑定')

    await conn.query('SELECT id FROM product_items WHERE id = ? FOR UPDATE', [ref.product_id])
    const [rows] = await conn.query(
      `SELECT id, is_primary FROM product_rack_bindings
        WHERE warehouse_id = ? AND product_id = ? AND deleted_at IS NULL
        ORDER BY id ASC
        FOR UPDATE`,
      [whId, ref.product_id],
    )
    const target = rows.find(r => Number(r.id) === Number(bindingId))
    if (!target) throw new AppError('绑定记录不存在或已解绑', 404)

    const opUserId = operator?.userId ?? null
    const opUserName = operator?.realName || operator?.username || null
    await conn.query(
      `UPDATE product_rack_bindings
          SET deleted_at = NOW(), is_primary = 0, updated_by = ?, updated_by_name = ?
        WHERE id = ? AND deleted_at IS NULL`,
      [opUserId, opUserName, Number(bindingId)],
    )

    let promotedBindingId = null
    if (Number(target.is_primary) === 1) {
      const nextPrimary = rows.find(r => Number(r.id) !== Number(bindingId))
      if (nextPrimary) {
        await conn.query(
          `UPDATE product_rack_bindings
              SET is_primary = 1, updated_by = ?, updated_by_name = ?
            WHERE id = ? AND deleted_at IS NULL`,
          [opUserId, opUserName, Number(nextPrimary.id)],
        )
        promotedBindingId = Number(nextPrimary.id)
      }
    }

    await conn.commit()
    return {
      unboundId: Number(bindingId),
      promotedBindingId,
    }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  resolveTarget,
  listBindings,
  loadProductBindingsMap,
  bindProductToRack,
  setPrimaryBinding,
  unbindProduct,
}
