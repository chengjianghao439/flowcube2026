const { createHash } = require('node:crypto')
const AppError = require('../../utils/AppError')
const { lockCountLabels, updateCountLabels } = require('../../engine/countLabelEvidence')
const { roundQty } = require('../../utils/unitConversion')

function jsonValue(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return null }
}

function invalidScope() {
  return new AppError('盘点库位清单缺失或已失效，请在 PDA 取消本单后，由电脑重新选择库位下发任务', 409, 'STOCKCHECK_SCOPE_INVALID')
}

// 只有明确的非库位盘点才能按整仓处理。历史库位清单损坏不能退化成整仓。
function locationScope(check) {
  if (check.scope_type !== 'location' && check.scope_location_ids_json == null) return []
  const ids = jsonValue(check.scope_location_ids_json)
  if (check.scope_type !== 'location' || Number(check.check_type) !== 2 ||
      !Array.isArray(ids) || !ids.length || ids.length > 200 ||
      ids.some(n => !Number.isSafeInteger(n) || n <= 0) || new Set(ids).size !== ids.length) {
    throw invalidScope()
  }
  return ids
}

async function lockLocationScope(conn, check) {
  const ids = locationScope(check)
  if (ids.length) {
    const [rows] = await conn.query(
      'SELECT id FROM warehouse_locations WHERE warehouse_id=? AND id IN (?) AND status=1 AND deleted_at IS NULL ORDER BY id FOR SHARE',
      [check.warehouse_id, ids],
    )
    if (rows.length !== ids.length) throw invalidScope()
  }
  return ids
}

function assertLocationInScope(ids, locationId) {
  if (ids.length && !ids.includes(Number(locationId))) {
    throw new AppError('该库位或条码不在本次抽盘范围内，请核对所选库位', 409, 'STOCKCHECK_LOCATION_OUT_OF_SCOPE')
  }
}

function changed(check, reason) {
  const recovery = Number(check.status) === 5 ? '请在 PDA 取消本单后，由电脑重新下发任务'
    : Number(check.status) === 4 ? '请在 PDA 驳回后刷新账面并重盘' : '请在 PDA 刷新该商品账面后重盘'
  return new AppError(`${reason}，${recovery}`, 409, 'STOCKCHECK_SCOPE_CHANGED')
}

function scopeLockedError() {
  return new AppError('盘点范围内有拣货占用的条码，请待解除后刷新并重新核对', 409, 'STOCKCHECK_SCOPE_LOCKED')
}

function bookDigest(warehouseId, productId, selectedIds, boxes) {
  const digest = createHash('sha256').update(JSON.stringify([Number(warehouseId), Number(productId), selectedIds]))
  for (const box of boxes) {
    digest.update(JSON.stringify([Number(box.id), box.barcode, Number(box.location_id), Number(box.remaining_qty)]))
  }
  return digest.digest('hex')
}

// 建单在商品策略锁内只读，不反向锁容器。执行已取齐库存维度锁，再锁全仓事实，流水和缓存仍用全仓数。
async function readCountBooks(conn, check, items, ids, mode = 'check') {
  const books = new Map(items.map(item => [Number(item.product_id), { boxes: [], warehouseQty: 0 }]))
  if (!books.size) return books
  const snapshot = mode === 'create' || mode === 'refresh'
  const execute = mode === 'execute'
  const restrict = !execute && ids.length
  const [rows] = await conn.query(
    `SELECT id, product_id, barcode, location_id, remaining_qty, container_type, locked_by_task_id
       FROM inventory_containers
      WHERE warehouse_id=? AND product_id IN (?) AND status=1 AND remaining_qty > 0 AND deleted_at IS NULL
        ${restrict ? 'AND location_id IN (?)' : ''}
      ORDER BY product_id, id ${mode === 'create' ? '' : execute || mode === 'refresh' ? 'FOR UPDATE' : 'FOR SHARE'}`,
    [check.warehouse_id, [...books.keys()], ...(restrict ? [ids] : [])],
  )
  const selected = new Set(ids)
  for (const box of rows) {
    const book = books.get(Number(box.product_id))
    book.warehouseQty += Number(box.remaining_qty)
    if (selected.size && !selected.has(Number(box.location_id))) continue
    if (!snapshot && box.locked_by_task_id != null) throw scopeLockedError()
    book.boxes.push(box)
  }
  const selectedIds = [...ids].sort((a, b) => a - b)
  const stale = []
  for (const item of items) {
    const book = books.get(Number(item.product_id))
    book.warehouseQty = roundQty(book.warehouseQty)
    book.qty = roundQty(book.boxes.reduce((sum, box) => sum + Number(box.remaining_qty), 0))
    if (!snapshot && book.qty !== Number(item.book_qty)) stale.push(`「${item.product_name}」账面 ${Number(item.book_qty)}→${book.qty}`)
    // 同量换箱或移入移出不能只比合计。按数据库 ID 顺序计算，明细不复制整仓条码。
    book.digest = bookDigest(check.warehouse_id, item.product_id, selectedIds, book.boxes)
    // 全盘或按商品建单也能切到按库位操作。0 只在摘要中表示没有登记库位，不能由空扫别处确认。
    book.locations = [...new Set(book.boxes.map(box => Number(box.location_id ?? 0)))]
  }
  if (stale.length) throw changed(check, '盘点期间账面数已变化：' + stale.join('；'))
  return books
}

