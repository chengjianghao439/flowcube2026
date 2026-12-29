const { assertQtyPrecision } = require('../../utils/qtyPrecision')
const { createHash } = require('node:crypto')
const ExcelJS = require('exceljs')
const { parseBudgetedRows } = require('./importBudget')
const { priceListRowId, priceListSalePrice, PRICE_LIST_OVERFLOW } = require('../price-lists/price-list-values')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { generateMasterCode } = require('../../utils/codeGenerator')
const { getStockProjection } = require('../../engine/containerEngine')
const { stageStockImportRow } = require('./import.stock-init')
const { SETTLEMENT_TYPE, normalizeTermsDays } = require('../../constants/settlementType')
const { normalizePartyProfile } = require('../../utils/partyProfile')
const { scopeFilter } = require('../../utils/warehouseScope')
const { openStockImportRun, getStockImportStatus, readProgress, claimRow, hasLaterAppliedRow, completeRow, recordRowFailure } = require('./stockImportBatches')

// 仅导入入口使用严格枚举；历史记录读取仍由 settlementType.normalizeSettlementType 兼容旧值。
function parseImportedSettlementType(value) {
  switch (String(value ?? '').trim()) {
    case '现结':
    case '1':
      return SETTLEMENT_TYPE.CASH
    case '':
    case '月结':
    case '2':
      return SETTLEMENT_TYPE.MONTHLY
    default:
      throw new AppError('结算方式仅支持现结/1或月结/2，留空默认为月结', 400)
  }
}


async function buildWorkbookBuffer(sheets) {
  const workbook = new ExcelJS.Workbook()
  sheets.forEach(({ name, rows, widths, textColumns = [] }) => {
    const ws = workbook.addWorksheet(name)
    if (Array.isArray(widths)) ws.columns = widths.map((width) => ({ width }))
    for (const column of textColumns) ws.getColumn(column).numFmt = '@'
    rows.forEach((row) => ws.addRow(row))
  })
  return workbook.xlsx.writeBuffer()
}

// Complete bounded parsing before any import batch, code allocation, or business write.
async function readSheetRows(fileBuffer, options) {
  return parseBudgetedRows(fileBuffer, options)
}

async function parseProductImportRows(fileBuffer) {
  const rows = await readSheetRows(fileBuffer, { entity: 'products', preserveRowNumbers: true })
  if (rows.length < 2) throw new AppError('文件无数据行', 400)
  return rows
    .slice(1)
    .map((row, index) => ({ row, rowNumber: index + 2 }))
    .filter(({ row }) => row.some((v) => String(v ?? '').trim() !== ''))
}

async function parseStockImportRows(fileBuffer) {
  const parsed = await readSheetRows(fileBuffer, { entity: 'stock', preserveRowNumbers: true })
  const { sourceRows = parsed, legacyRows = parsed } = parsed
  const entries = []
  const blankIndices = []
  // 旧版以首个存在的行为表头，按首列非空的行顺序分配续传键。保留该键，
  // 避免补报缺编码行时将后续商品错配到其他行的回执。
  const header = legacyRows.findIndex(Array.isArray)
  let legacyCount = 0
  for (const [index, row] of sourceRows.entries()) {
    if (!row || index <= header) continue
    const rowIndex = legacyRows[index]?.[0] ? legacyCount++ : null
    if (row.some(value => String(value ?? '').trim() !== '')) {
      entries.push({ row, rowIndex, rowNumber: index + 1, laterRows: { nextLegacy: legacyCount } })
    } else if (rowIndex !== null) blankIndices.push(rowIndex)
  }
  if (!entries.length) throw new AppError('文件无数据行', 400)
  let next = legacyCount
  for (const entry of entries) {
    if (entry.rowIndex == null) entry.rowIndex = next++
    // 原有行和补充行各自保持文件顺序。两个区间分别标识当前行之后的回执。
    entry.laterRows.legacyCount = legacyCount
    entry.laterRows.nextExtra = next
  }
  if (!entries.some(({ row }) => hasStockCode(row))) {
    throw new AppError(`第${entries[0].rowNumber}行：请填写商品编码`, 400)
  }
  return { entries, legacyCount, blankIndices }
}

function hasStockCode(row) {
  return row[0] === 0 || (Boolean(row[0]) && String(row[0]).trim() !== '')
}

