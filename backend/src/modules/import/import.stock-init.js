const { createHash } = require('node:crypto')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertQtyPrecision, assertQtyScale, hasTooManyDecimals } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { MOVE_TYPE, writeInventoryLog } = require('../../engine/inventoryEngine')
const {
  CONTAINER_STATUS,
  SOURCE_TYPE,
  assertStockcheckLossSupported,
  createContainer,
  promotePendingContainerToActive,
  lockStockDimension,
  syncStockFromContainers,
} = require('../../engine/containerEngine')

const BATCH_STATUS_NAME = {
  1: '待核实',
  2: '核实中',
  3: '已完成',
  4: '已取消',
  5: '待ERP确认',
  6: 'ERP已确认待落账',
}

function parseSnapshot(raw) {
  if (raw == null) return null
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * 在 ERP 上传库存导入文件时，将每一合法行落入「待核清单」（stock_init_batches + stock_init_items），
 * 不直接改写 inventory_containers 与 inventory_stock。
 */
async function stageStockImportRow(conn, {
  importBatchId,
  rowIndex,
  product,
  warehouse,
  targetQty,
  currentBookQty,
  userId,
  operatorName,
}) {
  const batchNo = `INIT-${importBatchId}-${Number(warehouse.id)}`
  const itemMode = Number(currentBookQty) > 0 ? 'reconcile' : 'opening'
  const [[existingBatch]] = await conn.query(
    'SELECT id, mode, status FROM stock_init_batches WHERE batch_no = ? AND deleted_at IS NULL FOR UPDATE',
    [batchNo],
  )
  let initBatchId
  if (existingBatch) {
    // 与 PDA 核实、ERP 审批共用批次行锁。离开待核实状态后不可再追加或覆盖核实依据。
    if (Number(existingBatch.status) !== 1) {
      throw new AppError('原期初批次已开始核实或已关闭，请仅将失败行另存为新文件重新导入', 409, 'STOCK_INIT_BATCH_NOT_OPEN')
    }
    initBatchId = Number(existingBatch.id)
    if (itemMode === 'reconcile' && existingBatch.mode !== 'reconcile') {
      await conn.query('UPDATE stock_init_batches SET mode = ? WHERE id = ?', ['reconcile', initBatchId])
    }
  } else {
    const [ins] = await conn.query(
      `INSERT INTO stock_init_batches
         (batch_no, warehouse_id, warehouse_name, mode, status, created_by, created_by_name)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
      [batchNo, Number(warehouse.id), warehouse.name || '', itemMode, userId ?? null, operatorName || null],
    )
    initBatchId = Number(ins.insertId)
  }

  await conn.query(
    `INSERT INTO stock_init_items
       (batch_id, row_index, product_id, product_code, product_name, unit, book_qty_snapshot, target_qty, item_mode, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
     ON DUPLICATE KEY UPDATE
       row_index = VALUES(row_index),
       book_qty_snapshot = VALUES(book_qty_snapshot),
       target_qty = VALUES(target_qty),
       item_mode = VALUES(item_mode)`,
    [
      initBatchId,
      rowIndex,
      Number(product.id),
      product.code || '',
      product.name || '',
      product.unit || '',
      roundQty(Number(currentBookQty || 0)),
      roundQty(Number(targetQty)),
      itemMode,
    ],
  )
  return { initBatchId, batchNo }
}

function formatInitScan(s) {
  return {
    id: Number(s.id),
    entryType: s.entry_type,
    containerId: Number(s.container_id),
    barcode: s.barcode,
    locationId: s.location_id != null ? Number(s.location_id) : null,
    locationCode: s.location_code || null,
    qty: roundQty(Number(s.qty)),
    missingReason: s.missing_reason || null,
    printJobId: s.print_job_id != null ? Number(s.print_job_id) : null,
    labelConfirmedAt: s.label_confirmed_at || null,
    scannedByName: s.scanned_by_name || null,
    scannedAt: s.scanned_at,
  }
}

// 同批次另一商品的首次核实也会将批次从 1 改为 2，不能因此使本行过期。
// 用提审时间区分审批轮次，逐箱记录按主键排序，复扫只关心是否已确认。
function initItemVersion(batch, item, scans, bookContainers) {
  const state = [
    item.batch_id, item.id, item.product_id, item.target_qty, item.status, batch.approval_requested_at, [1, 2].includes(Number(batch.status)),
    item.verified_qty, item.zero_confirmed, item.verified_at, parseSnapshot(item.verified_snapshot_json),
    scans.map(s => [s.id, s.entryType, s.containerId, s.barcode, s.locationId, s.locationCode,
      s.qty, s.missingReason, s.printJobId, Boolean(s.labelConfirmedAt)]),
    bookContainers,
  ]
  return createHash('sha256').update(JSON.stringify(state)).digest('hex')
}

// 调用方已持有批次行锁。保存和复扫都使用与列表、详情相同的正式明细与本仓在库依据。
async function lockInitItem(conn, batch, itemId, quantities = []) {
  const batchId = batch.id
  const [[item]] = await conn.query(
    'SELECT * FROM stock_init_items WHERE id = ? AND batch_id = ? FOR UPDATE',
    [itemId, batchId],
  )
  if (!item) throw new AppError('期初核实明细不存在', 404)
  // 写数量时先批量校验原始输入并锁定商品精度策略，再锁在库箱。复扫不改数量。
  if (quantities.length) {
    await assertQtyPrecision(conn, quantities.map(q => ({ productId: item.product_id, ...q })))
  }
  // 读取核实当下该仓未锁定在库条码作为落账依据，后续新上架条码不会被误清零
  const [bookActiveRows] = await conn.query(
    `SELECT c.id, c.barcode, c.remaining_qty, c.location_id, loc.code AS location_code
       FROM inventory_containers c
       LEFT JOIN warehouse_locations loc ON loc.id = c.location_id
      WHERE c.product_id = ? AND c.warehouse_id = ? AND c.status = ? AND c.deleted_at IS NULL
        AND c.locked_by_task_id IS NULL AND c.transfer_order_id IS NULL
      ORDER BY c.id ASC FOR SHARE`,
    [item.product_id, batch.warehouse_id, CONTAINER_STATUS.ACTIVE],
  )
  const bookById = new Map(bookActiveRows.map(c => [Number(c.id), c]))
  const verifiedSnapshot = bookActiveRows.map(c => ({
    containerId: Number(c.id),
    barcode: c.barcode,
    locationCode: c.location_code || null,
    remainingQty: roundQty(Number(c.remaining_qty)),
  }))
  const [scanRows] = await conn.query(
    'SELECT * FROM stock_init_scans WHERE item_id = ? AND batch_id = ? ORDER BY id ASC FOR UPDATE',
    [itemId, batchId],
  )
  const scans = scanRows.map(formatInitScan)
  const formalVersion = initItemVersion(batch, item, scans, verifiedSnapshot)
  return { item, bookById, verifiedSnapshot, scanRows, scans, formalVersion }
}

// 调用方已锁住未完成批次，删除仓库时会检查这一引用。这里只排除已删仓，停用仓允许收尾。
// 续传先锁仓、后锁批次。推进时不反向锁仓，避免与续传和排队删仓形成循环等待。
async function assertInitWarehousePresent(conn, warehouseId) {
  const [[warehouse]] = await conn.query('SELECT id FROM inventory_warehouses WHERE id=? AND deleted_at IS NULL', [warehouseId])
  if (!warehouse) throw new AppError('仓库已删除，期初批次仅可查看或由 ERP 取消', 409, 'STOCK_INIT_WAREHOUSE_DELETED')
}

async function hydrateBatches(rows) {
  const ids = rows.map(r => Number(r.id))
  const batchById = new Map(rows.map(r => [Number(r.id), r]))
  const itemsByBatch = new Map()
  const scansByItem = new Map()
  const bookContainersByKey = new Map()
  const existingWarehouses = new Set()

  if (ids.length) {
    const [warehouses] = await pool.query(
      'SELECT id FROM inventory_warehouses WHERE id IN (?) AND deleted_at IS NULL',
      [[...new Set(rows.map(r => Number(r.warehouse_id)))]],
    )
    for (const w of warehouses) existingWarehouses.add(Number(w.id))
    const [itemRows] = await pool.query(
      `SELECT i.*, p.allow_decimal_qty FROM stock_init_items i
         LEFT JOIN product_items p ON p.id = i.product_id
        WHERE i.batch_id IN (?) ORDER BY i.id ASC`,
      [ids],
    )
    const [scanRows] = await pool.query(
      'SELECT * FROM stock_init_scans WHERE batch_id IN (?) ORDER BY id ASC',
      [ids],
    )
    for (const s of scanRows) {
      const iid = Number(s.item_id)
      const arr = scansByItem.get(iid) || []
      arr.push(formatInitScan(s))
      scansByItem.set(iid, arr)
    }

    // 展开到箱：为未完结批次的每条商品拉取当前本仓未锁定在库箱清单，供 PDA 逐箱核实、杜绝漏扫
    const activeBatchIds = new Set(rows.filter(r => [1, 2, 5, 6].includes(Number(r.status))).map(r => Number(r.id)))
    const activeItems = itemRows.filter(it => activeBatchIds.has(Number(it.batch_id)))
    if (activeItems.length) {
      const productIds = [...new Set(activeItems.map(it => Number(it.product_id)))]
      const warehouseIds = [...new Set(activeItems.map(it => Number(batchById.get(Number(it.batch_id)).warehouse_id)).filter(Boolean))]
      if (productIds.length && warehouseIds.length) {
        const [cRows] = await pool.query(
          `SELECT c.id, c.barcode, c.product_id, c.warehouse_id, c.remaining_qty, loc.code AS location_code
             FROM inventory_containers c
             LEFT JOIN warehouse_locations loc ON loc.id = c.location_id
            WHERE c.product_id IN (?) AND c.warehouse_id IN (?)
              AND c.status = ? AND c.deleted_at IS NULL
              AND c.locked_by_task_id IS NULL AND c.transfer_order_id IS NULL
            ORDER BY c.id ASC`,
          [productIds, warehouseIds, CONTAINER_STATUS.ACTIVE],
        )
        for (const c of cRows) {
          const key = `${Number(c.warehouse_id)}:${Number(c.product_id)}`
          const arr = bookContainersByKey.get(key) || []
          arr.push({
            containerId: Number(c.id),
            barcode: c.barcode,
            locationCode: c.location_code || null,
            remainingQty: roundQty(Number(c.remaining_qty)),
          })
          bookContainersByKey.set(key, arr)
        }
      }
    }

    for (const it of itemRows) {
      const bid = Number(it.batch_id)
      const batch = batchById.get(bid)
      const whId = Number(batch.warehouse_id)
      const arr = itemsByBatch.get(bid) || []
      const snapshot = parseSnapshot(it.verified_snapshot_json) || []
      const liveContainers = bookContainersByKey.get(`${whId}:${Number(it.product_id)}`) || []
      const liveById = new Map(liveContainers.map(c => [Number(c.containerId), c]))
      const itemScans = scansByItem.get(Number(it.id)) || []
      const snapshotById = new Map(snapshot.map(s => [Number(s.containerId), s]))

      // 已有箱数量变化明细：按核实时记录的原账面箱逐一对照实核数量（即使多箱正负相抵也完整暴露）
      const changedBoxes = []
      for (const s of itemScans) {
        if (s.entryType !== 'existing') continue
        const snap = snapshotById.get(Number(s.containerId))
        const live = liveById.get(Number(s.containerId))
        const beforeQty = snap != null ? roundQty(Number(snap.remainingQty)) : (live != null ? roundQty(Number(live.remainingQty)) : null)
        if (beforeQty != null && Math.abs(roundQty(Number(s.qty)) - beforeQty) > 1e-6) {
          changedBoxes.push({
            containerId: Number(s.containerId),
            barcode: s.barcode,
            locationCode: s.locationCode || snap?.locationCode || live?.locationCode || null,
            beforeQty,
            verifiedQty: roundQty(Number(s.qty)),
            delta: roundQty(Number(s.qty) - beforeQty),
          })
        }
      }

      // 核实/批准后发生变动的箱子（如期间发生正常拆箱/扣减/移出导致无法落账）：供 ERP 撤回批准与 PDA 标出复核
      const driftedBoxes = []
      for (const snap of snapshot) {
        const cid = Number(snap.containerId)
        const live = liveById.get(cid)
        const expectedQty = roundQty(Number(snap.remainingQty))
        if (!live || Math.abs(roundQty(Number(live.remainingQty)) - expectedQty) > 1e-6) {
          driftedBoxes.push({
            containerId: cid,
            barcode: snap.barcode,
            expectedQty,
            currentQty: live ? roundQty(Number(live.remainingQty)) : null,
            reason: !live ? '已拆箱、耗尽、锁定或离开本仓' : `当前在库量已变为 ${roundQty(Number(live.remainingQty))}`,
          })
        }
      }

      arr.push({
        id: Number(it.id),
        batchId: bid,
        rowIndex: Number(it.row_index),
        productId: Number(it.product_id),
        productCode: it.product_code || '',
        productName: it.product_name || '',
        allowDecimalQty: it.allow_decimal_qty == null ? null : Number(it.allow_decimal_qty) === 1,
        unit: it.unit || '',
        bookQtySnapshot: roundQty(Number(it.book_qty_snapshot || 0)),
        targetQty: roundQty(Number(it.target_qty)),
        verifiedQty: it.verified_qty != null ? roundQty(Number(it.verified_qty)) : null,
        zeroConfirmed: Number(it.zero_confirmed || 0) === 1,
        itemMode: it.item_mode || 'opening',
        status: Number(it.status),
        verifiedAt: it.verified_at || null,
        formalVersion: initItemVersion(batch, it, itemScans, liveContainers),
        bookContainers: liveContainers,
        verifiedSnapshot: snapshot,
        changedBoxes,
        driftedBoxes,
        scans: itemScans,
      })
      itemsByBatch.set(bid, arr)
    }
  }
  return rows.map(r => {
    const items = itemsByBatch.get(Number(r.id)) || []
    return {
      id: Number(r.id),
      batchNo: r.batch_no,
      warehouseId: Number(r.warehouse_id),
      warehouseName: r.warehouse_name || '',
      warehouseDeleted: !existingWarehouses.has(Number(r.warehouse_id)),
      mode: r.mode || 'opening',
      status: Number(r.status),
      statusName: BATCH_STATUS_NAME[Number(r.status)] || String(r.status),
      remark: r.remark || null,
      createdByName: r.created_by_name || null,
      approvalRequestedAt: r.approval_requested_at || null,
      approvedByName: r.approved_by_name || null,
      approvedAt: r.approved_at || null,
      rejectReason: r.reject_reason || null,
      executedByName: r.executed_by_name || null,
      executedAt: r.executed_at || null,
      createdAt: r.created_at,
      itemCount: items.length,
      verifiedItemCount: items.filter(i => i.status === 2).length,
      items,
    }
  })
}

async function listPendingInitBatches(scopeWarehouseIds = null) {
  const scope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const [rows] = await pool.query(
    `SELECT * FROM stock_init_batches
      WHERE status IN (1, 2, 5, 6) AND deleted_at IS NULL${scope.sql}
      ORDER BY CASE WHEN status = 6 THEN 0 WHEN status IN (1, 2) THEN 1 ELSE 2 END ASC, created_at ASC, id ASC`,
    scope.params,
  )
  return hydrateBatches(rows)
}

async function listErpInitBatches(scopeWarehouseIds = null, { status = null } = {}) {
  const scope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const params = [...scope.params]
  let statusSql = 'status IN (1, 2, 5, 6)'
  if (status != null && Number.isFinite(Number(status))) {
    statusSql = 'status = ?'
    params.unshift(Number(status))
  }
  const [rows] = await pool.query(
    `SELECT * FROM stock_init_batches
      WHERE ${statusSql} AND deleted_at IS NULL${scope.sql}
      ORDER BY CASE WHEN status = 5 THEN 0 WHEN status = 6 THEN 1 ELSE 2 END ASC, created_at DESC, id DESC`,
    params,
  )
  return hydrateBatches(rows)
}

async function getInitBatchById(id, scopeWarehouseIds = null) {
  const [[row]] = await pool.query('SELECT * FROM stock_init_batches WHERE id = ? AND deleted_at IS NULL', [id])
  if (!row) throw new AppError('期初核实批次不存在', 404)
  assertInScope(scopeWarehouseIds, row.warehouse_id, '期初核实批次')
  const [hydrated] = await hydrateBatches([row])
  return hydrated
}

async function cancelInitBatch(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'stock_init_batches', id, columns: 'id, warehouse_id, status', entityName: '期初核实批次' })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '期初核实批次')
    if (![1, 2, 5, 6].includes(Number(row.status))) throw new AppError('已完成或已取消的期初批次不可取消', 409)
    const [newScans] = await conn.query(
      `SELECT container_id FROM stock_init_scans WHERE batch_id = ? AND entry_type = 'new_container'`,
      [id],
    )
    if (newScans.length) {
      await conn.query(
        'UPDATE inventory_containers SET status = ? WHERE id IN (?) AND status = ?',
        [CONTAINER_STATUS.VOID, newScans.map(s => Number(s.container_id)), CONTAINER_STATUS.PENDING_PUTAWAY],
      )
    }
    await compareAndSetStatus(conn, {
      table: 'stock_init_batches', id, fromStatus: [1, 2, 5, 6], toStatus: 4, entityName: '期初核实批次',
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

function assertVerifyBatch(recordedId, batchId) {
  if (Number(recordedId) !== Number(batchId)) {
    throw new AppError('期初核实明细不属于此批次', 409, 'STOCK_INIT_BATCH_MISMATCH')
  }
}

function zeroReasonText(reason) {
  return (String(reason || '').trim() || '现场确认零实盘（整商品无实物）').slice(0, 300)
}

async function beginVerifyRequest(conn, {
  requestKey, userId, batchId, itemId, existingScans, missingScans, newContainers, keepScanIds, confirmZero, zeroReason,
}) {
  if (typeof requestKey !== 'string' || !requestKey.trim()) return null
  // 正式版本只约束首次保存。逐箱顺序和复核声明有意义。仅消除合法数量的浮点尾差。
  const quantity = value => hasTooManyDecimals(value) ? Number(value) : roundQty(value)
  const body = {
    batchId: Number(batchId),
    itemId: Number(itemId),
    existingScans: existingScans.map(s => [Number(s.containerId), quantity(s.qty), Boolean(s.reverified)]),
    missingScans: missingScans.map(s => [Number(s.containerId), String(s.reason || '').trim().slice(0, 300), Boolean(s.reverified)]),
    newContainers: newContainers.map(n => [Number(n.locationId), quantity(n.qty)]),
    // 缺省按原库位和数量自动匹配。显式传入时按集合保留，空数组表示不保留。
    keepScanIds: Array.isArray(keepScanIds) ? [...new Set(keepScanIds.map(Number))].sort((a, b) => a - b) : null,
    confirmZero: Boolean(confirmZero),
    zeroReason: confirmZero ? zeroReasonText(zeroReason) : null,
  }
  try {
    return await beginResourceOperationRequest(conn, {
      requestKey, action: 'stock_init.verify', userId, resourceType: 'stock_init_item', resourceId: itemId,
      // 旧回执只有总量与建标结果，后续重核会替换原扫描行。无摘要仅允许查询原结果。
      intent: { body },
    })
  } catch (error) {
    // 原键跨批且同时改了内容时，仍优先提示批次不符。只读不可变的归属，不能用当前实盘反推原请求。
    if (error.code === 'REQUEST_BODY_CONFLICT') {
      const [[item]] = await conn.query('SELECT batch_id FROM stock_init_items WHERE id = ?', [itemId])
      if (item) assertVerifyBatch(item.batch_id, batchId)
    }
    throw error
  }
}

/**
 * PDA 按商品逐箱核实期初/导入盘差：
 * - existingScans: 扫描已有在库箱码（[{ containerId, qty }]）
 * - missingScans: 显式登记盘亏/缺失箱（[{ containerId, reason }]，实盘按 0 登记并留原因）
 * - newContainers: 期初建标（[{ locationId, qty }]），生成 PENDING_PUTAWAY 新容器与待手动打印标签
 * - keepScanIds: 编辑已有核实时明确保留的已建标记录 ID，避免重保存作废已打印物理标签
 * - confirmZero + zeroReason: 显式确认本商品实物为零
 * - 铁律：凡本仓已有未锁定在库箱，必须逐箱核实（扫实盘或显式登记缺失原因），绝不允许漏扫静默清零。
 */
async function verifyInitItem(
  batchId,
  itemId,
  {
    expectedFormalVersion,
    existingScans = [],
    missingScans = [],
    newContainers = [],
    keepScanIds = undefined,
    confirmZero = false,
    zeroReason = null,
  },
  operator,
  { requestKey = null, scopeWarehouseIds = null, pdaWarehouseId = null, deviceId = null } = {},
) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const batch = await lockStatusRow(conn, {
      table: 'stock_init_batches', id: batchId,
      columns: 'id, batch_no, warehouse_id, status, approval_requested_at',
      entityName: '期初核实批次',
    })
    assertInScope(scopeWarehouseIds, batch.warehouse_id, '期初核实批次')
    if (pdaWarehouseId == null) {
      throw new AppError('当前 PDA 设备未绑定具体仓库，禁止执行期初核实', 403, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
    }
    if (Number(pdaWarehouseId) !== Number(batch.warehouse_id)) {
      throw new AppError('当前 PDA 设备绑定仓库与期初批次仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    const requestState = await beginVerifyRequest(conn, {
      requestKey, userId: operator?.userId ?? null, batchId, itemId,
      existingScans, missingScans, newContainers, keepScanIds, confirmZero, zeroReason,
    })
    if (requestState?.replay) {
      assertVerifyBatch(requestState.responseData?.batchId, batchId)
      await conn.commit()
      return requestState.responseData
    }
    if (![1, 2].includes(Number(batch.status))) {
      throw new AppError('该期初批次当前不在可核实状态（待ERP确认/已确认/已完成批次需先驳回才可重核）', 409)
    }
    await assertInitWarehousePresent(conn, batch.warehouse_id)

    if (typeof expectedFormalVersion !== 'string' || !expectedFormalVersion.trim()) {
      throw new AppError('缺少期初核实版本，请更新 PDA 并刷新明细后重新核实', 409, 'FORMAL_VERSION_REQUIRED')
    }
    const { item, bookById, verifiedSnapshot, scanRows, formalVersion } = await lockInitItem(conn, batch, itemId, [
      ...existingScans.map(s => ({ qty: s.qty, label: '实盘数量' })),
      ...newContainers.map(n => ({ qty: n.qty, label: '期初建标数量' })),
    ])
    if (expectedFormalVersion.trim() !== formalVersion) {
      throw new AppError('期初明细或在库条码已更新，请刷新后重新核实', 409, 'FORMAL_SCANS_CHANGED')
    }

    // 批量校验通过后再按数量精度归一化。
    const seenExistingIds = new Set()
    const normalizedExisting = []
    for (const s of existingScans) {
      const cid = Number(s.containerId)
      if (seenExistingIds.has(cid)) {
        throw new AppError('同一库存条码不可重复提交', 400, 'STOCK_INIT_DUPLICATE_CONTAINER')
      }
      seenExistingIds.add(cid)
      assertQtyScale(s.qty, '实盘数量')
      const rawNum = Number(s.qty)
      if (!Number.isFinite(rawNum) || rawNum < 0) throw new AppError('实盘数量不能为负', 400)
      const q = roundQty(rawNum)
      normalizedExisting.push({ containerId: cid, qty: q, reverified: Boolean(s.reverified) })
    }

    const seenMissingIds = new Set()
    const normalizedMissing = []
    for (const m of missingScans) {
      const cid = Number(m.containerId)
      if (seenExistingIds.has(cid) || seenMissingIds.has(cid)) {
        throw new AppError('同一库存条码不能同时登记实盘与缺失', 400, 'STOCK_INIT_DUPLICATE_CONTAINER')
      }
      const reason = String(m.reason || '').trim()
      if (!reason) {
        throw new AppError('显式登记缺失/盘亏条码时必须填写原因', 400, 'STOCK_INIT_MISSING_REASON_REQUIRED')
      }
      seenMissingIds.add(cid)
      normalizedMissing.push({ containerId: cid, reason: reason.slice(0, 300), reverified: Boolean(m.reverified) })
    }

    const normalizedNew = []
    for (const n of newContainers) {
      assertQtyScale(n.qty, '期初建标数量')
      const rawNum = Number(n.qty)
      if (!Number.isFinite(rawNum) || !(rawNum > 0)) throw new AppError('新建标数量必须大于 0', 400)
      const q = roundQty(rawNum)
      normalizedNew.push({ locationId: Number(n.locationId), qty: q })
    }

    const oldNewScans = scanRows.filter(s => s.entry_type === 'new_container')
    const keptNewScans = []
    const toVoidNewScans = []
    let newContainersToCreate = normalizedNew
    if (Array.isArray(keepScanIds)) {
      const keepSet = new Set(keepScanIds.map(Number))
      for (const old of oldNewScans) {
        if (keepSet.has(Number(old.id))) keptNewScans.push(old)
        else toVoidNewScans.push(old)
      }
    } else {
      const remainingOld = [...oldNewScans]
      const nextToCreate = []
      for (const n of normalizedNew) {
        const matchIdx = remainingOld.findIndex(
          old => Number(old.location_id) === Number(n.locationId) && Math.abs(roundQty(Number(old.qty)) - n.qty) <= 1e-6,
        )
        if (matchIdx >= 0) {
          keptNewScans.push(remainingOld.splice(matchIdx, 1)[0])
        } else {
          nextToCreate.push(n)
        }
      }
      toVoidNewScans.push(...remainingOld)
      newContainersToCreate = nextToCreate
    }

    const effectiveCount = normalizedExisting.length + normalizedMissing.length + keptNewScans.length + newContainersToCreate.length
    if (confirmZero && effectiveCount > 0) {
      throw new AppError('已确认零实盘时不可同时提交实盘箱码、缺失登记或期初建标', 400, 'STOCK_INIT_ZERO_CONFLICT')
    }
    if (effectiveCount === 0 && !confirmZero) {
      if (item.item_mode === 'reconcile' || verifiedSnapshot.length > 0) {
        throw new AppError('当前商品存在在库库存，请逐箱扫描核实或显式确认零实盘后再保存', 400, 'STOCK_INIT_EMPTY_VERIFY_FORBIDDEN')
      }
      throw new AppError('请添加期初建标箱，或显式确认零实盘后再保存', 400, 'STOCK_INIT_EMPTY_VERIFY_FORBIDDEN')
    }

    // 逐箱防漏扫校验：本仓每只未锁定在库箱都必须被明确处置（扫码或显式登记缺失），绝不允许漏扫静默清零
    const finalMissingList = [...normalizedMissing]
    if (confirmZero && verifiedSnapshot.length > 0) {
      const zReason = zeroReasonText(zeroReason)
      for (const snap of verifiedSnapshot) {
        finalMissingList.push({ containerId: snap.containerId, reason: zReason })
      }
    } else if (verifiedSnapshot.length > 0) {
      const accountedSet = new Set([
        ...normalizedExisting.map(s => s.containerId),
        ...finalMissingList.map(m => m.containerId),
      ])
      const unscanned = verifiedSnapshot.filter(snap => !accountedSet.has(snap.containerId))
      if (unscanned.length > 0) {
        throw new AppError(
          `尚有 ${unscanned.length} 个在库条码（如 ${unscanned[0].barcode}）未核实，请逐箱扫码或显式登记缺失原因，禁止漏扫直接清零`,
          400,
          'STOCK_INIT_UNSCANNED_BOXES_REMAINING',
          { missingBarcodes: unscanned.map(u => u.barcode) },
        )
      }
      // 若原箱自上次核实后发生余量漂移，必须经过本轮重新扫码或重新登记缺失（reverified=true），禁止直接沿用旧实盘数再次提交
      const prevSnapshot = parseSnapshot(item.verified_snapshot_json) || []
      if (prevSnapshot.length > 0) {
        const driftedIds = new Map()
        for (const snap of prevSnapshot) {
          const cid = Number(snap.containerId)
          const live = bookById.get(cid)
          if (live && Math.abs(roundQty(Number(live.remaining_qty)) - roundQty(Number(snap.remainingQty))) > 1e-6) {
            driftedIds.set(cid, live.barcode || snap.barcode)
          }
        }
        if (driftedIds.size > 0) {
          const reverifiedSet = new Set([
            ...normalizedExisting.filter(s => s.reverified).map(s => s.containerId),
            ...finalMissingList.filter(m => m.reverified).map(m => m.containerId),
          ])
          const missingReverify = [...driftedIds.entries()]
            .filter(([cid]) => !reverifiedSet.has(cid))
            .map(([, bc]) => bc)
          if (missingReverify.length > 0) {
            throw new AppError(
              `原箱 ${missingReverify.join('、')} 在上次核实后发生数量变动，请重新扫码核实或重新登记缺失后再保存`,
              400,
              'STOCK_INIT_DRIFTED_BOX_REVERIFY_REQUIRED',
              { driftedBarcodes: missingReverify },
            )
          }
        }
      }
    }

    // 仅作废本次明确移除的旧新建标；保留的建标及其打印/复扫状态原样留存
    if (toVoidNewScans.length) {
      await conn.query(
        'UPDATE inventory_containers SET status = ? WHERE id IN (?) AND status = ?',
        [CONTAINER_STATUS.VOID, toVoidNewScans.map(s => Number(s.container_id)), CONTAINER_STATUS.PENDING_PUTAWAY],
      )
      await conn.query(
        'DELETE FROM stock_init_scans WHERE id IN (?)',
        [toVoidNewScans.map(s => Number(s.id))],
      )
    }
    await conn.query(`DELETE FROM stock_init_scans WHERE item_id = ? AND entry_type IN ('existing', 'missing')`, [itemId])

    const insertRows = []
    const createdBarcodes = []
    const printJobIds = []
    let totalVerified = 0

    for (const kept of keptNewScans) {
      const kq = roundQty(Number(kept.qty))
      totalVerified = roundQty(totalVerified + kq)
      if (!Array.isArray(keepScanIds)) {
        createdBarcodes.push({
          containerId: Number(kept.container_id),
          barcode: kept.barcode,
          qty: kq,
          locationCode: kept.location_code || '',
          printJobId: kept.print_job_id != null ? Number(kept.print_job_id) : null,
        })
        if (kept.print_job_id != null) printJobIds.push(Number(kept.print_job_id))
      }
    }

    // 1. 核对已有在库条码
    if (normalizedExisting.length) {
      const cids = normalizedExisting.map(s => s.containerId)
      const [cRows] = await conn.query(
        `SELECT c.id, c.barcode, c.product_id, c.warehouse_id, c.status, c.locked_by_task_id, c.transfer_order_id, c.location_id, loc.code AS location_code
           FROM inventory_containers c
           LEFT JOIN warehouse_locations loc ON loc.id = c.location_id
          WHERE c.id IN (?) AND c.deleted_at IS NULL FOR SHARE`,
        [cids],
      )
      const cMap = new Map(cRows.map(c => [Number(c.id), c]))
      for (const s of normalizedExisting) {
        const c = cMap.get(s.containerId)
        if (!c) throw new AppError(`库存条码 #${s.containerId} 不存在`, 404)
        if (Number(c.warehouse_id) !== Number(batch.warehouse_id) || Number(c.product_id) !== Number(item.product_id)) {
          throw new AppError(`条码 ${c.barcode} 与当前商品或仓库不匹配`, 400)
        }
        if (Number(c.status) !== CONTAINER_STATUS.ACTIVE || c.locked_by_task_id != null || c.transfer_order_id != null) {
          throw new AppError(`条码 ${c.barcode} 当前不在可核实状态`, 409)
        }
        totalVerified = roundQty(totalVerified + s.qty)
        insertRows.push([
          batchId, itemId, 'existing', Number(c.id), c.barcode,
          c.location_id != null ? Number(c.location_id) : null, c.location_code || null,
          s.qty, null, null, new Date(), deviceId ?? null, operator?.userId ?? null, operator?.realName ?? null,
        ])
      }
    }

    // 1b. 显式登记缺失/盘亏条码
    for (const m of finalMissingList) {
      const c = bookById.get(m.containerId)
      if (!c) throw new AppError(`登记缺失的库存条码 #${m.containerId} 不在当前可核实在库清单中`, 400)
      insertRows.push([
        batchId, itemId, 'missing', Number(c.id), c.barcode,
        c.location_id != null ? Number(c.location_id) : null, c.location_code || null,
        0, m.reason, null, new Date(), deviceId ?? null, operator?.userId ?? null, operator?.realName ?? null,
      ])
    }

    // 2. 期初新建标（PENDING_PUTAWAY + 待手动打印标签，需复扫确认）
    if (newContainersToCreate.length) {
      const locIds = [...new Set(newContainersToCreate.map(n => Number(n.locationId)))]
      const [locRows] = await conn.query(
        'SELECT id, warehouse_id, code FROM warehouse_locations WHERE id IN (?) AND deleted_at IS NULL AND status = 1 FOR SHARE',
        [locIds],
      )
      const locMap = new Map(locRows.map(l => [Number(l.id), l]))
      const printTargets = []
      const pendingNewRows = []
      for (const n of newContainersToCreate) {
        const loc = locMap.get(Number(n.locationId))
        if (!loc || Number(loc.warehouse_id) !== Number(batch.warehouse_id)) {
          throw new AppError('目标库位不存在或不属于当前仓库', 400)
        }
        const created = await createContainer(conn, {
          productId: Number(item.product_id),
          warehouseId: Number(batch.warehouse_id),
          locationId: Number(loc.id),
          initialQty: n.qty,
          unit: item.unit,
          sourceType: SOURCE_TYPE.IMPORT,
          sourceRefId: batchId,
          sourceRefType: 'stock_init',
          sourceRefNo: batch.batch_no,
          remark: `期初核实建标 ${batch.batch_no}`,
          containerStatus: CONTAINER_STATUS.PENDING_PUTAWAY,
        })
        totalVerified = roundQty(totalVerified + n.qty)
        printTargets.push({
          containerId: created.containerId,
          barcode: created.barcode,
          containerType: 1,
          qty: n.qty,
          productName: item.product_name,
          requestPurpose: 'initial',
          jobUniqueKey: `stock_init_new_${batchId}_${itemId}_${created.containerId}`,
        })
        pendingNewRows.push({
          containerId: created.containerId,
          barcode: created.barcode,
          locationId: Number(loc.id),
          locationCode: loc.code,
          qty: n.qty,
        })
      }
      let printJobByContainerId = {}
      if (printTargets.length) {
        try {
          const { enqueueQtyChangedContainerLabels } = require('../print-jobs/print-jobs.service')
          const pr = await enqueueQtyChangedContainerLabels({
            conn,
            warehouseId: Number(batch.warehouse_id),
            createdBy: operator?.userId ?? null,
            containers: printTargets,
          })
          const ids = Array.isArray(pr?.printJobIds) ? pr.printJobIds : (Array.isArray(pr?.jobIds) ? pr.jobIds : [])
          if (ids.length) printJobIds.push(...ids)
          if (pr?.printJobByContainerId && typeof pr.printJobByContainerId === 'object') {
            printJobByContainerId = pr.printJobByContainerId
          }
        } catch { /* 标签渲染失败不回滚事务 */ }
      }
      for (const nr of pendingNewRows) {
        const jobId = printJobByContainerId[nr.containerId] ?? null
        createdBarcodes.push({
          containerId: nr.containerId,
          barcode: nr.barcode,
          qty: nr.qty,
          locationCode: nr.locationCode,
          printJobId: jobId,
        })
        insertRows.push([
          batchId, itemId, 'new_container', nr.containerId, nr.barcode,
          nr.locationId, nr.locationCode, nr.qty, null, jobId, null,
          deviceId ?? null, operator?.userId ?? null, operator?.realName ?? null,
        ])
      }
    }

    if (insertRows.length) {
      await conn.query(
        `INSERT INTO stock_init_scans
           (batch_id, item_id, entry_type, container_id, barcode, location_id, location_code, qty, missing_reason, print_job_id, label_confirmed_at, device_id, scanned_by, scanned_by_name)
         VALUES ?`,
        [insertRows],
      )
    }

    await conn.query(
      'UPDATE stock_init_items SET verified_qty = ?, verified_snapshot_json = ?, zero_confirmed = ?, status = 2, verified_at = NOW() WHERE id = ?',
      [totalVerified, JSON.stringify(verifiedSnapshot), confirmZero ? 1 : 0, itemId],
    )
    if (Number(batch.status) === 1) {
      await conn.query('UPDATE stock_init_batches SET status = 2, reject_reason = NULL WHERE id = ?', [batchId])
    } else {
      await conn.query('UPDATE stock_init_batches SET reject_reason = NULL WHERE id = ?', [batchId])
    }
    const result = {
      batchId: Number(batchId),
      itemId: Number(itemId),
      verifiedQty: totalVerified,
      zeroConfirmed: Boolean(confirmZero),
      createdBarcodes,
      printJobIds,
    }
    if (requestState) {
      await completeOperationRequest(conn, requestState, {
        data: result,
        message: '核实记录已保存',
        resourceType: 'stock_init_item',
        resourceId: itemId,
      })
    }
    await conn.commit()
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function confirmInitScanBarcode(batchId, scanId, { barcode }, { scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const batch = await lockStatusRow(conn, { table: 'stock_init_batches', id: batchId, columns: 'id, warehouse_id, status, approval_requested_at', entityName: '期初核实批次' })
    assertInScope(scopeWarehouseIds, batch.warehouse_id, '期初核实批次')
    if (pdaWarehouseId == null) {
      throw new AppError('当前 PDA 设备未绑定具体仓库，禁止复扫确认期初条码', 403, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
    }
    if (Number(pdaWarehouseId) !== Number(batch.warehouse_id)) {
      throw new AppError('当前 PDA 设备绑定仓库与期初批次仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    if (![1, 2].includes(Number(batch.status))) {
      throw new AppError('当前批次状态不可复扫确认新建条码', 409)
    }
    await assertInitWarehousePresent(conn, batch.warehouse_id)
    const [[row]] = await conn.query(
      "SELECT item_id FROM stock_init_scans WHERE id = ? AND batch_id = ? AND entry_type = 'new_container'",
      [scanId, batchId],
    )
    if (!row) throw new AppError('期初建标记录不存在', 404)
    const { item, scans, verifiedSnapshot, formalVersion: previousFormalVersion } = await lockInitItem(conn, batch, row.item_id)
    const scan = scans.find(s => s.id === Number(scanId))
    if (!scan) throw new AppError('期初建标记录不存在', 404)
    if (String(barcode || '').trim().toUpperCase() !== String(scan.barcode || '').trim().toUpperCase()) {
      throw new AppError(`扫描条码与建标条码 ${scan.barcode} 不一致`, 400)
    }
    await conn.query('UPDATE stock_init_scans SET label_confirmed_at = COALESCE(label_confirmed_at, NOW()) WHERE id = ?', [scanId])
    // PDA 只在前后版本都匹配时沿用本机输入，防止复扫后的刷新将同事所改的数量套到本机旧草稿上。
    const confirmed = scans.map(s => s === scan ? { ...s, labelConfirmedAt: true } : s)
    const formalVersion = initItemVersion(batch, item, confirmed, verifiedSnapshot)
    await conn.commit()
    return { scanId: Number(scanId), barcode: scan.barcode, confirmed: true, previousFormalVersion, formalVersion }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 在事务内检测批次下各商品自核实以来是否发生核实依据内条码漂移（原箱拆箱/耗尽/锁定/离开本仓/余量变化）。
 * 与 hydrateBatches / completeInitBatch 共用同一份 verified_snapshot_json 口径：核实后另行新上架的箱体不触碰也不算漂移。
 * 用于 requestInitBatchApproval（2→5）、approveInitBatch（5→6）与 revokeInitBatchApproval（6→2）共用守卫。
 */
async function findDriftedItemsInTx(conn, batch, items) {
  const productIds = [...new Set(items.map(i => Number(i.product_id)).filter(n => n > 0))]
  const liveByProduct = new Map()
  if (productIds.length) {
    const [liveRows] = await conn.query(
      `SELECT id, product_id, barcode, remaining_qty
         FROM inventory_containers
        WHERE warehouse_id = ? AND product_id IN (?)
          AND status = ? AND deleted_at IS NULL
          AND locked_by_task_id IS NULL AND transfer_order_id IS NULL
        ORDER BY id ASC
        FOR SHARE`,
      [Number(batch.warehouse_id), productIds, CONTAINER_STATUS.ACTIVE],
    )
    for (const r of liveRows) {
      const pid = Number(r.product_id)
      const arr = liveByProduct.get(pid) || []
      arr.push({
        containerId: Number(r.id),
        barcode: r.barcode,
        remainingQty: roundQty(Number(r.remaining_qty)),
      })
      liveByProduct.set(pid, arr)
    }
  }

  const driftedItems = []
  for (const it of items) {
    const snapshot = parseSnapshot(it.verified_snapshot_json) || []
    const liveContainers = liveByProduct.get(Number(it.product_id)) || []
    const liveById = new Map(liveContainers.map(c => [Number(c.containerId), c]))
    const driftedBoxes = []
    for (const snap of snapshot) {
      const cid = Number(snap.containerId)
      const live = liveById.get(cid)
      const expectedQty = roundQty(Number(snap.remainingQty))
      if (!live || Math.abs(roundQty(Number(live.remainingQty)) - expectedQty) > 1e-6) {
        driftedBoxes.push({
          containerId: cid,
          barcode: snap.barcode,
          expectedQty,
          currentQty: live ? roundQty(Number(live.remainingQty)) : null,
        })
      }
    }
    if (driftedBoxes.length) {
      driftedItems.push({
        itemId: Number(it.id),
        productName: it.product_name || it.product_code || `#${it.product_id}`,
        driftedBoxes,
      })
    }
  }
  return driftedItems
}

/**
 * PDA 提交期初核实批次给 ERP 确认（1/2 → 5，零库存写入）：
 * 全部商品核实且新建条码复扫确认后，交由 ERP 逐箱审核差异再放行 PDA 落账。
 */
async function requestInitBatchApproval(batchId, operator, { scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const batch = await lockStatusRow(conn, {
      table: 'stock_init_batches', id: batchId,
      columns: 'id, batch_no, warehouse_id, status',
      entityName: '期初核实批次',
    })
    assertInScope(scopeWarehouseIds, batch.warehouse_id, '期初核实批次')
    if (pdaWarehouseId == null) {
      throw new AppError('当前 PDA 设备未绑定具体仓库，无法提交期初核实', 403, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
    }
    if (Number(pdaWarehouseId) !== Number(batch.warehouse_id)) {
      throw new AppError('当前 PDA 设备绑定仓库与期初批次仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    if (![1, 2].includes(Number(batch.status))) {
      throw new AppError('仅待核实或核实中的期初批次可提交 ERP 确认', 409)
    }
    await assertInitWarehousePresent(conn, batch.warehouse_id)

    const [items] = await conn.query('SELECT * FROM stock_init_items WHERE batch_id = ? ORDER BY id ASC FOR UPDATE', [batchId])
    if (!items.length) throw new AppError('期初批次无明细', 400)
    const unverified = items.filter(i => Number(i.status) !== 2 || i.verified_qty == null)
    if (unverified.length) {
      throw new AppError(`还有 ${unverified.length} 个商品尚未完成现场核实`, 400, 'STOCK_INIT_ITEMS_UNVERIFIED')
    }
    const [scans] = await conn.query('SELECT * FROM stock_init_scans WHERE batch_id = ? ORDER BY id ASC FOR UPDATE', [batchId])
    const unconfirmedNew = scans.filter(s => s.entry_type === 'new_container' && !s.label_confirmed_at)
    if (unconfirmedNew.length) {
      throw new AppError(`还有 ${unconfirmedNew.length} 个新建期初条码（如 ${unconfirmedNew[0].barcode}）未复扫确认标签`, 409, 'STOCK_INIT_LABELS_UNCONFIRMED')
    }

    const driftedItems = await findDriftedItemsInTx(conn, batch, items)
    if (driftedItems.length) {
      const sample = driftedItems[0]
      const sampleCode = sample.driftedBoxes[0]?.barcode || ''
      throw new AppError(
        `商品「${sample.productName}」条码 ${sampleCode} 在核实后发生变化，请先重新核实变化商品后再提交 ERP 确认`,
        409,
        'STOCK_INIT_REVERIFY_REQUIRED',
        { driftedItems },
      )
    }

    await compareAndSetStatus(conn, {
      table: 'stock_init_batches',
      id: batchId,
      fromStatus: [1, 2],
      toStatus: 5,
      entityName: '期初核实批次',
      extraSet: {
        approval_requested_at: new Date(),
        reject_reason: null,
      },
    })
    await conn.commit()
    return { id: Number(batchId), batchNo: batch.batch_no, status: 5 }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * ERP 确认期初核实差异（5 → 6，零库存写入），授权本仓 PDA 执行落账。
 */
async function approveInitBatch(batchId, operator, { scopeWarehouseIds = null } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const batch = await lockStatusRow(conn, {
      table: 'stock_init_batches', id: batchId,
      columns: 'id, batch_no, warehouse_id, status',
      entityName: '期初核实批次',
    })
    assertInScope(scopeWarehouseIds, batch.warehouse_id, '期初核实批次')
    if (Number(batch.status) !== 5) {
      throw new AppError('仅待 ERP 确认状态的期初批次可执行确认通过', 409)
    }
    await assertInitWarehousePresent(conn, batch.warehouse_id)
    const [items] = await conn.query('SELECT * FROM stock_init_items WHERE batch_id = ? ORDER BY id ASC FOR SHARE', [batchId])
    const driftedItems = await findDriftedItemsInTx(conn, batch, items)
    if (driftedItems.length) {
      const sample = driftedItems[0]
      const sampleCode = sample.driftedBoxes[0]?.barcode || ''
      throw new AppError(
        `商品「${sample.productName}」条码 ${sampleCode} 在核实后发生变化，请先驳回退回 PDA 重核后再审批`,
        409,
        'STOCK_INIT_REVERIFY_REQUIRED',
        { driftedItems },
      )
    }
    await compareAndSetStatus(conn, {
      table: 'stock_init_batches',
      id: batchId,
      fromStatus: 5,
      toStatus: 6,
      entityName: '期初核实批次',
      extraSet: {
        approved_by: operator?.userId ?? null,
        approved_by_name: operator?.realName ?? null,
        approved_at: new Date(),
        reject_reason: null,
      },
    })
    await conn.commit()
    return { id: Number(batchId), batchNo: batch.batch_no, status: 6 }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * ERP 驳回期初核实批次（5 → 2），退回 PDA 重核。
 */
async function rejectInitBatch(batchId, { reason = null } = {}, _operator, { scopeWarehouseIds = null } = {}) {
  const trimmed = String(reason || '').trim()
  if (!trimmed) throw new AppError('请填写驳回重核原因', 400)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const batch = await lockStatusRow(conn, {
      table: 'stock_init_batches', id: batchId,
      columns: 'id, batch_no, warehouse_id, status',
      entityName: '期初核实批次',
    })
    assertInScope(scopeWarehouseIds, batch.warehouse_id, '期初核实批次')
    if (Number(batch.status) !== 5) {
      throw new AppError('仅待 ERP 确认状态的期初批次可驳回重核', 409)
    }
    await assertInitWarehousePresent(conn, batch.warehouse_id)
    const [items] = await conn.query('SELECT * FROM stock_init_items WHERE batch_id = ? ORDER BY id ASC FOR UPDATE', [batchId])
    const driftedItems = await findDriftedItemsInTx(conn, batch, items)
    if (driftedItems.length) {
      const driftedItemIds = driftedItems.map(d => d.itemId)
      await conn.query(
        'UPDATE stock_init_items SET status = 1 WHERE id IN (?) AND batch_id = ?',
        [driftedItemIds, batchId],
      )
    }
    await compareAndSetStatus(conn, {
      table: 'stock_init_batches',
      id: batchId,
      fromStatus: 5,
      toStatus: 2,
      entityName: '期初核实批次',
      extraSet: {
        reject_reason: trimmed.slice(0, 500),
      },
    })
    await conn.commit()
    return { id: Number(batchId), batchNo: batch.batch_no, status: 2, rejectReason: trimmed.slice(0, 500) }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * ERP 撤回已批准期初批次并退回重核（6 → 2）。
 * 适用场景：ERP 批准后仓库发生正常拆箱/出库导致原箱状态变动，PDA 落账收到 409 后无法重核。
 * 撤回批准保留原核实记录与已建标记录，仓员仅需对变动箱复扫并重新送审。
 */
async function revokeInitBatchApproval(batchId, { reason = null } = {}, _operator, { scopeWarehouseIds = null } = {}) {
  const trimmed = String(reason || '').trim() || '批准后库存条码发生变动，撤回批准退回 PDA 重核'
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const batch = await lockStatusRow(conn, {
      table: 'stock_init_batches', id: batchId,
      columns: 'id, batch_no, warehouse_id, status',
      entityName: '期初核实批次',
    })
    assertInScope(scopeWarehouseIds, batch.warehouse_id, '期初核实批次')
    if (Number(batch.status) !== 6) {
      throw new AppError('仅 ERP 已确认待落账状态的期初批次可撤回批准并退回重核', 409)
    }
    await assertInitWarehousePresent(conn, batch.warehouse_id)
    const [items] = await conn.query('SELECT * FROM stock_init_items WHERE batch_id = ? ORDER BY id ASC FOR UPDATE', [batchId])
    const driftedItems = await findDriftedItemsInTx(conn, batch, items)
    if (driftedItems.length) {
      const driftedIds = driftedItems.map(d => d.itemId)
      // 仅将发生条码变化的商品标回「待重核(status=1)」，保留原扫码记录；未变化商品保持已核实无需重扫
      await conn.query(
        'UPDATE stock_init_items SET status = 1 WHERE batch_id = ? AND id IN (?)',
        [batchId, driftedIds],
      )
    }
    await compareAndSetStatus(conn, {
      table: 'stock_init_batches',
      id: batchId,
      fromStatus: 6,
      toStatus: 2,
      entityName: '期初核实批次',
      extraSet: {
        approved_by: null,
        approved_by_name: null,
        approved_at: null,
        reject_reason: trimmed.slice(0, 500),
      },
    })
    await conn.commit()
    return {
      id: Number(batchId),
      batchNo: batch.batch_no,
      status: 2,
      rejectReason: trimmed.slice(0, 500),
      driftedItemCount: driftedItems.length,
    }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function completeInitBatch(batchId, operator, { requestKey, scopeWarehouseIds = null, pdaWarehouseId = null, deviceId = null } = {}) {
  if (typeof requestKey !== 'string' || !requestKey.trim()) {
    throw new AppError('期初核实落账必须携带稳定请求键', 400, 'REQUEST_KEY_REQUIRED')
  }
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const batch = await lockStatusRow(conn, {
      table: 'stock_init_batches', id: batchId,
      columns: 'id, batch_no, warehouse_id, status',
      entityName: '期初核实批次',
    })
    assertInScope(scopeWarehouseIds, batch.warehouse_id, '期初核实批次')
    if (pdaWarehouseId == null) {
      throw new AppError('当前 PDA 设备未绑定具体仓库，禁止执行期初落账', 403, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
    }
    if (Number(pdaWarehouseId) !== Number(batch.warehouse_id)) {
      throw new AppError('当前 PDA 设备绑定仓库与期初批次仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'stock_init.complete',
      userId: operator?.userId ?? null,
      resourceType: 'stock_init_batch',
      resourceId: batchId,
    })
    if (requestState.replay) {
      await conn.commit()
      return requestState.responseData
    }
    if (Number(batch.status) !== 6) {
      throw new AppError(
        '期初核实批次须先提交 ERP 确认通过后，再由 PDA 执行最终落账',
        409,
        'STOCK_INIT_APPROVAL_REQUIRED',
      )
    }
    await assertInitWarehousePresent(conn, batch.warehouse_id)

    const [items] = await conn.query('SELECT * FROM stock_init_items WHERE batch_id = ? ORDER BY id ASC FOR UPDATE', [batchId])
    if (!items.length) throw new AppError('期初批次无明细', 400)
    const unverified = items.filter(i => Number(i.status) !== 2 || i.verified_qty == null)
    if (unverified.length) {
      throw new AppError(`还有 ${unverified.length} 个商品尚未完成现场核实`, 400, 'STOCK_INIT_ITEMS_UNVERIFIED')
    }

    const [scans] = await conn.query('SELECT * FROM stock_init_scans WHERE batch_id = ? ORDER BY id ASC FOR UPDATE', [batchId])
    const unconfirmedNew = scans.filter(s => s.entry_type === 'new_container' && !s.label_confirmed_at)
    if (unconfirmedNew.length) {
      throw new AppError(`还有 ${unconfirmedNew.length} 个新建期初条码（如 ${unconfirmedNew[0].barcode}）未复扫确认标签`, 409, 'STOCK_INIT_LABELS_UNCONFIRMED')
    }

    const lockProductIds = [...new Set(items.map(i => Number(i.product_id)))].sort((a, b) => a - b)
    const stockLocks = new Map()
    for (const pid of lockProductIds) {
      stockLocks.set(pid, await lockStockDimension(conn, pid, Number(batch.warehouse_id), { locateExisting: true }))
    }

    const scansByItem = new Map()
    for (const s of scans) {
      const iid = Number(s.item_id)
      const arr = scansByItem.get(iid) || []
      arr.push(s)
      scansByItem.set(iid, arr)
    }

    for (const item of items) {
      const itemScans = scansByItem.get(Number(item.id)) || []
      // 已按商品顺序取得维度锁。领取回执后的旧快照可能漏掉等锁期间提交的上架，
      // 流水前量必须从当前锁定的行读取，不能把这段增量再计到期初。
      const [[stockBeforeRow]] = await conn.query(
        'SELECT COALESCE(quantity, 0) AS qty FROM inventory_stock WHERE product_id = ? AND warehouse_id = ? FOR UPDATE',
        [item.product_id, batch.warehouse_id],
      )
      const before = roundQty(Number(stockBeforeRow?.qty || 0))
      const existingMap = new Map(
        itemScans.filter(s => s.entry_type === 'existing').map(s => [Number(s.container_id), roundQty(Number(s.qty))]),
      )
      const missingSet = new Set(
        itemScans.filter(s => s.entry_type === 'missing').map(s => Number(s.container_id)),
      )
      const newScans = itemScans.filter(s => s.entry_type === 'new_container')
      const newTotal = roundQty(newScans.reduce((sum, s) => sum + roundQty(Number(s.qty)), 0))

      // 仅按核实时记录的本仓未锁定在库条码集合对账；核实之后新上架的在库条码绝对不触碰。
      const snapshot = parseSnapshot(item.verified_snapshot_json)
      if (!snapshot) {
        throw new AppError(`商品「${item.product_name}」缺少核实依据，请在 PDA 重新核实后再落账`, 409, 'STOCK_INIT_REVERIFY_REQUIRED')
      }

      const snapshotIds = snapshot.map(s => Number(s.containerId)).filter(id => Number.isSafeInteger(id) && id > 0)
      const snapshotSet = new Set(snapshotIds)
      for (const cid of existingMap.keys()) {
        if (!snapshotSet.has(cid)) {
          throw new AppError(`商品「${item.product_name}」存在核实依据之外的已扫条码，请在 PDA 重新核实后再落账`, 409, 'STOCK_INIT_SNAPSHOT_CHANGED')
        }
      }

      const updates = []
      let netDelta = newTotal
      if (snapshotIds.length > 0) {
        const [lockedRows] = await conn.query(
          `SELECT id, barcode, product_id, warehouse_id, status, remaining_qty, container_type, locked_by_task_id, transfer_order_id, deleted_at
             FROM inventory_containers
            WHERE id IN (?)
            ORDER BY id ASC FOR UPDATE`,
          [snapshotIds],
        )
        const currentById = new Map(lockedRows.map(c => [Number(c.id), c]))
        for (const snap of snapshot) {
          const cid = Number(snap.containerId)
          const c = currentById.get(cid)
          const expectedQty = roundQty(Number(snap.remainingQty))
          if (
            !c
            || c.deleted_at != null
            || Number(c.warehouse_id) !== Number(batch.warehouse_id)
            || Number(c.product_id) !== Number(item.product_id)
            || Number(c.status) !== CONTAINER_STATUS.ACTIVE
            || c.locked_by_task_id != null
            || c.transfer_order_id != null
            || Math.abs(roundQty(Number(c.remaining_qty)) - expectedQty) > 1e-6
          ) {
            throw new AppError(`商品「${item.product_name}」条码 ${snap.barcode} 在核实后发生变动或已被锁定，请在 PDA 重新核实后再落账`, 409, 'STOCK_INIT_SNAPSHOT_CHANGED')
          }
          if (!existingMap.has(cid) && !missingSet.has(cid)) {
            throw new AppError(`商品「${item.product_name}」条码 ${snap.barcode} 未逐箱核实或登记缺失原因，禁止直接清零`, 409, 'STOCK_INIT_UNSCANNED_BOXES_REMAINING')
          }
          const nextQty = existingMap.has(cid) ? existingMap.get(cid) : 0
          netDelta = roundQty(netDelta + (nextQty - expectedQty))
          if (Math.abs(nextQty - expectedQty) > 1e-6) {
            updates.push({
              id: cid,
              barcode: c.barcode,
              containerType: Number(c.container_type || 1),
              nextQty,
              nextStatus: nextQty === 0 ? CONTAINER_STATUS.EMPTY : CONTAINER_STATUS.ACTIVE,
            })
          }
        }
      }

      if (netDelta < 0) {
        await assertStockcheckLossSupported(conn, {
          productId: Number(item.product_id),
          warehouseId: Number(batch.warehouse_id),
          lossQty: roundQty(-netDelta),
          productName: item.product_name,
        })
      }

      if (updates.length) {
        const params = []
        let updateSql = 'UPDATE inventory_containers SET remaining_qty = CASE id '
        updates.forEach(u => { updateSql += 'WHEN ? THEN ? '; params.push(u.id, u.nextQty) })
        updateSql += 'END, status = CASE id '
        updates.forEach(u => { updateSql += 'WHEN ? THEN ? '; params.push(u.id, u.nextStatus) })
        updateSql += `END WHERE id IN (${updates.map(() => '?').join(',')})`
        params.push(...updates.map(u => u.id))
        await conn.query(updateSql, params)

        const reprintTargets = updates
          .filter(u => u.nextQty > 0)
          .map(u => ({
            containerId: u.id,
            barcode: u.barcode,
            containerType: u.containerType,
            qty: u.nextQty,
            productName: item.product_name,
            requestPurpose: 'reprint',
            jobUniqueKey: `stock_init_adj_${batchId}_${u.id}`,
          }))
        if (reprintTargets.length) {
          try {
            const { enqueueQtyChangedContainerLabels } = require('../print-jobs/print-jobs.service')
            await enqueueQtyChangedContainerLabels({
              conn,
              warehouseId: Number(batch.warehouse_id),
              createdBy: operator?.userId ?? null,
              containers: reprintTargets,
            })
          } catch { /* 标签渲染失败不回滚事务 */ }
        }
      }

      const stockLock = stockLocks.get(Number(item.product_id))
      for (const s of newScans) {
        await promotePendingContainerToActive(conn, Number(s.container_id), Number(item.product_id), Number(batch.warehouse_id), stockLock)
      }

      const after = await syncStockFromContainers(conn, Number(item.product_id), Number(batch.warehouse_id), stockLock)
      const diff = roundQty(after - before)
      if (Math.abs(diff) > 1e-6) {
        await writeInventoryLog(conn, {
          moveType: MOVE_TYPE.STOCKCHECK,
          type: diff > 0 ? 1 : 2,
          productId: Number(item.product_id),
          warehouseId: Number(batch.warehouse_id),
          quantity: Math.abs(diff),
          beforeQty: before,
          afterQty: after,
          refType: 'import',
          refId: batchId,
          refNo: batch.batch_no,
          containerId: newScans[0]?.container_id ?? itemScans[0]?.container_id ?? null,
          sourceType: SOURCE_TYPE.IMPORT,
          sourceRefId: batchId,
          remark: `期初导入现场核实 ${batch.batch_no}`,
          operatorId: operator?.userId ?? null,
          operatorName: operator?.realName ?? null,
        })
      }
    }

    await compareAndSetStatus(conn, {
      table: 'stock_init_batches',
      id: batchId,
      fromStatus: 6,
      toStatus: 3,
      entityName: '期初核实批次',
      extraSet: {
        executed_by: operator?.userId ?? null,
        executed_by_name: operator?.realName ?? null,
        executed_at: new Date(),
        device_id: deviceId ?? null,
      },
    })

    const result = { id: Number(batchId), batchNo: batch.batch_no, status: 3 }
    await completeOperationRequest(conn, requestState, {
      data: result,
      message: '期初核实已完成并落账',
      resourceType: 'stock_init_batch',
      resourceId: batchId,
    })
    await conn.commit()
    try {
      const { notifyFulfillment } = require('../fulfillment/fulfillment.refresh')
      for (const pid of lockProductIds) {
        notifyFulfillment('stock', `${pid}:${Number(batch.warehouse_id)}`)
      }
    } catch { /* ignore */ }
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  stageStockImportRow,
  listPendingInitBatches,
  listErpInitBatches,
  getInitBatchById,
  cancelInitBatch,
  verifyInitItem,
  confirmInitScanBarcode,
  requestInitBatchApproval,
  approveInitBatch,
  rejectInitBatch,
  revokeInitBatchApproval,
  completeInitBatch,
}