function countEvidence(item) {
  const value = jsonValue(item.count_scope_json)
  return value && typeof value.digest === 'string' && Array.isArray(value.locations) ? value : null
}

function bookBaseline(book, refreshedItem) {
  const generation = refreshedItem ? (countEvidence(refreshedItem)?.generation ?? 0) + 1 : undefined
  return JSON.stringify({ digest: book.digest, locations: [], baseline: true, generation })
}

// 同一批箱已全部重扫，且仅将原串位箱移到先前记录的现场库位，允许按商品更正数量并保留原串位事实。
function matchesRecordedMove(check, item, book, scanned, formalByContainer, previous) {
  if (!previous || check.scope_type === 'location' || !scanned || !formalByContainer ||
      !book.boxes.every(box => scanned.has(Number(box.id)))) return false
  const original = book.boxes.map(box => {
    const old = formalByContainer.get(Number(box.id))
    return Number(old?.location_mismatch) && Number(old.scanned_location_id) === Number(box.location_id)
      ? { ...box, location_id: old.expected_location_id } : box
  })
  return bookDigest(check.warehouse_id, item.product_id, [], original) === previous.digest
}

// 整组商品提交代表明确核过该商品；按库位只累计刚确认的库位，空扫同样有效。
function recordCountScope(check, item, book, { itemScans, locationId, formalByContainer, locationScans } = {}) {
  const previous = countEvidence(item)
  const scanned = itemScans && new Set(itemScans.map(r => r.containerId))
  if (item.count_scope_json == null) {
    const confirmed = scanned ?? new Set((locationScans ?? []).map(Number))
    if (book.boxes.some(box => !confirmed.has(Number(box.id)))) {
      throw changed(check, '旧盘点单缺少账面摘要且仍有未扫条码')
    }
  }
  if (item.count_scope_json != null && previous?.digest !== book.digest &&
      !matchesRecordedMove(check, item, book, scanned, formalByContainer, previous)) {
    throw changed(check, '先前盘点的条码或库位已变化')
  }
  // 商品整组提交以正式箱行为准，只补充未扫箱所在的位置。全部在异地扫齐时不虚构一次原位空扫。
  const locations = scanned
    ? [...new Set(book.boxes.filter(box => !scanned.has(Number(box.id))).map(box => Number(box.location_id ?? 0)))]
    : book.locations.filter(id => id === locationId || previous?.locations.includes(id))
  return { digest: book.digest, locations, generation: previous?.generation }
}

// 串位实物可在别处扫齐。只有未扫到的箱子才须逐一证明其账面位置已核对。
function fullyCounted(book, evidence, scannedIds) {
  const locations = new Set(evidence.locations)
  const scanned = new Set(scannedIds.map(Number))
  return book.boxes.every(box => locations.has(Number(box.location_id ?? 0)) || scanned.has(Number(box.id)))
}

function assertCountEvidence(check, item, book, scans, surplus) {
  const evidence = countEvidence(item)
  const hasEvidence = item.count_scope_json != null && !evidence?.baseline
  if ((item.count_scope_json != null && evidence?.digest !== book.digest) ||
      (hasEvidence && !fullyCounted(book, evidence, scans.map(r => r.container_id)))) {
    throw changed(check, '实盘后条码、数量或库位已变化，或仍有库位未核对')
  }
  // 旧商品盘点保留手工实盘和逐箱齐全的结果。缺箱可能曾被锁，旧库位单无法证明空位经过核对。
  if (!hasEvidence && (check.scope_type === 'location' ||
      ((scans.length || surplus.length || Number(item.actual_qty) === 0) && scans.length !== book.boxes.length))) {
    throw changed(check, '旧盘点记录缺少条码或库位核对依据')
  }
}

function surplusChanged() {
  // 归属失效时连取消也可能被拒绝，刷新账面不能修复新标本身。
  return new AppError('盘盈条码的数量、库位或归属已变化，请暂停操作，联系仓库主管核对原箱和库位', 409, 'STOCKCHECK_SCOPE_CHANGED')
}

function surplusOwner(check) {
  return {
    document: check,
    refType: 'stockcheck_surplus',
    changed: surplusChanged,
  }
}