async function buildProductTemplate() {
  const rows = [
    ['商品名称*', '单位*', '型号*', '颜色*', '供应商型号', '进价*', '销售价A', '销售价B', '销售价C', '销售价D', '商品分类', '供应商', '条码'],
    ['示例商品', '个', 'ABC-100', '红色', 'ABC-替换件', '10.00', '15.00', '18.00', '20.00', '25.00', '', '', ''],
  ]
  const widths = [22, 6, 12, 8, 16, 10, 10, 10, 10, 10, 18, 18, 18]
  return {
    filename: '商品导入模板.xlsx',
    buffer: await buildWorkbookBuffer([{ name: '商品导入', rows, widths }]),
  }
}

async function loadImportCategoryMap() {
  const [rows] = await pool.query('SELECT id, name, parent_id FROM product_categories WHERE deleted_at IS NULL')
  const byId = new Map(rows.map((r) => [Number(r.id), r]))
  const map = new Map()
  const buildChain = (id) => {
    const parts = []
    let cur = byId.get(id)
    const seen = new Set()
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      parts.unshift(String(cur.name || '').trim())
      cur = cur.parent_id ? byId.get(Number(cur.parent_id)) : null
    }
    return parts
  }
  for (const row of rows) {
    const id = Number(row.id)
    const name = String(row.name || '').trim()
    const chain = buildChain(id)
    if (name && !map.has(name)) map.set(name, id)
    if (chain.length > 1) {
      map.set(chain.join(' > '), id)
      map.set(chain.join('/'), id)
    }
  }
  return map
}

async function loadImportSupplierMap() {
  const [rows] = await pool.query('SELECT id, code, name FROM supply_suppliers WHERE deleted_at IS NULL')
  const map = new Map()
  for (const row of rows) {
    const id = Number(row.id)
    const name = String(row.name || '').trim()
    const code = String(row.code || '').trim()
    if (name && !map.has(name)) map.set(name, id)
    if (code && !map.has(code)) map.set(code, id)
  }
  return map
}