// 已持有单头锁。只查本次复扫的明细，或核对整单。缺失的商品行不能被内连接静默丢掉。
async function readSurplusLabels(conn, check, { surplusId, write = false } = {}) {
  const [entries] = await conn.query(
    `SELECT s.*, i.product_id AS owner_product_id
       FROM inventory_check_surplus_entries s
       LEFT JOIN inventory_check_items i ON i.id=s.check_item_id AND i.check_id=s.check_id
      WHERE s.check_id=?${surplusId == null ? '' : ' AND s.id=?'}
      ORDER BY s.id ASC ${write ? 'FOR UPDATE OF s FOR SHARE OF i' : 'FOR SHARE OF s, i'}`,
    surplusId == null ? [check.id] : [check.id, surplusId],
  )
  if (entries.some(e => !e.owner_product_id || Number(e.product_id) !== Number(e.owner_product_id))) {
    throw surplusChanged()
  }
  return entries
}

async function lockSurplusLabels(conn, check, entries, execute = false) {
  await lockCountLabels(conn, surplusOwner(check), entries, { execute })
}

async function voidSurplusLabels(conn, check) {
  const entries = await readSurplusLabels(conn, check, { write: true })
  return updateCountLabels(conn, surplusOwner(check), [], entries)
}

// 送审、批准和落账共用同一轮核对。单头锁串行化正式表修改，容器当前读防止沿用事务旧快照。
async function verifyCount(conn, check, itemRows, execute = false) {
  const items = itemRows || (await conn.query(
    'SELECT * FROM inventory_check_items WHERE check_id=? ORDER BY id ASC', [check.id],
  ))[0]
  const unfilled = items.filter(i => i.actual_qty == null)
  if (!items.length || unfilled.length) {
    throw new AppError('还有商品或库位未完成扫码盘点，空位请显式确认零实盘', 400, 'STOCKCHECK_ITEMS_UNFILLED')
  }
  const scope = await lockLocationScope(conn, check)
  const books = await readCountBooks(conn, check, items, scope, execute ? 'execute' : 'check')
  const byItem = new Map(items.map(i => [Number(i.id), books.get(Number(i.product_id))]))
  for (const book of books.values()) {
    book.scans = []
    book.surplus = []
  }
  const [scans] = await conn.query(
    `SELECT check_item_id, container_id, barcode, counted_qty, scanned_location_id, expected_location_id
       FROM inventory_check_item_containers WHERE check_item_id IN (?) ORDER BY id ASC`,
    [[...byItem.keys()]],
  )
  for (const scan of scans) {
    if (scan.scanned_location_id != null) assertLocationInScope(scope, scan.scanned_location_id)
    if (scan.expected_location_id != null) assertLocationInScope(scope, scan.expected_location_id)
    byItem.get(Number(scan.check_item_id)).scans.push(scan)
  }
  const surplus = await readSurplusLabels(conn, check, { write: execute })
  for (const entry of surplus) {
    if (!entry.label_confirmed_at) {
      throw new AppError('还有盘盈新建条码未复扫确认标签，请先复扫', 409, 'STOCKCHECK_SURPLUS_UNCONFIRMED')
    }
    assertLocationInScope(scope, entry.location_id)
    const book = byItem.get(Number(entry.check_item_id))
    if (!book || book !== books.get(Number(entry.product_id))) {
      throw surplusChanged()
    }
    book.surplus.push(entry)
  }
  await lockSurplusLabels(conn, check, surplus, execute)
  for (const item of items) {
    const book = byItem.get(Number(item.id))
    assertCountEvidence(check, item, book, book.scans, book.surplus)
    const eligible = new Map(book.boxes.map(box => [Number(box.id), box]))
    for (const scan of book.scans) {
      const box = eligible.get(Number(scan.container_id))
      if (!box || box.barcode.toUpperCase() !== scan.barcode.toUpperCase() ||
          Number(scan.counted_qty) > Number(box.remaining_qty) || Number(scan.counted_qty) < 0) {
        throw changed(check, '已扫库存条码归属或数量已变化')
      }
    }
    book.surplusTotal = roundQty(book.surplus.reduce((sum, s) => sum + Number(s.qty), 0))
    book.scanDriven = (item.count_scope_json != null && !countEvidence(item)?.baseline) || book.scans.length > 0 || book.surplus.length > 0
    const actual = roundQty(book.scans.reduce((sum, r) => sum + Number(r.counted_qty), 0) + book.surplusTotal)
    if ((book.scanDriven && actual !== Number(item.actual_qty)) || item.diff_qty == null ||
        roundQty(Number(item.actual_qty) - Number(item.book_qty)) !== Number(item.diff_qty)) {
      throw changed(check, '实盘数或差异与扫码及盘盈建标合计不一致')
    }
  }
  return byItem
}

module.exports = {
  locationScope, lockLocationScope, assertLocationInScope, scopeLockedError,
  readSurplusLabels, lockSurplusLabels, voidSurplusLabels,
  readCountBooks, bookBaseline, recordCountScope, countEvidence, fullyCounted, verifyCount,
}