async function importProducts({ fileBuffer }) {
  const dataRows = await parseProductImportRows(fileBuffer)

  let success = 0
  let skip = 0
  const errors = []

  const toPrice = (value, label, required = false) => {
    if (value == null || String(value).trim() === '') {
      if (required) throw new AppError(`${label}为必填`, 400)
      return null
    }
    const price = Number(value)
    if (!Number.isFinite(price) || (required ? price <= 0 : price < 0)) {
      throw new AppError(`${label}必须为${required ? '大于零' : '非负'}的有效价格`, 400)
    }
    return price
  }

  const cut = (v, max) => {
    const s = String(v || '').trim()
    return s ? s.slice(0, max) : null
  }

  const hasCategoryInput = dataRows.some(({ row }) => String(row[10] || '').trim())
  const hasSupplierInput = dataRows.some(({ row }) => String(row[11] || '').trim())
  const [categoryMap, supplierMap] = await Promise.all([
    hasCategoryInput ? loadImportCategoryMap() : Promise.resolve(null),
    hasSupplierInput ? loadImportSupplierMap() : Promise.resolve(null),
  ])

  for (const { row, rowNumber } of dataRows) {
    const [
      name, unit, spec, color, articleNumber, costPrice,
      salePriceA, salePriceB, salePriceC, salePriceD,
      categoryName, supplierName, barcode,
    ] = row
    if (!name || !unit || !spec || !color) {
      errors.push(`第${rowNumber}行：名称、单位、型号、颜色、进价为必填`)
      continue
    }

    let conn = null
    try {
      // 供应商型号：供应商给的型号文本，人工填写、缺省 NULL（2026-09 起不再自动生成货号/补齐6位）
      const finalArticle = String(articleNumber || '').trim() || null
      const cp = toPrice(costPrice, '进价', true)
      const pa = toPrice(salePriceA, '销售价A')
      const pb = toPrice(salePriceB, '销售价B')
      const pc = toPrice(salePriceC, '销售价C')
      const pd = toPrice(salePriceD, '销售价D')

      const categoryKey = String(categoryName || '').trim()
      let categoryId = null
      if (categoryKey) {
        categoryId = categoryMap?.get(categoryKey) ?? null
        if (!categoryId) throw new AppError(`商品分类「${categoryKey}」不存在`, 400)
      }

      const supplierKey = String(supplierName || '').trim()
      let supplierId = null
      if (supplierKey) {
        supplierId = supplierMap?.get(supplierKey) ?? null
        if (!supplierId) throw new AppError(`供应商「${supplierKey}」不存在`, 400)
      }

      const explicitBarcode = cut(barcode, 100)
      const trimmedUnit = cut(unit, 20)

      // 取号、写商品与写基准单位必须在同一事务内完成，遇撞号换号重试一次（对齐 products.service.js）
      conn = await pool.getConnection()
      await conn.beginTransaction()
      // 整表预读与逐行写入之间可能换档。只锁本行原编号，不能改挂同名新供应商。
      if (supplierId != null) {
        const [[supplier]] = await conn.query('SELECT id FROM supply_suppliers WHERE id=? AND deleted_at IS NULL FOR SHARE', [supplierId])
        if (!supplier) throw new AppError(`供应商「${supplierKey}」不存在`, 400)
      }
      let insertId = null
      for (let attempt = 0; attempt < 2 && insertId == null; attempt += 1) {
        const code = await generateMasterCode(conn, 'P', 'product_items')
        const skuCode = await generateMasterCode(conn, 'SKU', 'product_items', 'sku_code')
        const finalBarcode = explicitBarcode || await generateMasterCode(conn, 'BC', 'product_items', 'barcode')
        try {
          const [r] = await conn.query(
            `INSERT INTO product_items
              (code, sku_code, name, category_id, supplier_id, unit, spec, color, barcode, article_number, cost_price, sale_price, sale_price_a, sale_price_b, sale_price_c, sale_price_d)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [
              code,
              skuCode,
              cut(name, 150),
              categoryId,
              supplierId,
              trimmedUnit,
              cut(spec, 200),
              cut(color, 60),
              finalBarcode,
              finalArticle,
              cp,
              pa ?? 0,
              pa,
              pb,
              pc,
              pd,
            ],
          )
          insertId = r.insertId
        } catch (e) {
          if (e.code !== 'ER_DUP_ENTRY' || attempt > 0) {
            if (e.code === 'ER_DUP_ENTRY' && explicitBarcode) {
              throw new AppError(`条码「${explicitBarcode}」已存在`, 409)
            }
            throw e
          }
        }
      }
      await conn.query(
        `INSERT INTO product_units (product_id, unit_name, conversion_rate, is_base, sort_order)
         VALUES (?, ?, 1, 1, 0)`,
        [insertId, trimmedUnit],
      )
      await conn.commit()
      success += 1
    } catch (error) {
      if (conn) {
        try { await conn.rollback() } catch { /* ignore rollback error */ }
      }
      errors.push(`第${rowNumber}行：${error instanceof AppError ? error.message : '导入失败（数据格式或约束不符）'}`)
    } finally {
      if (conn) conn.release()
    }
  }

  return {
    data: { success, skip, errors },
    message: `导入完成：成功${success}条，跳过${skip}条${errors.length ? `，失败${errors.length}条` : ''}`,
  }
}

async function buildStockTemplate(scopeWarehouseIds = null) {
  const [products] = await pool.query(
    'SELECT code, name, unit FROM product_items WHERE deleted_at IS NULL ORDER BY code LIMIT 100',
  )
  const scope = scopeFilter(scopeWarehouseIds, 'id')
  const [warehouses] = await pool.query(
    `SELECT id, name FROM inventory_warehouses WHERE deleted_at IS NULL AND is_active=1${scope.sql}`,
    scope.params,
  )

  const stockRows = [
    ['商品编码*（需已存在）', '仓库ID*', '库存数量*'],
    ...products.flatMap((product) => warehouses.map((warehouse) => [product.code, warehouse.id, 0])),
  ]
  const warehouseRows = [
    ['仓库ID', '仓库名称'],
    ...warehouses.map((warehouse) => [warehouse.id, warehouse.name]),
  ]

  return {
    filename: '库存初始化模板.xlsx',
    buffer: await buildWorkbookBuffer([
      { name: '库存初始化', rows: stockRows, textColumns: [1] },
      { name: '仓库参考', rows: warehouseRows },
    ]),
  }
}

async function importSingleStockRow({
  batchId,
  rowIndex,
  rowNumber,
  laterRows,
  row,
  userId,
  operatorName,
  scopeWarehouseIds,
}) {
  const [code, warehouseId, qty] = row
  if (!hasStockCode(row)) return { ok: false, error: `第${rowNumber}行：请填写商品编码` }
  if (!String(warehouseId ?? '').trim() || !String(qty ?? '').trim()) {
    return { ok: false, error: `第${rowNumber}行：数据不完整` }
  }

  // 仓库 scope 校验（2026-08-30 审计）：文件内 warehouseId 由用户控制，限仓用户不得对他仓做库存调整
  if (Array.isArray(scopeWarehouseIds) && !scopeWarehouseIds.includes(Number(warehouseId))) {
    return { ok: false, error: `第${rowNumber}行：无权限操作仓库 ${warehouseId}` }
  }

  const connection = await pool.getConnection()
  try {
    await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await connection.beginTransaction()
    if (await claimRow(connection, batchId, rowIndex)) {
      await connection.commit()
      return { ok: true }
    }
    const [[product]] = await connection.query(
      'SELECT id, code, name, unit FROM product_items WHERE code=? AND deleted_at IS NULL',
      [String(code).trim()],
    )
    if (!product) {
      await connection.rollback()
      return { ok: false, error: `第${rowNumber}行：商品编码"${code}"不存在` }
    }

    const [[warehouse]] = await connection.query(
      'SELECT id, name FROM inventory_warehouses WHERE id=? AND deleted_at IS NULL AND is_active=1 FOR SHARE',
      [+warehouseId],
    )
    if (!warehouse) {
      await connection.rollback()
      return { ok: false, error: `第${rowNumber}行：仓库 ${warehouseId} 不存在或已停用` }
    }

    const target = Number(qty)
    if (!Number.isFinite(target) || target < 0) {
      await connection.rollback()
      return { ok: false, error: `第${rowNumber}行：库存数量无效` }
    }

    await assertQtyPrecision(connection, [{ productId: product.id, qty, label: '导入库存数量' }])
    const { quantity: current } = await getStockProjection(connection, {
      productId: product.id,
      warehouseId: +warehouseId,
      lock: false,
    })
    if (await hasLaterAppliedRow(connection, batchId, laterRows, product.id, Number(warehouseId))) {
      await completeRow(connection, batchId, rowIndex, product.id, Number(warehouseId))
      await connection.commit()
      return { ok: true }
    }

    // ERP 上传库存导入文件仅生成待核清单（stock_init_batches / stock_init_items），
    // 不直接增减容器与现货库存；由仓库在 PDA「期初核实」逐项核对与建标复扫后落账。
    const staged = await stageStockImportRow(connection, {
      importBatchId: batchId,
      rowIndex,
      product,
      warehouse,
      targetQty: target,
      currentBookQty: current,
      userId,
      operatorName,
    })

    await completeRow(connection, batchId, rowIndex, product.id, Number(warehouseId))
    await connection.commit()
    return { ok: true, batchNo: staged.batchNo }
  } catch (error) {
    await connection.rollback()
    // 错误脱敏（2026-08-22 加固）：不回显 MySQL 原始 message（schema 细节）
    const safe = error instanceof AppError ? error.message : '导入失败（数据格式或约束不符）'
    return { ok: false, error: `第${rowNumber}行：${safe}` }
  } finally {
    connection.release()
  }
}

async function importStock({ fileBuffer, originalName, operator, scopeWarehouseIds = null, requestKey }) {
  const { entries, legacyCount, blankIndices } = await parseStockImportRows(fileBuffer)
  const run = await openStockImportRun({
    fileBuffer, originalName, operator, scopeWarehouseIds, requestKey,
    dataRows: entries.map(entry => entry.row), legacyCount, blankIndices,
  })
  const userId = operator.userId
  const operatorName = operator?.realName || operator?.operatorName || '未知'

  const stagedBatches = new Set()
  for (const entry of entries) {
    const outcome = await importSingleStockRow({
      batchId: run.batchId,
      ...entry,
      userId,
      operatorName,
      scopeWarehouseIds: run.warehouseIds,
    })
    if (!outcome.ok) await recordRowFailure(run.batchId, entry.rowIndex, outcome.error)
    else if (outcome.batchNo) stagedBatches.add(outcome.batchNo)
  }

  const data = await readProgress(run)
  return {
    data: { ...data, pendingInitBatches: [...stagedBatches] },
    message: `导入预检完成：已生成待核清单 ${data.success} 条${data.errors.length ? `，失败${data.errors.length}条` : ''}，请仓库在 PDA「期初核实」逐项核实后生效`,
  }
}

// ── 客户导入 ──────────────────────────────────────────────────────────────────
// 列：code/name/contact/phone/settlement_type/credit_limit/[address]；旧六列继续兼容。
// 与 customers.service.create 口径一致：名称查重、结算方式严格校验、账期归零、授信额度可空。

async function buildCustomerTemplate() {
  const rows = [
    ['客户编码', '客户名称*', '联系人', '电话', '结算方式(现结/1/月结/2；空=月结)', '授信额度', '地址（选填）'],
    ['C0001', '示例客户', '张三', '13800000000', '现结', '50000', '北京市朝阳区'],
  ]
  const widths = [14, 24, 12, 20, 36, 14, 30]
  return {
    filename: '客户导入模板.xlsx',
    buffer: await buildWorkbookBuffer([{ name: '客户导入', rows, widths }]),
  }
}

async function importCustomers({ fileBuffer }) {
  const rows = await readSheetRows(fileBuffer, { entity: 'customers', preserveSettlementLexeme: true, preserveRowNumbers: true })
  const dataRows = rows.slice(1).map((row, index) => ({ row, rowNumber: index + 2 })).filter(({ row }) => row.some(value => String(value ?? '').trim() !== ''))
  if (!dataRows.length) throw new AppError('文件无数据行', 400)

  let success = 0
  const errors = []
  for (const { row, rowNumber } of dataRows) {
    const [code, name, contact, phone, settlementType, creditLimit, address] = row
    let conn = null
    try {
      const profile = normalizePartyProfile({ name: String(name ?? ''), contact: String(contact ?? ''), phone: String(phone ?? ''), address: String(address ?? '') }, '客户')
      const normalizedName = profile.name
      const settle = parseImportedSettlementType(settlementType)
      const terms = normalizeTermsDays(settle, null)
      let limit = null
      if (creditLimit !== '' && creditLimit !== null && creditLimit !== undefined) {
        const parsedLimit = Number(creditLimit)
        if (!Number.isFinite(parsedLimit) || parsedLimit < 0) {
          throw new AppError('授信额度必须为非负数字', 400)
        }
        limit = parsedLimit
      }

      conn = await pool.getConnection()
      await conn.beginTransaction()
      // 名称唯一（与 customers.service.ensureCustomerNameUnique 同口径）
      const [dup] = await conn.query(
        'SELECT id FROM sale_customers WHERE name=? AND deleted_at IS NULL LIMIT 1',
        [normalizedName],
      )
      if (dup[0]) {
        await conn.rollback()
        errors.push(`第${rowNumber}行：客户名称"${normalizedName}"已存在`)
        continue
      }

      const explicitCode = String(code ?? '').trim()
      if (explicitCode) {
        const [codeDup] = await conn.query(
          'SELECT id FROM sale_customers WHERE code=? AND deleted_at IS NULL LIMIT 1',
          [explicitCode],
        )
        if (codeDup[0]) {
          await conn.rollback()
          errors.push(`第${rowNumber}行：客户编码"${explicitCode}"已存在`)
          continue
        }
      }

      let inserted = false
      for (let attempt = 0; attempt < 2 && !inserted; attempt += 1) {
        const finalCode = explicitCode || await generateMasterCode(conn, 'CUS', 'sale_customers')
        try {
          await conn.query(
            `INSERT INTO sale_customers
               (code,name,contact,phone,price_level,settlement_type,payment_terms_days,credit_limit,address)
             VALUES (?,?,?,?,?,?,?,?,?)`,
            [
              finalCode,
              normalizedName,
              profile.contact || null,
              profile.phone || null,
              'A',
              settle,
              terms,
              limit,
              profile.address || null,
            ],
          )
          inserted = true
        } catch (e) {
          if (e.code !== 'ER_DUP_ENTRY' || explicitCode || attempt > 0) {
            if (e.code === 'ER_DUP_ENTRY' && explicitCode) {
              throw new AppError(`客户编码"${explicitCode}"已存在`, 409)
            }
            throw e
          }
        }
      }
      await conn.commit()
      success += 1
    } catch (error) {
      if (conn) {
        try { await conn.rollback() } catch { /* ignore rollback error */ }
      }
      errors.push(`第${rowNumber}行：${error instanceof AppError ? error.message : '导入失败（数据格式或约束不符）'}`)
    } finally {
      if (conn) conn.release()
    }
  }

  return {
    data: { success, errors },
    message: `导入完成：成功${success}条${errors.length ? `，失败${errors.length}条` : ''}`,
  }
}

// ── 供应商导入 ──────────────────────────────────────────────────────────────────
// 列：code/name/contact/phone/settlement_type/payment_terms_days/lead_time_days/address
// 与 suppliers.service.create 口径一致：名称查重、结算方式严格校验、账期归零、提前期可空。
//
// 注意两处必须与 suppliers.service 对齐：
//   1. 编码前缀用 'SUP'（与 create 的 generateMasterCode(pool,'SUP',...) 一致），
//      不能用 'S'——前缀不一致会导致 S000001 与 SUP000001 两套编码并存，且 generateMasterCode
//      按前缀 REGEXP 查最大值时互不匹配，编号会重复。
//   2. 导入结算方式仅接受现结/1/月结/2或空，其他非空值逐行拒绝。

async function buildSupplierTemplate() {
  const rows = [
    ['供应商编码', '供应商名称*', '联系人', '电话', '结算方式(现结/1/月结/2；空=月结)', '账期（天）', '采购提前期（天）', '地址'],
    ['S0001', '示例供应商', '李四', '13900000000', '2', '30', '7', '北京市朝阳区'],
  ]
  const widths = [14, 24, 12, 20, 36, 14, 16, 30]
  return {
    filename: '供应商导入模板.xlsx',
    buffer: await buildWorkbookBuffer([{ name: '供应商导入', rows, widths }]),
  }
}

async function importSuppliers({ fileBuffer }) {
  const rows = await readSheetRows(fileBuffer, { entity: 'suppliers', preserveSettlementLexeme: true, preserveRowNumbers: true })
  const dataRows = rows.slice(1).map((row, index) => ({ row, rowNumber: index + 2 })).filter(({ row }) => row.some(value => String(value ?? '').trim() !== ''))
  if (!dataRows.length) throw new AppError('文件无数据行', 400)

  let success = 0
  const errors = []
  for (const { row, rowNumber } of dataRows) {
    const [code, name, contact, phone, settlementType, paymentTermsDays, leadTimeDays, address] = row
    let conn = null
    try {
      const profile = normalizePartyProfile({ name: String(name ?? ''), contact: String(contact ?? ''), phone: String(phone ?? ''), address: String(address ?? '') }, '供应商')
      const normalizedName = profile.name
      const settle = parseImportedSettlementType(settlementType)
      const terms = normalizeTermsDays(settle, paymentTermsDays)
      let leadTime = 0
      if (leadTimeDays !== '' && leadTimeDays !== null && leadTimeDays !== undefined) {
        const parsedLead = Number(leadTimeDays)
        if (!Number.isFinite(parsedLead) || parsedLead < 0 || !Number.isInteger(parsedLead)) {
          throw new AppError('采购提前期必须为非负整数', 400)
        }
        leadTime = parsedLead
      }

      conn = await pool.getConnection()
      await conn.beginTransaction()
      // 名称唯一（与 suppliers.service.ensureSupplierNameUnique 同口径）
      const [dup] = await conn.query(
        'SELECT id FROM supply_suppliers WHERE name=? AND deleted_at IS NULL LIMIT 1',
        [normalizedName],
      )
      if (dup[0]) {
        await conn.rollback()
        errors.push(`第${rowNumber}行：供应商名称"${normalizedName}"已存在`)
        continue
      }

      const explicitCode = String(code ?? '').trim()
      if (explicitCode) {
        const [codeDup] = await conn.query(
          'SELECT id FROM supply_suppliers WHERE code=? AND deleted_at IS NULL LIMIT 1',
          [explicitCode],
        )
        if (codeDup[0]) {
          await conn.rollback()
          errors.push(`第${rowNumber}行：供应商编码"${explicitCode}"已存在`)
          continue
        }
      }

      let inserted = false
      for (let attempt = 0; attempt < 2 && !inserted; attempt += 1) {
        const finalCode = explicitCode || await generateMasterCode(conn, 'SUP', 'supply_suppliers')
        try {
          await conn.query(
            `INSERT INTO supply_suppliers
               (code,name,contact,phone,email,address,settlement_type,payment_terms_days,lead_time_days,is_active)
             VALUES (?,?,?,?,?,?,?,?,?,1)`,
            [
              finalCode,
              normalizedName,
              profile.contact || null,
              profile.phone || null,
              null, // email 不在模板里
              profile.address || null,
              settle,
              terms,
              leadTime,
            ],
          )
          inserted = true
        } catch (e) {
          if (e.code !== 'ER_DUP_ENTRY' || explicitCode || attempt > 0) {
            if (e.code === 'ER_DUP_ENTRY' && explicitCode) {
              throw new AppError(`供应商编码"${explicitCode}"已存在`, 409)
            }
            throw e
          }
        }
      }
      await conn.commit()
      success += 1
    } catch (error) {
      if (conn) {
        try { await conn.rollback() } catch { /* ignore rollback error */ }
      }
      errors.push(`第${rowNumber}行：${error instanceof AppError ? error.message : '导入失败（数据格式或约束不符）'}`)
    } finally {
      if (conn) conn.release()
    }
  }

  return {
    data: { success, errors },
    message: `导入完成：成功${success}条${errors.length ? `，失败${errors.length}条` : ''}`,
  }
}

// ── 价格表明细导入 ────────────────────────────────────────────────────────────
// 列：list_id/product_code/sale_price。product_code 按商品编码解析（需已存在），
// 行级回执与商品导入一致；重复 (list_id, product_code) 行后写覆盖前者。

async function buildPriceListTemplate() {
  const [lists] = await pool.query(
    'SELECT id, name FROM price_lists WHERE deleted_at IS NULL ORDER BY id',
  )
  const rows = [
    ['价格表ID*', '商品编码*', '销售价*'],
    ...lists.map(l => [l.id, `商品编码（价格表：${l.name}）`, '15.00']),
  ]
  return {
    filename: '价格表明细导入模板.xlsx',
    buffer: await buildWorkbookBuffer([{ name: '价格表明细', rows, widths: [12, 24, 12], textColumns: [2] }]),
  }
}

// 整份文件是一项导入操作，可跨多个价格表。首行是表头，重复商品沿用最后一行。
function priceImportRows(rows) {
  const merged = new Map()
  const blank = value => value == null || (typeof value === 'string' && !value.trim())
  const formula = value => value?.formula === true || (typeof value === 'string' && value.trimStart().startsWith('='))
  rows.slice(1).forEach((row, i) => {
    if (row.every(blank)) return
    const [id, code, raw] = row
    const listId = typeof id === 'number' || typeof id === 'string' ? String(id).trim() : ''
    const productCode = typeof code === 'string' ? code.trim() : ''
    const validId = priceListRowId(listId) != null
    const price = priceListSalePrice(raw)
    let error
    if (row.some(formula)) error = 'formula'
    else if ([id, code, raw].some(blank)) error = 'required'
    else if (!validId) error = 'id'
    else if (!productCode) error = 'code'
    else if (price == null) error = 'price'
    // 编码列被 Excel 转成数字时，无法判断原值是 1 还是 0001，不能猜测或与文本行合并。
    // 身份明确时保留错误末行，避免回退写入较早的售价。
    const key = validId && productCode && !formula(code) ? JSON.stringify([listId, productCode]) : i
    merged.set(key, { listId, productCode, price, error, line: i + 2 })
  })
  if (!merged.size) throw new AppError('文件无数据行', 400)
  return [...merged.values()]
}

// 回执只保存失败行位置和原因类别。只有通过上传鉴权且内容一致的原文件才能还原原提示。
function priceImportResult(rows, receipt) {
  const invalid = () => new AppError('导入结果暂不可确认，请核对原操作', 409, 'CHANGE_REQUEST_UNCONFIRMED')
  if (!Number.isInteger(receipt?.success) || receipt.success < 0 || !Array.isArray(receipt.errors)
    || receipt.success + receipt.errors.length !== rows.length) throw invalid()
  let previous = -1
  const errors = receipt.errors.map(entry => {
    if (!Array.isArray(entry) || entry.length !== 2 || !Number.isInteger(entry[0]) || entry[0] <= previous || !rows[entry[0]]) throw invalid()
    previous = entry[0]
    const row = rows[entry[0]]
    const label = `第${row.line}行：`
    switch (entry[1]) {
      case 'required': return label + '价格表ID、商品编码、销售价为必填'
      case 'formula': return label + '不支持公式，请粘贴为值'
      case 'id': return label + '价格表ID须为有效的正整数'
      case 'code': return label + '商品编码请使用文本格式，核对原始编码后重新填写'
      case 'list': return label + `价格表 ${row.listId} 不存在或已删除`
      case 'product': return label + `商品编码"${row.productCode}"不存在`
      case 'price': return label + '销售价无效'
      case 'range': return label + '导入失败（数据格式或约束不符）'
      default: throw invalid()
    }
  })
  const success = receipt.success
  return { data: { success, errors }, message: `导入完成：成功${success}条${errors.length ? `，失败${errors.length}条` : ''}` }
}

async function preparePriceImport(conn, rows) {
  const valid = rows.filter(row => !row.error)
  const ids = [...new Set(valid.map(row => Number(row.listId)))].sort((a, b) => a - b)
  const [lists] = ids.length ? await conn.query(
    'SELECT id FROM price_lists WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR UPDATE', [ids],
  ) : [[]]
  const allowed = new Set(lists.map(row => String(row.id)))
  const codes = [...new Set(valid.filter(row => allowed.has(row.listId)).map(row => row.productCode)
    .filter(code => code && Array.from(code).length <= 50))]
  const [products] = codes.length ? await conn.query(
    'SELECT code, id, name, unit FROM product_items WHERE code IN (?) AND deleted_at IS NULL ORDER BY id FOR SHARE', [codes],
  ) : [[]]
  const byCode = new Map(products.map(p => [String(p.code), p]))
  const values = [], errors = []
  rows.forEach(({ listId, productCode, price, error }, i) => {
    const product = byCode.get(productCode)
    if (error) errors.push([i, error])
    else if (!allowed.has(listId)) errors.push([i, 'list'])
    else if (!product) errors.push([i, 'product'])
    // DECIMAL(12,4) 四舍五入后溢出的行仍单独报错，不使同批有效行写入失败。
    else if (price >= PRICE_LIST_OVERFLOW) errors.push([i, 'range'])
    else values.push([Number(listId), product.id, product.code, product.name, product.unit, price])
  })
  values.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  return { values, receipt: { success: values.length, errors } }
}

async function readPriceItems(conn, keys) {
  // 父行已按序锁定，与覆盖编辑互斥。只读取导入命中的键，未导入的商品不参与增量比较。
  const [items] = await conn.query(
    'SELECT id,list_id,product_id,product_code,product_name,unit,sale_price FROM price_list_items WHERE (list_id,product_id) IN (?)',
    [keys],
  )
  return Map.groupBy(items, row => Number(row.list_id))
}

async function applyPriceImport(conn, values, operator, requestState) {
  if (!values.length) return
  const { appendChangeAudits } = require('../document-activity/document-change-audit')
  const keys = values.map(([listId, productId]) => [listId, productId])
  const before = await readPriceItems(conn, keys)
  for (let start = 0; start < values.length; start += 100) {
    await conn.query(
      'INSERT INTO price_list_items (list_id,product_id,product_code,product_name,unit,sale_price) VALUES ? ON DUPLICATE KEY UPDATE sale_price = VALUES(sale_price)',
      [values.slice(start, start + 100)],
    )
  }
  const after = await readPriceItems(conn, keys)
  const listIds = new Set(keys.map(([id]) => id))
  await appendChangeAudits(conn, [...listIds].map(documentId => ({
    documentType: 'price-list', documentId, title: '导入价格表明细', operator, requestState,
    before: before.get(documentId), after: after.get(documentId), context: { phase: 'price_list_import' },
  })))
}

async function importPriceListItems({ fileBuffer, operator = null, requestKey = null }) {
  const { beginOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
  const { bindChangeRequest } = require('../document-activity/document-change-audit')
  if (requestKey?.length > 80) throw new AppError('请求标识过长，请核对原操作', 400, 'REQUEST_KEY_INVALID')
  if (requestKey && !(Number.isSafeInteger(Number(operator?.userId)) && Number(operator.userId) > 0)) {
    throw new AppError('请重新登录后再导入价格表', 401)
  }
  const rows = priceImportRows(await readSheetRows(fileBuffer, { entity: 'priceListItems', preserveRowNumbers: true }))
  // 沿用变更回执的 16 位指纹，按上传原字节区分文件和行次序。
  const fingerprint = requestKey ? createHash('sha256').update(fileBuffer).digest('hex').slice(0, 16) : null
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const state = await beginOperationRequest(conn, { requestKey, action: 'price-list.import', userId: operator?.userId })
    if (state.enabled) {
      await bindChangeRequest(conn, state, fingerprint)
      if (state.replay) {
        const result = priceImportResult(rows, state.responseData)
        await conn.rollback()
        operator.changeAuditHandled = true
        return result
      }
    }
    const { values, receipt } = await preparePriceImport(conn, rows)
    await applyPriceImport(conn, values, operator, state)
    const result = priceImportResult(rows, receipt)
    await completeOperationRequest(conn, state, { data: receipt, message: result.message })
    await conn.commit()
    if (operator) operator.changeAuditHandled = true
    return result
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

module.exports = {
  buildProductTemplate,
  importProducts,
  buildStockTemplate,
  importStock,
  getStockImportStatus,
  buildCustomerTemplate,
  importCustomers,
  buildSupplierTemplate,
  importSuppliers,
  buildPriceListTemplate,
  importPriceListItems,
}
