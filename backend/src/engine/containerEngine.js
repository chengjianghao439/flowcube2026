/**
 * Container Engine — 库存容器引擎
 *
 * 架构规则：
 *  1. inventory_containers.remaining_qty 是唯一真实库存来源
 *  2. inventory_stock.quantity 是缓存字段，必须通过 syncStockFromContainers() 更新
 *  3. 任何入库通过 createContainer() 建立容器记录
 *  4. 任何出库通过 deductFromContainers() 按 FIFO 扣减容器
 *  5. 所有操作必须在调用方已开启的事务连接中运行
 *
 * 迁移阶段说明（Phase 2）：
 *  已迁移：采购入库（PURCHASE_IN）、销售出库（SALE_OUT）、仓库任务出库（TASK_OUT）
 *  待迁移：调拨、盘点、退货（legacy 路径）
 */

const AppError = require('../utils/AppError')
const logger   = require('../utils/logger')
const { generateContainerCode, generateContainerCodes } = require('../utils/codeGenerator')
const { getExpectedStock, lockExpectedPurchaseOrders } = require('../utils/expectedStock')
const { assertQtyPrecision, assertQtyScale, loadQtyPolicies, assertQtyPrecisionWith } = require('../utils/qtyPrecision')  // 商品级数量精度开关（迁移 254）

/** 与 inventory_containers.status 一致 */
const CONTAINER_STATUS = {
  ACTIVE:           1,
  EMPTY:            2,
  VOID:             3,
  PENDING_PUTAWAY:  4,
  PENDING_QA:       5,
  REJECTED:         6,
}

/** 写入 inventory_containers.source_type 的规范取值 */
const SOURCE_TYPE = {
  INBOUND_TASK:     'inbound_task',
  STOCKCHECK:       'stockcheck',
  TRANSFER:         'transfer',
  RETURN:           'return',
  IMPORT:           'import',
  MANUAL:           'manual',
  LEGACY:           'legacy',
  CONTAINER_SPLIT:  'container_split',
  DISPOSAL:         'disposal',
}

const ALLOWED_SOURCE_TYPES = new Set(Object.values(SOURCE_TYPE))

/** 允许 createContainer 直接落 status=ACTIVE(1) 的来源（调拨入、同仓拆分）；其余（含销售退货，须先经 PENDING_QA 质检）先建 4 再 promote */
const DIRECT_ACTIVE_SOURCE_TYPES = new Set([
  SOURCE_TYPE.TRANSFER,
  SOURCE_TYPE.CONTAINER_SPLIT,
])

const PUTAWAY_DEFAULT_HOURS = 24

function defaultPutawayDeadline() {
  const d = new Date()
  d.setTime(d.getTime() + PUTAWAY_DEFAULT_HOURS * 3600 * 1000)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * 数据一致性断言：remaining_qty 必须 >= 0
 * 如果违反，立即抛出错误并记录 error 日志（不允许出现负库存容器）
 */
function assertNonNegativeQty(qty, context = '') {
  if (qty < 0) {
    const msg = `[GUARD] remaining_qty 出现负值 (${qty})，操作被拒绝。上下文：${context}`
    logger.error(msg, null, { qty, context }, 'ContainerGuard')
    throw new AppError(msg, 500)
  }
}

/**
 * 生成容器条码
 * - I + 6位数字：库存条码
 * - B + 6位数字：散件盒条码
 */
async function genBarcode(conn, prefix = 'I') {
  return generateContainerCode(conn, prefix)
}

/**
 * 创建标准容器（STANDARD）
 *
 * @param {object} conn
 * @param {object} params
 * @param {number} params.productId
 * @param {number} params.warehouseId
 * @param {number} params.initialQty         - 入库数量（写入 initial_qty 与 remaining_qty）
 * @param {string} [params.unit]
 * @param {string} params.sourceType         - SOURCE_TYPE.*，必填
 * @param {number} params.sourceRefId          - 来源单据 ID，必填且 >0
 * @param {string} [params.sourceRefType]      - 细分类（写入 source_ref_type，如 sale_return）
 * @param {string} [params.sourceRefNo]
 * @param {string} [params.remark]
 * @param {string} [params.barcode]          - 自定义条码（不传则自动生成）
 * @param {'I'|'B'} [params.barcodePrefix]   - 自动生成条码前缀；默认 I
 * @param {number} [params.containerType]    - 1=库存条码 2=散件盒条码
 * @param {number} [params.locationId]       - 库位ID
 * @param {number} [params.inboundTaskId]     - 入库任务ID（收货生成待上架容器）
 * @param {number} [params.containerStatus]   - 默认 ACTIVE（仅调拨/退货允许）；其它来源须显式传 PENDING_PUTAWAY 或由引擎内部两段式入账
 * @param {string|null} [params.putawayDeadlineAt] - status=4 时写入；默认当前 +24h（YYYY-MM-DD HH:mm:ss）
 * @returns {{ containerId: number, barcode: string }}
 */
async function createContainer(conn, {
  productId,
  warehouseId,
  initialQty,
  unit          = null,
  sourceType,
  sourceRefId,
  sourceRefType = null,
  sourceRefNo   = null,
  remark        = null,
  barcode       = null,
  barcodePrefix = 'I',
  containerType = 1,
  locationId    = null,
  inboundTaskId = null,
  // 该容器归属的收货明细行（inbound_task_items.id）。收货时已知这箱货来自哪张采购单的
  // 哪一行，记下来后上架才能把 putaway_qty 精确回写到对应明细，而不是再 first-fit 猜一次
  // （审计 P1-4，见迁移 132）。非收货来源的容器留 null。
  inboundTaskItemId = null,
  containerStatus = CONTAINER_STATUS.ACTIVE,
  putawayDeadlineAt = null,
}) {
  assertQtyScale(initialQty, '库存条码数量')
  await assertQtyPrecision(conn, [{ productId, qty: initialQty, label: '库存条码数量' }])
  assertNonNegativeQty(initialQty, `createContainer productId=${productId} warehouseId=${warehouseId}`)

  if (!sourceType || typeof sourceType !== 'string' || !ALLOWED_SOURCE_TYPES.has(sourceType)) {
    throw new AppError(`库存条码 sourceType 无效或未传：${sourceType}`, 400)
  }
  // 空壳容器（initialQty=0）：散件库位上的空散件盒，建出来只是个绑定了商品的空盒子，等着后续
  // 由拆分并货装东西进去。它**不产生任何库存**，所以下面两条为"防止凭空产生库存"而设的校验对它
  // 不适用，否则空盒根本建不出来——事实上 plastic-boxes.create 此前就一直卡在这里，从未成功过
  // （开发库里 initial_qty=0 的盒子为 0 个即是证据）。
  //   · sourceRefId：空盒不来自任何单据，没有可追的来源；等它装了货，货的来源由拆分流水记录。
  //   · DIRECT_ACTIVE 白名单：该限制是防止绕过收货/质检凭空入账，而数量 0 入不了账；装货唯一入口
  //     仍是受控的 splitContainer 并货路径。
  const isEmptyShell = Number(initialQty) === 0

  const sid = Number(sourceRefId)
  if (!isEmptyShell && (!Number.isFinite(sid) || sid <= 0)) {
    throw new AppError('库存条码必须关联有效单据（正整数单据 ID）', 400)
  }

  const st = Number(containerStatus)
  if (st === CONTAINER_STATUS.ACTIVE && !DIRECT_ACTIVE_SOURCE_TYPES.has(sourceType) && !isEmptyShell) {
    throw new AppError(
      '禁止直接创建「在库」库存条码：仅「调拨入、同仓拆分」允许；盘点/导入/销售退货等须先待上架/质检再入账',
      400,
    )
  }
  if (st === CONTAINER_STATUS.ACTIVE && sourceType === SOURCE_TYPE.INBOUND_TASK) {
    throw new AppError('禁止以「在库」状态创建入库任务的库存条码，须先收货(待上架)再上架', 400)
  }

  let deadline = null
  if (st === CONTAINER_STATUS.PENDING_PUTAWAY) {
    deadline = putawayDeadlineAt || defaultPutawayDeadline()
  }

  const bc = barcode || await genBarcode(conn, barcodePrefix)
  const detailRefType = sourceRefType || sourceType
  const [r] = await conn.query(
    `INSERT INTO inventory_containers
       (barcode, container_type, product_id, warehouse_id, location_id,
        unit,
        initial_qty, remaining_qty, status,
        source_ref_type, source_ref_id, source_ref_no, inbound_task_id, inbound_task_item_id, remark,
        source_type, source_audit_missing, putaway_flagged_overdue,
        is_legacy, putaway_deadline_at, is_overdue)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,0,?,0)`,
    [bc, containerType, productId, warehouseId, locationId,
     unit,
     initialQty, initialQty, containerStatus,
     detailRefType, Number.isFinite(sid) && sid > 0 ? sid : null, sourceRefNo, inboundTaskId, inboundTaskItemId ?? null, remark,
     sourceType,
     deadline]
  )
  return { containerId: r.insertId, barcode: bc }
}

// 只在本次事务的调用栈中传递，禁止挂到连接池、请求或跨事务缓存上。
const stockLockOwner = Symbol('stockLockOwner')
function assertStockLock(held, conn, productId, warehouseId) {
  if (held?.[stockLockOwner] !== conn || String(held.productId) !== String(productId)
    || String(held.warehouseId) !== String(warehouseId)) {
    throw new AppError('库存维度已变化，请刷新后重试', 409, 'STOCK_DIMENSION_CHANGED')
  }
}

/**
 * 取「商品+仓库」维度锁 —— 上架类操作的加锁顺序基准。
 *
 * 任何「先改自己那一只容器、再汇总该维度全部容器刷新缓存」的流程，都必须先调用它。
 * 否则两个并发上架的加锁顺序天然相反：A 持有自己容器的行锁去请求包含 B 的汇总范围锁，
 * B 反之，必然成环死锁（实测 8 并发挂掉 5）。而如果为了绕开死锁干脆不给汇总加锁，
 * 就会退化成丢失更新：两个上架员各自只汇总到自己那半边（对方的 UPDATE 尚未提交），
 * 后写的一方直接覆盖先写的——实测 8 只各 10 件的容器上架完，缓存只剩 50（实际 80），
 * 30 件库存凭空消失且无任何报错。两条路都不可接受，唯一正解是统一加锁顺序。
 *
 * 每个商品/仓库共用一条 inventory_stock 记录串行化事实层变更。
 * 多维度释放先取得全部商品的共享策略锁，再依序锁各库存记录。
 */
async function lockStockDimension(conn, productId, warehouseId, options) {
  await lockStockDimensions(conn, [{ product_id: productId, warehouse_id: warehouseId }], options)
  return Object.freeze({ [stockLockOwner]: conn, productId, warehouseId })
}

async function lockStockDimensions(conn, dimensions, { locateExisting = false, held } = {}) {
  // 先锁所有商品策略，再按商品、仓库顺序锁库存。两阶段都使用事务当前读。
  const ordered = [...dimensions].sort((a, b) => a.product_id - b.product_id || a.warehouse_id - b.warehouse_id)
  await assertQtyPrecision(conn, ordered.map(d => ({ productId: d.product_id, qty: 0, label: '数量策略' })))
  for (const { product_id: productId, warehouse_id: warehouseId } of ordered) {
    // 串行化点选 inventory_stock 的单行，而不是「该维度的一批容器行」。
    // 试过后者，仍然死锁：上架会把容器的 status 由 4 改成 1，在 idx_container_hot 里
    // 相当于从 status=4 段迁到 status=1 段，于是每个事务都在持有一段范围锁的同时
    // 去请求另一段的插入意向锁——间隙锁彼此兼容、插入意向锁却与间隙锁冲突，照样成环。
    // 换成单行锁后，等待方手里不持有任何容器锁，构不成环。
    //
    // 上架和期初已有普通读，可先定位已存在的行，避开重复 INSERT 对主键末端的插入意向锁。
    // 定位不提供库存数量，也不能代替当前锁读。未见行时先占位，否则空锁读后插入会产生间隙锁冲突。
    const params = [productId, warehouseId]
    let exists = false
    if (held) {
      assertStockLock(held, conn, productId, warehouseId)
      exists = true
    } else if (locateExisting) {
      const [rows] = await conn.query('SELECT 1 FROM inventory_stock WHERE product_id=? AND warehouse_id=?', params)
      exists = rows.length > 0
    }
    if (!exists) {
      await conn.query(
        `INSERT INTO inventory_stock (product_id, warehouse_id, quantity, reserved)
         VALUES (?, ?, 0, 0)
         ON DUPLICATE KEY UPDATE product_id = product_id`,
        params,
      )
    }
    const [locked] = await conn.query(
      'SELECT quantity FROM inventory_stock WHERE product_id = ? AND warehouse_id = ? FOR UPDATE',
      params,
    )
    if (locked.length !== 1) throw new AppError('库存维度已变化，请刷新后重试', 409, 'STOCK_DIMENSION_CHANGED')
  }
}

/**
 * 待上架容器在同一事务内转为在库并刷新缓存（盘点盘盈、导入等非调拨/退货路径）
 */
async function promotePendingContainerToActive(conn, containerId, productId, warehouseId, held) {
  // 必须先取维度锁再改状态，理由见 lockStockDimension 注释
  const locked = await lockStockDimension(conn, productId, warehouseId, { locateExisting: true, held })
  const [[sourceContainer]] = await conn.query('SELECT product_id,warehouse_id,remaining_qty FROM inventory_containers WHERE id=? AND deleted_at IS NULL FOR UPDATE',[containerId])
  if (!sourceContainer || Number(sourceContainer.product_id)!==Number(productId) || Number(sourceContainer.warehouse_id)!==Number(warehouseId)) throw new AppError('库存条码与上架商品或仓库不一致',409)
  await assertQtyPrecision(conn,[{productId,qty:sourceContainer.remaining_qty,label:'上架条码数量'}])
  const [r] = await conn.query(
    `UPDATE inventory_containers
     SET status = ?, is_overdue = 0, putaway_flagged_overdue = 0, putaway_deadline_at = NULL
     WHERE id = ? AND status = ? AND deleted_at IS NULL`,
    [CONTAINER_STATUS.ACTIVE, containerId, CONTAINER_STATUS.PENDING_PUTAWAY],
  )
  if (r.affectedRows !== 1) {
    throw new AppError('库存条码无法从待上架转为在库（状态已变更或不存在）', 409)
  }
  return syncStockFromContainers(conn, productId, warehouseId, locked)
}

// 调用者已锁定盘点/期初依据、库存维度与对应箱，并核实盘亏不会占用已预留实物。
// 整组原箱和新标共用一次缓存刷新。每批仍按锁定时的箱号、余量及来源核对。
async function applyCountedContainers(conn, { productId, warehouseId, held, updates, labels, refType, refId }) {
  assertStockLock(held, conn, productId, warehouseId)
  const changed = () => new AppError('核实条码、余量或归属已变化，请重新核对后落账', 409, 'COUNTED_CONTAINER_CHANGED')
  if (!['stock_init', 'stockcheck_surplus'].includes(refType) || !Number.isSafeInteger(refId) || refId <= 0) throw changed()
  const sourceType = require('./countLabelEvidence').labelSource(refType)
  const seen = new Set()
  const quantities = []
  const check = (id, barcode, qty) => {
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id) || !barcode || qty == null || !(Number(qty) >= 0)) throw changed()
    seen.add(id)
    quantities.push({ productId, qty, label: '逐箱核实数量' })
  }
  for (const u of updates) {
    check(u.id, u.barcode, u.nextQty)
    if (u.expectedQty == null || !(Number(u.expectedQty) >= 0) || Number(u.expectedQty) === Number(u.nextQty)) throw changed()
    quantities.push({ productId, qty: u.expectedQty, label: '原箱余量' })
  }
  for (const s of labels) {
    check(Number(s.container_id), s.barcode, s.qty)
    if (!(Number(s.qty) > 0) || !(Number(s.location_id) > 0) || !s.label_confirmed_at) throw changed()
  }
  await assertQtyPrecision(conn, quantities)

  return applyLockedBalances(conn, { productId, warehouseId, held, updates, changed, labels, sourceType, refType, refId })
}

// 盘点、期初和指定箱实扣共用。只更新锁定且条码、原余量、归属均未变化的在库箱。
async function applyLockedBalances(conn, {
  productId, warehouseId, held, updates, changed, labels = [], sourceType, refType, refId,
}) {
  assertStockLock(held, conn, productId, warehouseId)
  const ordered = [...updates].sort((a, b) => a.id - b.id)
  for (let offset = 0; offset < ordered.length; offset += 500) {
    const rows = ordered.slice(offset, offset + 500)
    const cases = rows.map(() => 'WHEN ? THEN ?').join(' ')
    const [result] = await conn.query(
      `UPDATE inventory_containers SET remaining_qty=CASE id ${cases} END, status=CASE id ${cases} END
        WHERE id IN (?) AND product_id=? AND warehouse_id=? AND status=1 AND deleted_at IS NULL
          AND locked_by_task_id IS NULL AND transfer_order_id IS NULL
          AND (id, remaining_qty, CAST(barcode AS BINARY)) IN (?)`,
      [
        ...rows.flatMap(r => [r.id, r.nextQty]),
        ...rows.flatMap(r => [r.id, Number(r.nextQty) === 0 ? CONTAINER_STATUS.EMPTY : CONTAINER_STATUS.ACTIVE]),
        rows.map(r => r.id), productId, warehouseId, rows.map(r => [r.id, r.expectedQty, r.barcode]),
      ],
    )
    if (result.affectedRows !== rows.length) throw changed()
  }

  const pending = [...labels].sort((a, b) => a.container_id - b.container_id)
  for (let offset = 0; offset < pending.length; offset += 500) {
    const rows = pending.slice(offset, offset + 500)
    const [result] = await conn.query(
      `UPDATE inventory_containers SET status=1, is_overdue=0, putaway_flagged_overdue=0, putaway_deadline_at=NULL
        WHERE id IN (?) AND product_id=? AND warehouse_id=? AND status=4 AND deleted_at IS NULL
          AND source_type=? AND source_ref_type=? AND source_ref_id=?
          AND locked_by_task_id IS NULL AND transfer_order_id IS NULL AND initial_qty=remaining_qty
          AND (id, remaining_qty, location_id, CAST(barcode AS BINARY)) IN (?)`,
      [rows.map(r => r.container_id), productId, warehouseId, sourceType, refType, refId,
        rows.map(r => [r.container_id, r.qty, r.location_id, r.barcode])],
    )
    if (result.affectedRows !== rows.length) throw changed()
  }
  return syncStockFromContainers(conn, productId, warehouseId, held)
}

// 两种扣减只共用数量计算。锁箱任务按本任务维度写入，普通先进先出只允许未被任务锁定的箱。
function deductionUnits(containers, absQty, mismatch) {
  const required = Math.round(absQty * 100)
  const available = containers.reduce((sum, c) => sum + Math.round(Number(c.remaining_qty) * 100), 0)
  if (!Number.isSafeInteger(required) || !Number.isSafeInteger(available) || required < 1) throw mismatch()
  return { available, required }
}

function planDeduction(containers, required, mismatch) {
  let remaining = required
  const deducted = [], emptyIds = []
  for (const container of containers) {
    if (!remaining) break
    const units = Math.round(Number(container.remaining_qty) * 100)
    const take = Math.min(units, remaining)
    if (container.transfer_order_id != null || take <= 0) throw mismatch()
    const newQty = (units - take) / 100
    assertNonNegativeQty(newQty, `containerId=${container.id} barcode=${container.barcode}`)
    if (!newQty) emptyIds.push(container.id)
    deducted.push({
      containerId: container.id,
      barcode: container.barcode,
      containerType: Number(container.container_type || 1),
      taken: take / 100,
      remainingAfter: newQty,
      unit: container.unit,
    })
    remaining -= take
  }
  if (remaining) throw mismatch()
  return { deducted, emptyIds }
}

/**
 * FIFO 容器出库扣减
 *
 * 按 created_at ASC 顺序依次扣减 ACTIVE 容器的 remaining_qty，
 * 容器清空后自动标记为 EMPTY（status=2）。
 *
 * @param {object} conn
 * @param {object} params
 * @param {number} params.productId
 * @param {string} [params.productName]      - 用于错误提示
 * @param {number} params.warehouseId
 * @param {number} params.qty                - 需要扣减的数量（正数）
 * @returns {Array<{ containerId, barcode, taken, remainingAfter }>} 被扣减的容器列表
 * @throws {AppError} 可用库存不足时抛出
 */
async function deductFromContainers(conn, {
  productId,
  productName = '该商品',
  warehouseId,
  qty,
}) {
  const { roundQty } = require('../utils/unitConversion')
  assertQtyScale(qty, '扣减数量')
  await assertQtyPrecision(conn, [{ productId, qty, label: '扣减数量' }])
  if (!(Number(qty) > 0)) throw new AppError('扣减数量必须大于零', 400, 'INVALID_DEDUCTION_QTY')
  const absQty = roundQty(Number(qty))

  // 加行锁读取可动用的 ACTIVE 容器，按 FIFO（先进先出）顺序扣减。
  //
  // 必须排除已被拣货任务锁定的容器（locked_by_task_id IS NOT NULL）：这些货在物理上
  // 已经被拣出货架、放进料箱或分拣区，只能由持锁任务经 deductFromTaskLockedContainers 扣减。
  // 调拨/盘点/手动出库等路径若从这里把它们扣走，持锁任务出库时会撞上
  // 「本任务锁定容器可用量不足」而永久卡在待出库——货就在料箱里，系统却拒绝出库，
  // 仓库现场无法自解（审计 P1-1）。上层的 available = quantity - reserved 挡不住这种情况：
  // 采购退货任务同样会锁容器，却完全不产生 reserved。
  const [containers] = await conn.query(
    `SELECT id, barcode, remaining_qty, unit, container_type, transfer_order_id
     FROM inventory_containers
     WHERE product_id=? AND warehouse_id=? AND status=1 AND deleted_at IS NULL
       AND remaining_qty > 0 AND locked_by_task_id IS NULL
     ORDER BY created_at ASC, id ASC
     FOR UPDATE`,
    [productId, warehouseId]
  )

  const mismatch = () => new AppError('可用库存条码、余量或占用状态已变化，请核对后重试', 409, 'INVENTORY_MOVEMENT_MISMATCH')
  const { available, required } = deductionUnits(containers, absQty, mismatch)
  if (available < required) {
    const totalAvailable = available / 100
    // 被任务占用的量要单独说明，否则用户在库存页明明看到有货、这里却报库存不足，无从判断
    const [[lockedRow]] = await conn.query(
      `SELECT COALESCE(SUM(remaining_qty), 0) AS lockedQty
       FROM inventory_containers
       WHERE product_id=? AND warehouse_id=? AND status=1 AND deleted_at IS NULL
         AND locked_by_task_id IS NOT NULL`,
      [productId, warehouseId],
    )
    const lockedQty = Number(lockedRow?.lockedQty || 0)
    throw new AppError(
      `商品「${productName}」可动用库存条码库存不足，当前可用 ${totalAvailable}，需要 ${absQty}` +
      (lockedQty > 0
        ? `（另有 ${lockedQty} 正被拣货任务占用，需等该任务出库或取消后才会释放）`
        : ''),
      400
    )
  }

  await assertQtyPrecision(conn, containers.map(c => ({ productId, qty: c.remaining_qty, label: '来源条码实存数量' })))
  const { deducted, emptyIds } = planDeduction(containers, required, mismatch)
  for (let offset = 0; offset < emptyIds.length; offset += 500) {
    const ids = emptyIds.slice(offset, offset + 500)
    const expected = containers.slice(offset, offset + ids.length).map(c => [c.id, Number(c.remaining_qty), c.barcode])
    const [result] = await conn.query(
      `UPDATE inventory_containers SET remaining_qty=?, status=? WHERE id IN (?)
        AND product_id=? AND warehouse_id=? AND locked_by_task_id IS NULL AND transfer_order_id IS NULL
        AND status=1 AND deleted_at IS NULL AND remaining_qty>0
        AND (id, remaining_qty, CAST(barcode AS BINARY)) IN (?)`,
      [0, CONTAINER_STATUS.EMPTY, ids, productId, warehouseId, expected],
    )
    if (result.affectedRows !== ids.length) throw mismatch()
  }
  const last = deducted.at(-1)
  if (last.remainingAfter > 0) {
    const [result] = await conn.query(
      `UPDATE inventory_containers SET remaining_qty=?, status=?
        WHERE id=? AND product_id=? AND warehouse_id=? AND locked_by_task_id IS NULL AND transfer_order_id IS NULL
          AND status=1 AND deleted_at IS NULL AND remaining_qty=? AND CAST(barcode AS BINARY)=?`,
      [last.remainingAfter, CONTAINER_STATUS.ACTIVE, last.containerId, productId, warehouseId,
        Number(containers[deducted.length - 1].remaining_qty), last.barcode],
    )
    if (result.affectedRows !== 1) throw mismatch()
  }
  return deducted
}

/**
 * 仅扣减被指定仓库任务锁定的在库容器（locked_by_task_id = taskId）
 * 用于销售任务出库，禁止全局 FIFO 绕过拣货容器。
 *
 * @param {number} params.taskId - warehouse_tasks.id
 */
async function deductFromTaskLockedContainers(conn, {
  productId,
  productName = '该商品',
  warehouseId,
  qty,
  taskId,
  pickedContainers = null,
}) {
  const { roundQty } = require('../utils/unitConversion')
  assertQtyScale(qty, '扣减数量')
  await assertQtyPrecision(conn, [{ productId, qty, label: '扣减数量' }])
  if (!(Number(qty) > 0)) throw new AppError('扣减数量必须大于零', 400, 'INVALID_DEDUCTION_QTY')
  const absQty = roundQty(Number(qty))
  const tid = Number(taskId)
  if (!Number.isFinite(tid) || tid <= 0) {
    throw new AppError('deductFromTaskLockedContainers 需要有效的 taskId', 500)
  }

  const [containers] = await conn.query(
    `SELECT id, barcode, remaining_qty, unit, container_type, transfer_order_id
     FROM inventory_containers
     WHERE product_id=? AND warehouse_id=? AND status=1 AND deleted_at IS NULL
       AND remaining_qty > 0 AND locked_by_task_id = ?
     ORDER BY created_at ASC, id ASC
     FOR UPDATE`,
    [productId, warehouseId, tid],
  )

  // 已持维度和本任务容器锁。在写入前以百分之一基本单位排好扣减顺序，避开逐箱浮点累加。
  await assertQtyPrecision(conn, containers.map(c => ({ productId, qty: c.remaining_qty, label: '来源条码实存数量' })))
  const mismatch = () => new AppError('任务锁定库存条码与实扣数量不一致，请核对库存', 409, 'INVENTORY_MOVEMENT_MISMATCH')
  const { available, required } = deductionUnits(containers, absQty, mismatch)
  // 正式出库须在库存维度和条码锁下逐个核实。通用扣减入口仍支持末箱留量。
  if (pickedContainers !== null) {
    if (available !== required || containers.length !== pickedContainers.size || containers.some(row => {
      const box = pickedContainers.get(Number(row.id))
      return !box || row.barcode !== box.barcode || Math.round(Number(row.remaining_qty) * 100) !== box.units
    })) {
      throw new AppError('已拣条码与当前锁定的实物或逐箱数量不符，请核对后再出库', 409, 'SHIP_PICK_EVIDENCE_MISMATCH')
    }
  }
  if (available < required) {
    throw new AppError(
      `商品「${productName}」本任务锁定库存条码可用量不足，当前 ${available / 100}，需要 ${absQty}`,
      400,
    )
  }
  const { deducted, emptyIds } = planDeduction(containers, required, mismatch)
  // 按锁定顺序整箱扣空，只有末箱可能有余量。更新仍限制本仓、本商品、本任务活跃条码。
  for (let offset = 0; offset < emptyIds.length; offset += 500) {
    const ids = emptyIds.slice(offset, offset + 500)
    const [result] = await conn.query(
      `UPDATE inventory_containers SET remaining_qty=?, status=? WHERE id IN (?)
        AND product_id=? AND warehouse_id=? AND locked_by_task_id=? AND transfer_order_id IS NULL
        AND status=1 AND deleted_at IS NULL AND remaining_qty>0`,
      [0, CONTAINER_STATUS.EMPTY, ids, productId, warehouseId, tid],
    )
    if (result.affectedRows !== ids.length) throw mismatch()
  }
  const last = deducted.at(-1)
  if (last.remainingAfter > 0) {
    const [result] = await conn.query(
      `UPDATE inventory_containers SET remaining_qty=?, status=?
        WHERE id=? AND product_id=? AND warehouse_id=? AND locked_by_task_id=? AND transfer_order_id IS NULL
          AND status=1 AND deleted_at IS NULL AND remaining_qty=?`,
      [last.remainingAfter, CONTAINER_STATUS.ACTIVE, last.containerId, productId, warehouseId, tid,
        Number(containers[deducted.length - 1].remaining_qty)],
    )
    if (result.affectedRows !== 1) throw mismatch()
  }
  return deducted
}

async function activeContainerBalance(conn, productId, warehouseId) {
  // 聚合前在本事务共享锁下取得当前策略。单箱和总量共用同一次读，锁一直持有到提交。
  const policy = (await loadQtyPolicies(conn, [productId])).get(Number(productId))
  // 仅汇总指定商品+仓库维度，禁止全表扫描。
  //
  // 汇总本身必须持锁（FOR UPDATE），并发的 sync 才会在容器行上串行化。
  // 原实现把 `SELECT id FROM inventory_stock ... FOR UPDATE` 放在 SUM **之后**，
  // 那时汇总结果已经读完，锁保护不了任何东西：两个上架员同时上架同一商品的不同容器时，
  // 各自都只汇总到自己那半边（对方的 UPDATE 尚未提交），后写的一方直接覆盖先写的，
  // inventory_stock.quantity 就此与容器实际总和脱节——而这个字段是全系统的库存缓存。
  // 那条语句还有第二个副作用：stock 行不存在时（某商品首次入库）FOR UPDATE 会加间隙锁，
  // 两个事务同时首次入库相邻商品即可死锁。
  //
  // 改为让 SUM 持锁后，上述两个问题一并消除；配合迁移 131 的 idx_container_hot，
  // 锁范围收敛在「该商品+仓库的在库容器」这一精确区间内，不会波及 EMPTY 历史行。
  const sample = policy?.allowDecimal === false
    ? 'MAX(CASE WHEN remaining_qty <> TRUNCATE(remaining_qty, 0) THEN remaining_qty END)'
    : 'NULL'
  const [[{ total, smallest, fractional }]] = await conn.query(
    `SELECT COALESCE(SUM(remaining_qty), 0) AS total, MIN(remaining_qty) AS smallest,
            ${sample} AS fractional
     FROM inventory_containers
     WHERE product_id=? AND warehouse_id=? AND status=1 AND deleted_at IS NULL
     FOR UPDATE`,
    [productId, warehouseId]
  )
  const qty = Number(total)
  if (smallest != null && !(Number(smallest) >= 0)) {
    throw new AppError('在库条码余量异常，请核对本仓实物明细', 409, 'INVALID_CONTAINER_BALANCE')
  }
  // 字段为两位 DECIMAL。任一非整数余量都能阻止仅整数商品的小数箱凑整。
  if (fractional != null) assertQtyPrecisionWith(policy, fractional, '在库条码余量')
  return { qty, policy }
}

// 取得变动前的实际在库量，不能把历史缓存偏差计入业务流水。
async function readLockedContainerQuantity(conn, productId, warehouseId, held) {
  assertStockLock(held, conn, productId, warehouseId)
  const { qty, policy } = await activeContainerBalance(conn, productId, warehouseId)
  assertQtyPrecisionWith(policy, qty, '变动前在库数量')
  return qty
}

/**
 * 汇总指定 product_id + warehouse_id 的所有 ACTIVE 容器 remaining_qty，
 * 写入 inventory_stock.quantity（缓存更新）。
 *
 * 这是唯一允许修改 inventory_stock.quantity 的途径（采购与销售路径）。
 * 查询严格限定到本仓指定商品，禁止全表 SUM。
 *
 * @param {object} conn
 * @param {number|number[]} productId 单商品或同一事务内已上锁的商品组
 * @param {number} warehouseId
 * @returns {Promise<number|Map<number,number>>} 汇总后的库存数量
 */
async function syncStockFromContainers(conn, productId, warehouseId, held) {
  if (Array.isArray(productId)) {
    // 仅整单实扣传入同一事务持有的完整商品列表。仍以锁内实际余量写回，禁止按扣减量推算缓存。
    const productIds = productId
    const { activeBalances, dimensionChanged } = require('./specificContainerPlan')
    if (held?.[stockLockOwner] !== conn || held.productIds !== productIds || held.warehouseId !== warehouseId) {
      throw dimensionChanged()
    }
    const quantities = await activeBalances(conn, warehouseId, productIds, held.policies)
    const cases = productIds.map(() => 'WHEN ? THEN ?').join(' ')
    const [result] = await conn.query(
      `UPDATE inventory_stock SET quantity=CASE product_id ${cases} END WHERE product_id IN (?) AND warehouse_id=?`,
      [...productIds.flatMap(id => [id, quantities.get(id)]), productIds, warehouseId],
    )
    if (result.affectedRows !== productIds.length) {
      const changed = productIds.filter(id => held.cached.get(id) !== quantities.get(id)).length
      if (result.affectedRows !== changed) throw dimensionChanged()
      const [rows] = await conn.query(
        'SELECT product_id,quantity FROM inventory_stock WHERE product_id IN (?) AND warehouse_id=? ORDER BY product_id FOR UPDATE',
        [productIds, warehouseId],
      )
      if (rows.length !== productIds.length || rows.some((r, i) =>
        Number(r.product_id) !== productIds[i] || Number(r.quantity) !== quantities.get(productIds[i]))) throw dimensionChanged()
    }
    return quantities
  }
  if (held) assertStockLock(held, conn, productId, warehouseId)
  const { qty, policy } = await activeContainerBalance(conn, productId, warehouseId)
  assertQtyPrecisionWith(policy, qty, '同步库存数量')

  if (held) {
    const [result] = await conn.query(
      'UPDATE inventory_stock SET quantity=? WHERE product_id=? AND warehouse_id=?',
      [qty, productId, warehouseId],
    )
    if (result.affectedRows !== 1) {
      // 部分驱动同值写回报告零行。仅允许锁定的原行数量已相等，不对消失的行重新插入。
      const [rows] = await conn.query(
        'SELECT quantity FROM inventory_stock WHERE product_id = ? AND warehouse_id = ? FOR UPDATE',
        [productId, warehouseId],
      )
      if (result.affectedRows !== 0 || rows.length !== 1 || Number(rows[0].quantity) !== qty) {
        throw new AppError('账面库存已变化，请刷新后重试', 409, 'STOCK_DIMENSION_CHANGED')
      }
    }
    return qty
  }

  // 未传入本事务维度锁的原调用仍可在首次同步时建行，写入重算后的绝对值。
  await conn.query(
    `INSERT INTO inventory_stock (product_id, warehouse_id, quantity)
     VALUES (?,?,?)
     ON DUPLICATE KEY UPDATE quantity=?`,
    [productId, warehouseId, qty, qty]
  )
  return qty
}

async function getStockProjection(conn, {
  productId,
  warehouseId,
  lock = false,
  includeExpected = false,
  forReservation = false,
}) {
  if (lock) await assertQtyPrecision(conn, [{productId,qty:0,label:'数量策略'}])
  if (lock && includeExpected) await lockExpectedPurchaseOrders(conn, [{ productId, warehouseId }])
  if (lock) {
    // 统一加锁顺序：先锁 inventory_stock 维度单行、再锁 ACTIVE 容器行，与 lockStockDimension/
    // moveStock 一致。否则本函数是「先容器后 stock」，与出库(moveStock)/上架(lockStockDimension)
    // 的「先 stock 后容器」相反，reserve/调拨/导入 与 出库/上架 并发同一商品会 ABBA 死锁。
    await lockStockDimension(conn, productId, warehouseId)
  }
  const containerLockSql = lock ? ' FOR UPDATE' : ''
  const [containerRows] = await conn.query(
    `SELECT remaining_qty
     FROM inventory_containers
     WHERE product_id = ? AND warehouse_id = ? AND status = ? AND deleted_at IS NULL${containerLockSql}`,
    [productId, warehouseId, CONTAINER_STATUS.ACTIVE],
  )
  // Persisted facts are two-decimal quantities. Sum their integer hundredths,
  // then project available in the same units; 0.30 - 0.20 must equal 0.10.
  const quantityUnits = containerRows.reduce((sum, row) => sum + Math.round(Number(row.remaining_qty) * 100), 0)
  const quantity = quantityUnits / 100

  const stockLockSql = lock ? ' FOR UPDATE' : ''
  const [[stockRow]] = await conn.query(
    `SELECT COALESCE(quantity, 0) AS quantity, COALESCE(reserved, 0) AS reserved
     FROM inventory_stock
     WHERE product_id = ? AND warehouse_id = ?${stockLockSql}`,
    [productId, warehouseId],
  )
  const reserved = Number(stockRow?.reserved ?? 0)

  // 仅销售占库判定用：把「已提交采购单的预计到货量」算进可用（ATP）。默认 false ⇒
  // 出库/调拨/超收闸门/盘点等一律维持「现货 − reserved」口径，不受影响。
  // 预占写入仅使用这次锁内读取的供给明细，避免检查可用量后再查一次采购、上架和绑定。
  const supply = includeExpected
    ? await getExpectedStock(conn, [{ productId, warehouseId }], { lock, validateBindings: lock && forReservation })
    : null
  const expected = supply?.byPair.get(`${Number(productId)}:${Number(warehouseId)}`) || 0

  return {
    quantity,
    reserved,
    expected,
    ...(forReservation && lock && supply ? { supply } : {}),
    available: Math.max(0, quantityUnits + Math.round(expected * 100) - Math.round(reserved * 100)) / 100,
  }
}

/** Batch read-only ACTIVE projection; callers bound pairs to 500 per batch. */
async function getStockProjections(conn, pairs) {
  const dimensions = [...new Map(pairs.map(p => [`${Number(p.productId)}:${Number(p.warehouseId)}`, [Number(p.productId), Number(p.warehouseId)]])).values()]
  const result = new Map()
  for (let offset = 0; offset < dimensions.length; offset += 500) {
    const batch = dimensions.slice(offset, offset + 500)
    const placeholders = batch.map(() => '(?,?)').join(',')
    const [stock] = await conn.query(`SELECT product_id,warehouse_id,reserved FROM inventory_stock WHERE (product_id,warehouse_id) IN (${placeholders})`, batch.flat())
    const [containers] = await conn.query(`SELECT product_id,warehouse_id,SUM(remaining_qty) AS quantity FROM inventory_containers WHERE status=? AND deleted_at IS NULL AND (product_id,warehouse_id) IN (${placeholders}) GROUP BY product_id,warehouse_id`, [CONTAINER_STATUS.ACTIVE, ...batch.flat()])
    const quantities = new Map(containers.map(r => [`${Number(r.product_id)}:${Number(r.warehouse_id)}`, Number(r.quantity)]))
    const reservations = new Map(stock.map(r => [`${Number(r.product_id)}:${Number(r.warehouse_id)}`, Number(r.reserved)]))
    for (const [productId, warehouseId] of batch) {
      const key = `${productId}:${warehouseId}`
      const quantity = quantities.get(key) || 0, reserved = reservations.get(key) || 0
      const available = Math.max(0, Math.round(quantity * 100) - Math.round(reserved * 100)) / 100
      result.set(key, { quantity, reserved, available })
    }
  }
  return result
}

/**
 * 业务判定型库存读取：
 * - quantity 基于 ACTIVE 容器事实层汇总
 * - reserved 基于 inventory_stock 的受控 projection
 * - 用于 reserve / transfer available check 等关键判断
 */
async function getAvailableStockForDecision(conn, params) {
  return getStockProjection(conn, params)
}

/**
 * 调拨容器操作：调出仓库 FIFO 扣减 → 调入仓库创建（保留批次）→ 双仓同步
 *
 * 调拨不允许占用已被预占的库存：
 *   可用库存 = SUM(container.remaining_qty) - inventory_stock.reserved
 *
 * @param {object} conn
 * @param {object} params
 * @param {number} params.productId
 * @param {string} [params.productName]
 * @param {number} params.fromWarehouseId
 * @param {number} params.toWarehouseId
 * @param {number} params.qty
 * @param {string} [params.sourceRefType]   - 'transfer'
 * @param {number} [params.sourceRefId]     - transfer_order.id
 * @param {string} [params.sourceRefNo]     - transfer_order.order_no
 * @param {string} [params.remark]
 *
 * @returns {{ fromBefore, fromAfter, toBefore, toAfter, deducted }}
 */
async function transferContainers(conn, {
  productId,
  productName    = '该商品',
  fromWarehouseId,
  toWarehouseId,
  qty,
  sourceRefType  = 'transfer',
  sourceRefId    = null,
  sourceRefNo    = null,
  remark         = null,
}) {
  // 1. 基于事实层容器读取调出仓库当前库存，并锁定相关容器/预占行。
  const sourceProjection = await getStockProjection(conn, {
    productId,
    warehouseId: fromWarehouseId,
    lock: true,
  })
  const fromBefore = sourceProjection.quantity
  const reserved = sourceProjection.reserved

  // 2. 读调入仓库当前事实库存（用于日志 before_qty）
  const targetProjection = await getStockProjection(conn, {
    productId,
    warehouseId: toWarehouseId,
    lock: false,
  })
  const toBefore = targetProjection.quantity

  // 3. 可用库存校验（不允许调拨预占库存）
  const available = sourceProjection.available
  if (available < qty) {
    throw new AppError(
      `调拨失败：商品「${productName}」可用库存不足，` +
      `实际库存 ${fromBefore}，已预占 ${reserved}，可用 ${available}，需要 ${qty}`,
      400
    )
  }

  // 4. FIFO 扣减调出仓库容器
  const deducted = await deductFromContainers(conn, {
    productId, productName, warehouseId: fromWarehouseId, qty,
  })

  // 5. 在调入仓库创建对应容器
  let firstNewContainerId = null
  for (const d of deducted) {
    const { containerId } = await createContainer(conn, {
      productId,
      warehouseId:   toWarehouseId,
      initialQty:    d.taken,
      unit:          d.unit,
      sourceType:    SOURCE_TYPE.TRANSFER,
      sourceRefId,
      sourceRefType,
      sourceRefNo,
      remark,
    })
    if (!firstNewContainerId) firstNewContainerId = containerId
  }

  // 6. 同步两个仓库的 inventory_stock 缓存
  const fromAfter = await syncStockFromContainers(conn, productId, fromWarehouseId)
  const toAfter   = await syncStockFromContainers(conn, productId, toWarehouseId)

  return { fromBefore, fromAfter, toBefore, toAfter, deducted, firstNewContainerId }
}

/** 库存维度锁内检查盘亏后仍能支撑现货预占；预计绑定不占用当前实物。 */
async function assertStockcheckLossSupported(conn, { productId, warehouseId, lossQty, productName = '该商品' }) {
  const { lockedPhysicalCoverage } = require('./reservationCoverage')
  const projection = await getStockProjection(conn, { productId, warehouseId, lock: true })
  const { physicalAvailable } = await lockedPhysicalCoverage(conn, { productId, warehouseId, projection })
  if (Math.round(Number(lossQty) * 100) > Math.round(physicalAvailable * 100)) {
    throw new AppError(`商品「${productName}」盘亏后库存不足以保留已占用的现货，请先调整或释放相关销售单占库，再提交盘点`, 409, 'STOCKCHECK_RESERVED_SHORTAGE')
  }
}

/**
 * 盘点容器调整
 *
 * 盘点不再直接修改 inventory_stock，而是通过容器增减实现：
 *   diffQty > 0  → 创建新容器（盘点正差异，增加库存）
 *   diffQty < 0  → FIFO 扣减容器（盘点负差异，减少库存）
 *   diffQty = 0  → 无操作
 *
 * 调整后强制 syncStockFromContainers 确保缓存与容器总和一致。
 *
 * @param {object} conn
 * @param {object} params
 * @param {number} params.productId
 * @param {string} [params.productName]
 * @param {number} params.warehouseId
 * @param {number} params.diffQty           - 有符号差异量（正=盘盈，负=盘亏）
 * @param {string} [params.unit]
 * @param {string} [params.sourceRefType]   - 'stockcheck'
 * @param {number} [params.sourceRefId]
 * @param {string} [params.sourceRefNo]
 * @param {string} [params.remark]
 * @returns {{ before: number, after: number }}
 */
async function adjustContainersForStockcheck(conn, {
  held,
  productId,
  productName  = '该商品',
  warehouseId,
  diffQty,
  unit         = null,
  sourceRefType = 'stockcheck',
  sourceRefId   = null,
  sourceRefNo   = null,
  remark        = null,
}) {
  // 旧手工实盘也以本事务锁定的在库箱为准，不能把缓存偏差算进盘盈或盘亏。
  const locked = held ?? await lockStockDimension(conn, productId, warehouseId)
  const before = await readLockedContainerQuantity(conn, productId, warehouseId, locked)
  let after
  let createdContainerId = null
  let createdBarcode = null
  let createdQty = 0
  let primaryDeductContainerId = null
  let deducted = []

  if (diffQty > 0) {
    const r = await createContainer(conn, {
      productId,
      warehouseId,
      initialQty:   diffQty,
      unit,
      sourceType:   SOURCE_TYPE.STOCKCHECK,
      sourceRefId,
      sourceRefType,
      sourceRefNo,
      remark: remark || `盘点盘盈 ${sourceRefNo ?? ''}`,
      containerStatus: CONTAINER_STATUS.PENDING_PUTAWAY,
    })
    after = await promotePendingContainerToActive(conn, r.containerId, productId, warehouseId, locked)
    createdContainerId = r.containerId
    createdBarcode = r.barcode
    createdQty = Number(diffQty)
  } else if (diffQty < 0) {
    await assertStockcheckLossSupported(conn, { productId, warehouseId, lossQty: -diffQty, productName })
    const ded = await deductFromContainers(conn, {
      productId,
      productName,
      warehouseId,
      qty: Math.abs(diffQty),
    })
    deducted = ded
    primaryDeductContainerId = ded[0]?.containerId ?? null
  }
  // 盘盈激活时已同步。盘亏或零差异仍用同一维度锁刷新缓存。
  if (diffQty <= 0) after = await syncStockFromContainers(conn, productId, warehouseId, locked)

  return { before, after, createdContainerId, createdBarcode, createdQty, primaryDeductContainerId, deducted }
}

/**
 * 通用容器库存调整（退货、手动操作通用入口）
 *
 * qty > 0  → 创建新容器（入库方向）
 * qty < 0  → FIFO 扣减容器（出库方向）
 * qty = 0  → 无操作
 *
 * 与 adjustContainersForStockcheck 逻辑相同，语义更通用。
 *
 * @param {object} conn
 * @param {object} params
 * @param {number} params.productId
 * @param {string} [params.productName]
 * @param {number} params.warehouseId
 * @param {number} params.qty                - 有符号量（正=入库，负=出库）
 * @param {string} [params.unit]
 * @param {string} params.sourceType   - SOURCE_TYPE.*
 * @param {number} params.sourceRefId
 * @param {string} [params.sourceRefType]
 * @param {string} [params.sourceRefNo]
 * @param {string} [params.remark]
 * @returns {{ before: number, after: number, createdContainerId: number|null, primaryDeductContainerId: number|null }}
 */
async function adjustContainerStock(conn, {
  productId,
  productName  = '该商品',
  warehouseId,
  qty,
  unit         = null,
  sourceType,
  sourceRefId,
  sourceRefType = null,
  sourceRefNo   = null,
  remark        = null,
  respectReserved = true,
}) {
  await assertQtyPrecision(conn, [{ productId, qty, label: '库存调整数量' }])
  const [[stockRow]] = await conn.query(
    'SELECT COALESCE(quantity, 0) AS qty FROM inventory_stock WHERE product_id=? AND warehouse_id=? FOR UPDATE',
    [productId, warehouseId]
  )
  const before = stockRow ? Number(stockRow.qty) : 0

  let createdContainerId = null
  let createdBarcode = null
  let createdQty = 0
  let primaryDeductContainerId = null
  let deducted = []

  if (qty > 0) {
    const directActive = DIRECT_ACTIVE_SOURCE_TYPES.has(sourceType)
    const r = await createContainer(conn, {
      productId, warehouseId, initialQty: qty, unit,
      sourceType,
      sourceRefId,
      sourceRefType: sourceRefType || sourceType,
      sourceRefNo,
      remark: remark || `入库 ${sourceRefNo ?? ''}`,
      containerStatus: directActive ? CONTAINER_STATUS.ACTIVE : CONTAINER_STATUS.PENDING_PUTAWAY,
    })
    if (!directActive) {
      await promotePendingContainerToActive(conn, r.containerId, productId, warehouseId)
    }
    createdContainerId = r.containerId
    createdBarcode = r.barcode
    createdQty = Number(qty)
  } else if (qty < 0) {
    // 出库方向：默认校验可用库存（已扣除销售预留），防止把被销售单预留的库存扣走导致超卖。
    // 采购退货、手动出库等走此路径；如确需绕过（极少数场景）可显式传 respectReserved=false。
    if (respectReserved) {
      const { available } = await getStockProjection(conn, { productId, warehouseId, lock: true })
      if (available < Math.abs(qty)) {
        throw new AppError(
          `商品「${productName}」可用库存不足（已扣除销售预留占用），无法出库：可用 ${available}，需要 ${Math.abs(qty)}`,
          400,
        )
      }
    }
    const ded = await deductFromContainers(conn, { productId, productName, warehouseId, qty: Math.abs(qty) })
    deducted = ded
    primaryDeductContainerId = ded[0]?.containerId ?? null
  }

  const after = await syncStockFromContainers(conn, productId, warehouseId)
  return { before, after, createdContainerId, createdBarcode, createdQty, primaryDeductContainerId, deducted }
}

const specificMismatch = () => new AppError('扫码实扣数量与库存条码余量或整仓余量不一致，请核对后重试', 409, 'INVENTORY_MOVEMENT_MISMATCH')

function specificDemand({ productId, productName = '该商品', allocations }) {
  if (!Array.isArray(allocations) || !allocations.length) {
    throw new AppError('请至少扫描 1 个来源库存条码', 400, 'SCANS_REQUIRED')
  }
  const byContainer = new Map()
  for (const alloc of allocations) {
    const cid = Number(alloc.containerId)
    const q = Number(alloc.qty)
    if (!Number.isSafeInteger(cid) || cid <= 0) throw new AppError('来源库存条码 ID 无效', 400)
    assertQtyScale(q, '扣减数量')
    if (!(q > 0)) throw new AppError('每箱扣减数量必须大于 0', 400, 'INVALID_DEDUCTION_QTY')
    const units = (byContainer.get(cid) || 0) + Math.round(q * 100)
    if (!Number.isSafeInteger(units) || units <= 0) throw specificMismatch()
    byContainer.set(cid, units)
  }
  const containerIds = [...byContainer.keys()].sort((a, b) => a - b)
  const total = [...byContainer.values()].reduce((sum, units) => sum + units, 0)
  if (!Number.isSafeInteger(total)) throw specificMismatch()
  return { productId, productName, byContainer, containerIds, total }
}

function assertSpecificAvailable({ total, productName }, before, reserved) {
  const availableUnits = Math.max(0, Math.round(before * 100) - Math.round(reserved * 100))
  if (availableUnits < total) {
    throw new AppError(
      `商品「${productName}」可用库存不足（已扣除销售预留占用），无法出库：可用 ${availableUnits / 100}，需要 ${total / 100}`,
      400,
    )
  }
}

async function lockSpecificTargets(conn, containerIds) {
  const [containers] = await conn.query(
    `SELECT id, barcode, product_id, warehouse_id, status, remaining_qty, unit, container_type,
            locked_by_task_id, transfer_order_id
       FROM inventory_containers
      WHERE id IN (?) AND deleted_at IS NULL
      ORDER BY id ASC
      FOR UPDATE`,
    [containerIds],
  )
  return new Map(containers.map(c => [Number(c.id), c]))
}

function planSpecificBoxes(warehouseId, { productId, productName, byContainer, containerIds }, containerMap) {
  const deducted = []
  const updates = []

  for (const cid of containerIds) {
    const c = containerMap.get(cid)
    if (!c) throw new AppError(`来源库存条码 #${cid} 不存在或已作废`, 404, 'CONTAINER_NOT_FOUND')
    if (Number(c.warehouse_id) !== Number(warehouseId)) {
      throw new AppError('来源条码不属于当前任务仓库，不能扣减', 409, 'CONTAINER_WAREHOUSE_MISMATCH')
    }
    if (Number(c.product_id) !== Number(productId)) {
      throw new AppError(`条码 ${c.barcode} 不是商品「${productName}」，请核对实物`, 400, 'CONTAINER_PRODUCT_MISMATCH')
    }
    if (Number(c.status) !== CONTAINER_STATUS.ACTIVE) {
      throw new AppError(`条码 ${c.barcode} 当前不在可用在库状态，不能扣减`, 409, 'CONTAINER_NOT_ACTIVE')
    }
    if (c.locked_by_task_id != null) {
      throw new AppError(`条码 ${c.barcode} 正被拣货任务锁定，不能扣减`, 409, 'CONTAINER_LOCKED')
    }
    if (c.transfer_order_id != null) {
      throw new AppError(`条码 ${c.barcode} 正在调拨在途，不能扣减`, 409, 'CONTAINER_IN_TRANSIT')
    }
    const units = byContainer.get(cid)
    const take = units / 100
    const curQty = Number(c.remaining_qty)
    const left = Math.round(curQty * 100) - units
    if (left < 0) {
      throw new AppError(`条码 ${c.barcode} 当前余量 ${curQty} 不足扣减 ${take}`, 409, 'CONTAINER_QTY_INSUFFICIENT')
    }
    const newQty = left / 100
    assertNonNegativeQty(newQty, `containerId=${c.id} barcode=${c.barcode}`)
    updates.push({ id: cid, barcode: c.barcode, expectedQty: curQty, nextQty: newQty })
    deducted.push({
      containerId: Number(c.id),
      barcode: c.barcode,
      containerType: Number(c.container_type || 1),
      taken: take,
      remainingAfter: newQty,
      unit: c.unit,
    })
  }
  return { deducted, updates }
}

/**
 * 精准按 PDA 实扫来源容器扣减库存（其他出库 / 报废出库专用）：
 * 杜绝「仓员拿 A 箱、系统 FIFO 扣 B 箱」。
 * 锁序：始终先锁 inventory_stock 维度，再按 container.id 升序锁目标容器。
 */
async function deductFromSpecificContainers(conn, {
  productId,
  productName = '该商品',
  warehouseId,
  allocations,
  respectReserved = true,
  held = null,
}) {
  const demand = specificDemand({ productId, productName, allocations })
  const { total, byContainer, containerIds } = demand
  const totalQty = total / 100
  await assertQtyPrecision(conn, [
    { productId, qty: totalQty, label: '出库扣减数量' },
    ...[...byContainer.values()].map(units => ({ productId, qty: units / 100, label: '单箱扣减数量' })),
  ])

  if (held) assertStockLock(held, conn, productId, warehouseId)
  else held = await lockStockDimension(conn, productId, warehouseId)
  const before = await readLockedContainerQuantity(conn, productId, warehouseId, held)
  const [[stock]] = await conn.query(
    'SELECT COALESCE(reserved, 0) AS reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=? FOR UPDATE',
    [productId, warehouseId],
  )
  if (!stock) throw specificMismatch()
  const reserved = Number(stock.reserved)
  if (respectReserved) {
    // 其他出库和报废不核销任何预占。核对锁内有效明细，仍按现货减全部预占，不加回预计到货。
    const { lockedReservationCoverage } = require('./reservationCoverage')
    await lockedReservationCoverage(conn, { productId, warehouseId, reserved })
    assertSpecificAvailable(demand, before, reserved)
  }
  const containerMap = await lockSpecificTargets(conn, containerIds)
  const { deducted, updates } = planSpecificBoxes(warehouseId, demand, containerMap)
  const after = await applyLockedBalances(conn, { productId, warehouseId, held, updates, changed: specificMismatch })
  if (Math.round(before * 100) - Math.round(after * 100) !== total) throw specificMismatch()
  return {
    before,
    after,
    primaryDeductContainerId: deducted[0]?.containerId ?? null,
    deducted,
  }
}

// 同仓多商品整单实扣。整单核对完毕之前不写任何箱余量。单商品保留原有锁与实扣入口。
async function deductSpecificGroups(conn, warehouseId, lines) {
  const results = new Map()
  if (lines.length === 1) {
    const { productId, productName, allocations } = lines[0]
    const result = await deductFromSpecificContainers(conn, { warehouseId, productId, productName, allocations })
    return results.set(productId, result)
  }
  const demands = lines.map(specificDemand).sort((a, b) => a.productId - b.productId)
  const productIds = demands.map(d => d.productId)
  const targets = demands.flatMap(d => d.containerIds).sort((a, b) => a - b)
  // 业务上限由扫码入口校验，底层更新与其他改箱操作共用每批 500 行的保护。
  if (!demands.length || targets.length > 500) throw specificMismatch()

  const { lockProducts, activeBalances } = require('./specificContainerPlan')
  const { checkOutboundReservations } = require('./reservationCoverage')
  const { policies, reserved, cached } = await lockProducts(conn, warehouseId, demands)
  const held = { [stockLockOwner]: conn, productIds, warehouseId, policies, cached }
  const before = await activeBalances(conn, warehouseId, productIds, policies)
  await checkOutboundReservations(conn, warehouseId, reserved)
  for (const demand of demands) {
    assertSpecificAvailable(demand, before.get(demand.productId), reserved.get(demand.productId))
  }
  const containerMap = await lockSpecificTargets(conn, targets)
  const updates = []
  for (const demand of demands) {
    const { productId } = demand
    const plan = planSpecificBoxes(warehouseId, demand, containerMap)
    for (const update of plan.updates) updates.push({ ...update, productId })
    results.set(productId, {
      before: before.get(productId), deducted: plan.deducted, primaryDeductContainerId: plan.deducted[0].containerId,
    })
  }

  updates.sort((a, b) => a.id - b.id)
  const cases = updates.map(() => 'WHEN ? THEN ?').join(' ')
  const [written] = await conn.query(
    `UPDATE inventory_containers SET remaining_qty=CASE id ${cases} END, status=CASE id ${cases} END
      WHERE id IN (?) AND warehouse_id=? AND status=1 AND deleted_at IS NULL
        AND locked_by_task_id IS NULL AND transfer_order_id IS NULL
        AND (id, product_id, remaining_qty, CAST(barcode AS BINARY)) IN (?)`,
    [
      ...updates.flatMap(r => [r.id, r.nextQty]),
      ...updates.flatMap(r => [r.id, r.nextQty === 0 ? CONTAINER_STATUS.EMPTY : CONTAINER_STATUS.ACTIVE]),
      targets, warehouseId, updates.map(r => [r.id, r.productId, r.expectedQty, r.barcode]),
    ],
  )
  if (written.affectedRows !== updates.length) throw specificMismatch()
  const after = await syncStockFromContainers(conn, productIds, warehouseId, held)
  for (const { productId, total } of demands) {
    const result = results.get(productId)
    result.after = after.get(productId)
    if (Math.round(result.before * 100) - Math.round(result.after * 100) !== total) throw specificMismatch()
  }
  return results
}

/**
 * 锁定容器 — 将容器绑定到指定仓库任务
 *
 * 仅当容器未被锁定、或已被同一任务锁定时成功。
 * 如果容器已被其他任务锁定，抛出 AppError。
 *
 * @param {object} conn   - 事务连接
 * @param {number} containerId
 * @param {number} taskId
 * @param {object} [options]
 * @param {number} [options.expectedProductId]
 * @param {number} [options.expectedWarehouseId]
 * @param {string} [options.expectedBarcode]
 * @param {number} [options.minRemainingQty]
 * @param {number} [options.expectedStatus]
 */
async function lockContainer(conn, containerId, taskId, options = {}) {
  const {
    expectedProductId,
    expectedWarehouseId,
    expectedBarcode,
    minRemainingQty,
    expectedStatus = CONTAINER_STATUS.ACTIVE,
  } = options
  const conditions = [
    'id = ?',
    'deleted_at IS NULL',
    '(locked_by_task_id IS NULL OR locked_by_task_id = ?)',
  ]
  const params = [containerId, taskId]

  if (expectedProductId != null) {
    conditions.push('product_id = ?')
    params.push(expectedProductId)
  }
  if (expectedWarehouseId != null) {
    conditions.push('warehouse_id = ?')
    params.push(expectedWarehouseId)
  }
  if (expectedBarcode != null) {
    conditions.push('barcode = ?')
    params.push(expectedBarcode)
  }
  if (minRemainingQty != null) {
    conditions.push('remaining_qty >= ?')
    params.push(minRemainingQty)
  }
  if (expectedStatus != null) {
    conditions.push('status = ?')
    params.push(expectedStatus)
  }

  const [result] = await conn.query(
    `UPDATE inventory_containers
     SET locked_by_task_id = ?, locked_at = NOW()
     WHERE ${conditions.join(' AND ')}`,
    [taskId, ...params],
  )
  if (result.affectedRows === 0) {
    throw new AppError('库存条码不满足拣货锁定条件，可能已被其它任务锁定或库存/商品/仓库/条码不匹配', 409)
  }
}

/**
 * 释放指定任务锁定的所有容器
 *
 * 在任务完成（ship）或取消（cancel）时调用。
 *
 * @param {object} conn   - 事务连接或 pool
 * @param {number} taskId
 * @returns {number} 释放的容器数量
 */
async function unlockContainersByTask(conn, taskId) {
  const [result] = await conn.query(
    `UPDATE inventory_containers
     SET locked_by_task_id = NULL, locked_at = NULL
     WHERE locked_by_task_id = ?`,
    [taskId],
  )
  return result.affectedRows
}

/**
 * 个体容器判定（设计文档 13 §2.1）：只有「库存容器（container_type=1）且入库时数量就是 1」
 * 的容器才是一件一码的个体——它的条码就是这件货的唯一身份，出库后记录留档（EMPTY）就是
 * 这件货的完整履历。
 *
 * 两个条件缺一不可：
 *  - 限定 container_type=1：散件盒（type=2）是常驻复用的，同一个 B 码今天装 3 件出空明天
 *    装 5 件，不能当个体身份；拆分生成的散件盒 initial_qty 等于拆分数量，拆出 1 件时会是 1，
 *    只看数量会把它们误判成个体。
 *  - 用 initial_qty 而非 remaining_qty：出库后 remaining 归 0，但记录不删，判定必须看入库时
 *    的数量。
 *
 * @param {object} c 容器行（至少含 container_type 与 initial_qty）
 * @returns {boolean}
 */
function isIndividualContainer(c) {
  return Number(c.container_type) === 1 && Number(c.initial_qty) === 1
}

/**
 * 容器拆分/并货留痕：源容器与目标容器各写一条流水，两边的容器流水页都能看到这次转移。
 *
 * 在此之前拆分与并货完全不写 inventory_logs，货从哪个容器进的散件盒只能靠 parent_id 单向
 * 推断，而并货路径连 parent_id 都不更新——追溯到容器这一层就断了。
 *
 * 语义：库存总量不变（货只是换了容器），所以 type=3（调整）、before_qty === after_qty。
 * 全站按 type 统计出入库的地方只看 type=1/2，不会被这些记录污染。
 *
 * @param {object} conn 调用方事务连接
 * @param {object} p
 * @param {number} p.productId
 * @param {number} p.warehouseId
 * @param {number} p.qty              本次转移数量（正数）
 * @param {number} p.stockQty         转移后该商品在该仓的库存（拆分前后相同）
 * @param {number} p.sourceContainerId
 * @param {string} p.sourceBarcode
 * @param {number} p.targetContainerId
 * @param {string} p.targetBarcode
 * @param {number|null} [p.operatorId]
 * @param {string|null} [p.operatorName]
 */
/**
 * 扫盒取货（批 B1）：把散件盒 `B` 的 `qty` 转成**新生成的整件码 `I`**，并锁定给本任务。
 *
 * 锁序：调用方（scan-logs.service）已锁任务行；本函数**先取「商品+仓库」维度锁，再 FOR UPDATE 盒**
 * （与全库约定一致，顺序反了会在并发时成环死锁）。
 * **同一 conn**：本函数**不另开事务**，随调用方事务一起提交/回滚。
 */
/**
 * 从散件盒（container_type=2）拆零取货：
 * 即时扣减散件盒余量且**不锁散件盒**，同事务拆出锁定给本任务的新 I 取货码（source_ref_type='plastic_box_pick'），
 * 并调用 syncStockFromContainers 保持总库存守恒。
 * 普通大箱（container_type=1）严禁直接散拣，必须先拆箱或补货入散件盒后再取散货。
 *
 * 锁序：lockStockDimension(productId, warehouseId) → 散件盒 FOR UPDATE。
 */
async function extractFromPlasticBoxToTask(conn, {
  taskId, boxContainerId, productId, warehouseId, qty,
  operatorId = null, operatorName = null,
}) {
  const { roundQty } = require('../utils/unitConversion')
  await assertQtyPrecision(conn, [{ productId, qty, label: '取货数量' }])
  await lockStockDimension(conn, productId, warehouseId)
  const [[box]] = await conn.query(
    `SELECT id, barcode, container_type, remaining_qty, status, unit,
            product_id, warehouse_id, locked_by_task_id
       FROM inventory_containers
      WHERE id = ? AND deleted_at IS NULL
      FOR UPDATE`,
    [boxContainerId],
  )
  if (!box || Number(box.container_type) !== 2) {
    throw new AppError('散件盒不存在', 404)
  }
  if (Number(box.product_id) !== Number(productId)) throw new AppError('散件盒绑定商品与任务明细不一致', 400)
  if (Number(box.warehouse_id) !== Number(warehouseId)) throw new AppError('散件盒与任务不在同一仓库', 400)
  if (Number(box.status) !== CONTAINER_STATUS.ACTIVE) throw new AppError('该散件盒当前状态不可取货', 400)
  if (box.locked_by_task_id != null) {
    throw new AppError('该散件盒已被任务锁定，不能再从中拆取', 409)
  }
  const take = roundQty(qty)
  if (!(take > 0)) throw new AppError('取货数量必须大于 0', 400)
  await assertQtyPrecision(conn, [{ productId, qty: box.remaining_qty, label: '来源散件盒实存数量' }])
  const boxRemain = Number(box.remaining_qty)
  if (take > boxRemain) {
    throw new AppError(`取货数量超过盒内实存（剩余 ${boxRemain}）`, 400)
  }

  const created = await createContainer(conn, {
    productId,
    warehouseId,
    initialQty: take,
    unit: box.unit,
    sourceType: SOURCE_TYPE.CONTAINER_SPLIT,
    sourceRefType: 'plastic_box_pick',
    sourceRefId: box.id,
    barcodePrefix: 'I',
    containerStatus: CONTAINER_STATUS.ACTIVE,
  })

  const boxRemainingAfter = roundQty(boxRemain - take)
  await conn.query(
    'UPDATE inventory_containers SET remaining_qty = ?, status = ? WHERE id = ?',
    [boxRemainingAfter, boxRemainingAfter === 0 ? CONTAINER_STATUS.EMPTY : CONTAINER_STATUS.ACTIVE, box.id],
  )
  await conn.query(
    'UPDATE inventory_containers SET locked_by_task_id = ?, locked_at = NOW() WHERE id = ?',
    [taskId, created.containerId],
  )

  const stockQtyAfter = await syncStockFromContainers(conn, productId, warehouseId)
  await logContainerSplit(conn, {
    productId, warehouseId, qty: take, stockQty: stockQtyAfter,
    sourceContainerId: box.id, sourceBarcode: box.barcode,
    targetContainerId: created.containerId, targetBarcode: created.barcode,
    operatorId, operatorName,
  })

  return {
    containerId: created.containerId,
    barcode: created.barcode,
    boxId: box.id,
    boxBarcode: box.barcode,
    boxRemainingAfter,
  }
}

async function logContainerSplit(conn, {
  productId, warehouseId, qty, stockQty,
  sourceContainerId, sourceBarcode, targetContainerId, targetBarcode,
  operatorId = null, operatorName = null,
}) {
  // 懒加载避免与 inventoryEngine 顶层互相 require（它已 require 本模块）
  const { MOVE_TYPE } = require('./inventoryEngine')
  const rows = [
    [sourceContainerId, `拆出 ${qty} 到 ${targetBarcode}`],
    [targetContainerId, `自 ${sourceBarcode} 拆入 ${qty}`],
  ]
  for (const [containerId, remark] of rows) {
    await conn.query(
      `INSERT INTO inventory_logs
         (move_type, type, product_id, warehouse_id,
          quantity, before_qty, after_qty,
          ref_type, ref_id,
          container_id, log_source_type, log_source_ref_id,
          remark, operator_id, operator_name)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [MOVE_TYPE.CONTAINER_SPLIT, 3, productId, warehouseId,
        qty, stockQty, stockQty,
        'container_split', sourceContainerId,
        containerId, SOURCE_TYPE.CONTAINER_SPLIT, sourceContainerId,
        remark,
        // operator_id / operator_name 都是 NOT NULL：所有真实调用路径都带得出操作人，
        // 兜底只是为了不让"流水缺操作人"这种小事回滚掉整个拆分事务
        operatorId ?? 0, operatorName ?? '系统'],
    )
  }
}

/**
 * 业务规则：散件盒（container_type=2 / B 码）以外的库存条码，一旦拆箱清空(EMPTY=2)、作废(VOID=3)
 * 或拒收(REJECTED=6)，旧条码即刻转为「无识别」，任何扫码入口均不得再按有效条码识别。
 */
function isInvalidatedOldContainer(row) {
  if (!row) return true
  const isLooseBox = Number(row.container_type) === 2 || /^B/i.test(String(row.barcode || '').trim())
  const st = Number(row.status)
  if (st === CONTAINER_STATUS.VOID || st === CONTAINER_STATUS.REJECTED) return true
  if (!isLooseBox && st === CONTAINER_STATUS.EMPTY) return true
  return false
}

const UNRECOGNIZED_BARCODE_MESSAGE = '该条码无法识别（已拆箱、已出库或已作废），请核对并扫描最新有效条码'

/**
 * 批量创建「同参数、仅数量不同」的容器（一次取号 + 一次 `INSERT ... VALUES ?`）。
 *
 * 只服务「同一来源一次生成多箱」场景（拆箱/还原整件）：支持 ACTIVE 或 PENDING_PUTAWAY（待扫码确认）。
 */
async function createContainersBatch(conn, { shared, qtys }) {
  const list = (qtys || []).map((q) => Number(q))
  if (!list.length) return []
  const {
    productId, warehouseId, unit = null,
    sourceType, sourceRefId, sourceRefType = null, sourceRefNo = null, remark = null,
    barcodePrefix = 'I', containerType = 1, locationId = null,
    containerStatus = CONTAINER_STATUS.ACTIVE,
  } = shared || {}

  const allowedStatus = Number(containerStatus) === CONTAINER_STATUS.ACTIVE
    || Number(containerStatus) === CONTAINER_STATUS.PENDING_PUTAWAY
  if (sourceType !== SOURCE_TYPE.CONTAINER_SPLIT
      || !allowedStatus
      || shared?.inboundTaskId != null) {
    throw new AppError('批量生成库存条码仅支持「同仓拆分 + 在库/待确认」场景', 500)
  }
  const sid = Number(sourceRefId)
  if (!Number.isFinite(sid) || sid <= 0) throw new AppError('批量生成库存条码必须关联有效来源单据', 400)
  await assertQtyPrecision(conn, list.map(q => ({ productId, qty: q, label: '每个库存条码数量' })))
  for (const q of list) {
    assertQtyScale(q, '库存条码数量')
    assertNonNegativeQty(q, `createContainersBatch productId=${productId}`)
  }

  const codes = await generateContainerCodes(conn, barcodePrefix, list.length)
  const detailRefType = sourceRefType || sourceType
  const rows = list.map((q, i) => [
    codes[i], containerType, productId, warehouseId, locationId,
    unit,
    q, q, containerStatus,
    detailRefType, sid, sourceRefNo, null, null, remark,
    sourceType,
  ])
  await conn.query(
    `INSERT INTO inventory_containers
       (barcode, container_type, product_id, warehouse_id, location_id,
        unit,
        initial_qty, remaining_qty, status,
        source_ref_type, source_ref_id, source_ref_no, inbound_task_id, inbound_task_item_id, remark,
        source_type)
     VALUES ?`,
    [rows],
  )
  // 不假定 `insertId + i`（自增步长 / 实例自增配置都可能不同）：回查一次并按条码映射，
  // 同时断言数量一致——批量仍只付一次回查。
  const [found] = await conn.query(
    'SELECT id, barcode FROM inventory_containers WHERE barcode IN (?) AND deleted_at IS NULL',
    [codes],
  )
  const byCode = new Map(found.map((r) => [String(r.barcode), Number(r.id)]))
  if (byCode.size !== codes.length) {
    throw new AppError(`批量生成库存条码回查数量不一致（预期 ${codes.length}，实际 ${byCode.size}）`, 500)
  }
  return list.map((q, i) => ({ containerId: byCode.get(String(codes[i])), barcode: codes[i], qty: q }))
}

/**
 * 批量版容器转移留痕（一次 `VALUES ?` 写入，避免逐条 INSERT）。
 *
 * 用于「一盒还原成多箱」这类可变批量：sourceContainerId 视角写一条「拆出」，
 * 每个 target 视角写一条「拆入」，`stockQty` 必须是**转移后的真实库存快照**
 * （此前单条版在还原路径传 0，会让库存日志的前后库存列失真）。
 */
async function logContainerSplitBatch(conn, {
  productId, warehouseId, stockQty,
  sourceContainerId, sourceBarcode, targets = [],
  operatorId = null, operatorName = null,
}) {
  if (!targets.length) return
  const { MOVE_TYPE } = require('./inventoryEngine')
  const { roundQty } = require('../utils/unitConversion')
  const values = []
  for (const t of targets) {
    const q = roundQty(t.qty)
    values.push([MOVE_TYPE.CONTAINER_SPLIT, 3, productId, warehouseId,
      q, stockQty, stockQty,
      'container_split', sourceContainerId,
      sourceContainerId, SOURCE_TYPE.CONTAINER_SPLIT, sourceContainerId,
      `拆出 ${q} 到 ${t.barcode}`,
      operatorId ?? 0, operatorName ?? '系统'])
    values.push([MOVE_TYPE.CONTAINER_SPLIT, 3, productId, warehouseId,
      q, stockQty, stockQty,
      'container_split', sourceContainerId,
      t.containerId, SOURCE_TYPE.CONTAINER_SPLIT, sourceContainerId,
      `自 ${sourceBarcode} 拆入 ${q}`,
      operatorId ?? 0, operatorName ?? '系统'])
  }
  await conn.query(
    `INSERT INTO inventory_logs
       (move_type, type, product_id, warehouse_id,
        quantity, before_qty, after_qty,
        ref_type, ref_id,
        container_id, log_source_type, log_source_ref_id,
        remark, operator_id, operator_name)
     VALUES ?`,
    [values],
  )
}

/**
 * 同仓容器拆分：从单一 ACTIVE 容器扣减数量，生成新散件盒（B 条码，继承库位与批次）
 *
 * @param {object} conn
 * @param {{ containerId: number, qty: number, remark?: string|null }} params
 * @returns {Promise<{ sourceContainerId: number, sourceBarcode: string, sourceRemainingAfter: number, newContainerId: number, newBarcode: string, newContainerKind: 'plastic_box', productId: number, warehouseId: number }>}
 */
async function splitContainer(conn, { containerId, qty, remark = null, targetContainerId = null, operatorId = null, operatorName = null }) {
  const { roundQty } = require('../utils/unitConversion')
  assertQtyScale(qty, '拆分数量')
  const cid = Number(containerId)
  const q = roundQty(qty)
  const tid = targetContainerId != null ? Number(targetContainerId) : null
  if (!Number.isSafeInteger(cid) || cid <= 0) throw new AppError('库存条码无效', 400)
  if (tid !== null && (!Number.isSafeInteger(tid) || tid <= 0)) throw new AppError('目标散件盒无效', 400)
  if (!Number.isFinite(q) || q <= 0) throw new AppError('拆分数量须为正数', 400)
  if (tid === cid) throw new AppError('来源与目标不能是同一个散件盒', 400, 'CONTAINER_SELF_MERGE_FORBIDDEN')

  // 加锁顺序（2026-09-18 审计 P1）：本引擎的全局约定是「先 lockStockDimension(商品,仓库) 再锁容器」
  // ——deductFromContainers 的注释与上架/出库/盘点路径都按此顺序。本函数原先直接 FOR UPDATE 容器，
  // 顺序与它们相反，构成 ABBA 死锁面（拆分持容器等汇总锁，上架持汇总锁等容器）。
  // 非锁定读只用于选锁；随后检查容器当前维度。
  const [[dim]] = await conn.query(
    'SELECT product_id, warehouse_id FROM inventory_containers WHERE id = ? AND deleted_at IS NULL',
    [cid],
  )
  if (!dim) throw new AppError('库存条码不存在', 404)
  await lockStockDimension(conn, dim.product_id, dim.warehouse_id)

  // 当需要并入已有目标散件盒时，按 id 升序一次锁定两行容器，彻底消除交叉并盒（A→B 与 B→A）的 AB-BA 死锁。
  let row = null
  let lockedTarget = null
  if (tid) {
    const sortedIds = [cid, tid].sort((a, b) => a - b)
    const [lockedRows] = await conn.query(
      `SELECT id, barcode, product_id, warehouse_id, location_id, remaining_qty, status,
              locked_by_task_id, unit,
              container_type, initial_qty
       FROM inventory_containers
       WHERE id IN (?, ?) AND deleted_at IS NULL
       ORDER BY id ASC
       FOR UPDATE`,
      sortedIds,
    )
    row = lockedRows.find(r => Number(r.id) === cid) || null
    const rawTarget = lockedRows.find(r => Number(r.id) === tid) || null
    lockedTarget = rawTarget && String(rawTarget.barcode || '').startsWith('B') ? rawTarget : null
  } else {
    const [[singleRow]] = await conn.query(
      `SELECT id, barcode, product_id, warehouse_id, location_id, remaining_qty, status,
              locked_by_task_id, unit,
              container_type, initial_qty
       FROM inventory_containers
       WHERE id = ? AND deleted_at IS NULL
       FOR UPDATE`,
      [cid],
    )
    row = singleRow || null
  }
  if (!row) throw new AppError('库存条码不存在', 404)
  if (Number(row.product_id) !== Number(dim.product_id) || Number(row.warehouse_id) !== Number(dim.warehouse_id)) {
    throw new AppError('库存条码所属商品或仓库已变化，请刷新后重试', 409)
  }
  // 原始精度已在入口校验；再按商品策略拒绝小数拆分。
  await assertQtyPrecision(conn, [{ productId: row.product_id, qty: q, label: '拆分数量' }, { productId: row.product_id, qty: row.remaining_qty, label: '来源条码实存数量' }])
  if (Number(row.status) !== CONTAINER_STATUS.ACTIVE) {
    throw new AppError('来源库存条码须为「在库」状态', 400)
  }
  // 个体容器（一件一码）不可拆分也不可并入散件盒（设计文档 13 §2.2）：它的条码就是这件货的
  // 唯一身份，一旦并入盒中（盒里混着若干件、盒码只标识盒子）或整件迁入新 B 盒，身份即丢失。
  // 个体数量为 1，正常本就走不到拆分；这里只是把边界钉死。
  if (isIndividualContainer(row)) {
    throw new AppError(
      `条码 ${row.barcode} 是单件库存条码（一件一码），不可拆分或并入散件盒——该条码就是这件货的唯一身份。`
      + `如需移动它，请整件扫本条码操作`,
      400,
      'INDIVIDUAL_CONTAINER_NO_SPLIT',
    )
  }
  // 已被拣货锁定的容器不可拆分：拆分必须发生在拣货之前（业务规则，2026-08-04 确认）。
  // 报错要说清「错在哪 + 正确顺序」——拣货扫码没有撤销路径（/scan-logs/undo 只写审计日志，
  // 不减 picked_qty 也不解锁），走到这一步已无法回头，只能取消整个任务，所以提示必须能让
  // 现场立刻明白下次该怎么做，而不是只丢一句「已被锁定」。
  if (row.locked_by_task_id != null) {
    const [[lockTask]] = await conn.query(
      'SELECT task_no FROM warehouse_tasks WHERE id = ?',
      [row.locked_by_task_id],
    )
    const taskLabel = lockTask?.task_no ? `拣货任务 ${lockTask.task_no} ` : `拣货任务 #${row.locked_by_task_id} `
    throw new AppError(
      `该库存条码已被${taskLabel}锁定，不可拆分。拆分必须在拣货之前完成：`
      + `拆出的货若要放回货架单独存放，请先拆分建散件盒、再拣货；`
      + `若散件盒只是拣货搬运用（货要送出仓库），无需拆分，直接扫本库存条码条码填数量即可`,
      409,
    )
  }
  const rem = Number(row.remaining_qty)
  if (q > rem) throw new AppError('拆分数量不能超过剩余数量', 400)

  // 转入已有散件盒（已在上方按 id 升序同批加锁）
  if (tid) {
    const target = lockedTarget
    if (!target) throw new AppError('目标散件盒不存在', 404)
    const targetStatus = Number(target.status)
    if (targetStatus !== CONTAINER_STATUS.ACTIVE
      && !(targetStatus === CONTAINER_STATUS.EMPTY && Number(target.remaining_qty) === 0)) {
      throw new AppError('目标散件盒状态异常', 400)
    }
    // 目标容器同样不能处于任务锁定中——源容器上面已挡（第 774 行），目标这里原本漏了。
    // 往被拣货任务锁定的盒子里并货，会让该任务的锁定量凭空增加，出库时按新数量多扣，
    // 且拣货闭合校验只比对容器 ID 集合、发现不了数量变化（审计 P1-2）。
    if (target.locked_by_task_id != null) {
      throw new AppError('目标散件盒已被拣货任务锁定，不可并入，请另选空盒', 409)
    }
    if (Number(target.product_id) !== Number(row.product_id)) {
      throw new AppError('目标散件盒绑定产品不匹配', 400)
    }
    if (Number(target.warehouse_id) !== Number(row.warehouse_id)) {
      throw new AppError('目标散件盒与来源库存条码不在同一仓库，不可合并', 400)
    }

    await assertQtyPrecision(conn, [{ productId: row.product_id, qty: target.remaining_qty, label: '目标散件盒实存数量' }])

    const newRem = roundQty(rem - q)
    const isWholeCaseSource = Number(row.container_type) === 1
    let remainderContainerId = null
    let remainderBarcode = null

    if (isWholeCaseSource && newRem > 0) {
      // 规则：普通整件部分转入后，旧整件条码立即失效（EMPTY，扫码无识别），余量生成全新 I 码待扫码确认。
      await conn.query(
        'UPDATE inventory_containers SET remaining_qty = 0, status = ? WHERE id = ?',
        [CONTAINER_STATUS.EMPTY, cid],
      )
      const remCreated = await createContainer(conn, {
        productId:       row.product_id,
        warehouseId:     row.warehouse_id,
        initialQty:      newRem,
        unit:            row.unit,
        sourceType:      SOURCE_TYPE.CONTAINER_SPLIT,
        sourceRefId:     cid,
        sourceRefType:   'container_split_remainder',
        remark:          remark || `自 ${row.barcode} 拆分余量`,
        barcodePrefix:   'I',
        containerType:   1,
        locationId:      row.location_id,
        containerStatus: CONTAINER_STATUS.PENDING_PUTAWAY,
      })
      await conn.query('UPDATE inventory_containers SET parent_id = ? WHERE id = ?', [cid, remCreated.containerId])
      remainderContainerId = remCreated.containerId
      remainderBarcode = remCreated.barcode
    } else {
      const newStatus = newRem === 0 ? CONTAINER_STATUS.EMPTY : CONTAINER_STATUS.ACTIVE
      await conn.query(
        'UPDATE inventory_containers SET remaining_qty = ?, status = ? WHERE id = ?',
        [newRem, newStatus, cid],
      )
    }

    const targetNewQty = roundQty(Number(target.remaining_qty) + q)
    await conn.query(
      'UPDATE inventory_containers SET remaining_qty = ?, status = 1 WHERE id = ?',
      [targetNewQty, tid],
    )

    const stockAfterMerge = await syncStockFromContainers(conn, row.product_id, row.warehouse_id)
    await logContainerSplit(conn, {
      productId: row.product_id, warehouseId: row.warehouse_id, qty: q, stockQty: stockAfterMerge,
      sourceContainerId: cid, sourceBarcode: row.barcode,
      targetContainerId: tid, targetBarcode: target.barcode,
      operatorId, operatorName,
    })

    return {
      sourceContainerId:   cid,
      sourceBarcode:         row.barcode,
      sourceRemainingAfter:  isWholeCaseSource ? 0 : newRem,
      remainderContainerId,
      remainderBarcode,
      remainderQty:          isWholeCaseSource ? newRem : 0,
      targetContainerId:     tid,
      targetBarcode:         target.barcode,
      targetQtyAfter:        targetNewQty,
      newContainerId:        tid,
      newBarcode:            target.barcode,
      newContainerKind:      'plastic_box',
      productId:             row.product_id,
      warehouseId:           row.warehouse_id,
      pendingConfirmContainers: remainderContainerId
        ? [{ containerId: remainderContainerId, barcode: remainderBarcode, qty: newRem, containerKind: 'inventory', isRemainder: true }]
        : [],
    }
  }

  // 创建新散件盒：若来源是普通整件 I 码，原旧条码立即失效（EMPTY），余量生成全新 I 码；
  // 所有新生成条码先落 PENDING_PUTAWAY(4) 待扫码确认后生效在库。
  const newRem = roundQty(rem - q)
  const isWholeCaseSource = Number(row.container_type) === 1
  let remainderContainerId = null
  let remainderBarcode = null

  if (isWholeCaseSource) {
    await conn.query(
      'UPDATE inventory_containers SET remaining_qty = 0, status = ? WHERE id = ?',
      [CONTAINER_STATUS.EMPTY, cid],
    )
  } else {
    const newStatus = newRem === 0 ? CONTAINER_STATUS.EMPTY : CONTAINER_STATUS.ACTIVE
    await conn.query(
      'UPDATE inventory_containers SET remaining_qty = ?, status = ? WHERE id = ?',
      [newRem, newStatus, cid],
    )
  }

  const { containerId: newId, barcode: newBc } = await createContainer(conn, {
    productId:       row.product_id,
    warehouseId:     row.warehouse_id,
    initialQty:      q,
    unit:            row.unit,
    sourceType:      SOURCE_TYPE.CONTAINER_SPLIT,
    sourceRefId:     cid,
    sourceRefType:   'container_split',
    remark:          remark || `自 ${row.barcode} 拆分`,
    barcodePrefix:   'B',
    containerType:   2,
    locationId:      row.location_id,
    containerStatus: CONTAINER_STATUS.PENDING_PUTAWAY,
  })
  await conn.query('UPDATE inventory_containers SET parent_id = ? WHERE id = ?', [cid, newId])

  if (isWholeCaseSource && newRem > 0) {
    const remCreated = await createContainer(conn, {
      productId:       row.product_id,
      warehouseId:     row.warehouse_id,
      initialQty:      newRem,
      unit:            row.unit,
      sourceType:      SOURCE_TYPE.CONTAINER_SPLIT,
      sourceRefId:     cid,
      sourceRefType:   'container_split_remainder',
      remark:          remark || `自 ${row.barcode} 拆分余量`,
      barcodePrefix:   'I',
      containerType:   1,
      locationId:      row.location_id,
      containerStatus: CONTAINER_STATUS.PENDING_PUTAWAY,
    })
    await conn.query('UPDATE inventory_containers SET parent_id = ? WHERE id = ?', [cid, remCreated.containerId])
    remainderContainerId = remCreated.containerId
    remainderBarcode = remCreated.barcode
  }

  const stockAfterSplit = await syncStockFromContainers(conn, row.product_id, row.warehouse_id)
  const splitTargets = [{ containerId: newId, barcode: newBc, qty: q }]
  if (remainderContainerId && remainderBarcode) {
    splitTargets.push({ containerId: remainderContainerId, barcode: remainderBarcode, qty: newRem })
  }
  await logContainerSplitBatch(conn, {
    productId: row.product_id, warehouseId: row.warehouse_id, stockQty: stockAfterSplit,
    sourceContainerId: cid, sourceBarcode: row.barcode,
    targets: splitTargets,
    operatorId, operatorName,
  })

  return {
    sourceContainerId:     cid,
    sourceBarcode:         row.barcode,
    sourceRemainingAfter:  isWholeCaseSource ? 0 : newRem,
    remainderContainerId,
    remainderBarcode,
    remainderQty:          isWholeCaseSource ? newRem : 0,
    newContainerId:        newId,
    newBarcode:            newBc,
    newContainerKind:      'plastic_box',
    productId:             row.product_id,
    warehouseId:           row.warehouse_id,
    pendingConfirmContainers: [
      { containerId: newId, barcode: newBc, qty: q, containerKind: 'plastic_box', isRemainder: false },
      ...(remainderContainerId && remainderBarcode
        ? [{ containerId: remainderContainerId, barcode: remainderBarcode, qty: newRem, containerKind: 'inventory', isRemainder: true }]
        : []),
    ],
  }
}

const SPLIT_CASES_MAX_BOXES = 100

/**
 * 同仓一大箱拆成多个小/中箱（I → 多个新 I，container_type = 1）：
 * 不依赖散件盒，支持等量拆（如 100 → 4×25）或自定义各箱数量（如 100 → 30/30/40），
 * 也支持部分拆出留余量在原箱。总库存守恒，锁序严格遵循 lockStockDimension → 容器 FOR UPDATE。
 */
async function splitContainerToCases(conn, { containerId, qtys, remark = null, operatorId = null, operatorName = null }) {
  const { roundQty } = require('../utils/unitConversion')
  const cid = Number(containerId)
  if (!Number.isSafeInteger(cid) || cid <= 0) throw new AppError('库存条码无效', 400)
  if (!Array.isArray(qtys) || !qtys.length) throw new AppError('请填写拆分后的各箱数量', 400)
  if (qtys.length > SPLIT_CASES_MAX_BOXES) throw new AppError(`单次拆箱最多生成 ${SPLIT_CASES_MAX_BOXES} 个小箱`, 400)
  const list = qtys.map((raw) => {
    assertQtyScale(raw, '拆箱数量')
    const q = roundQty(raw)
    if (!Number.isFinite(q) || q <= 0) throw new AppError('每箱数量须为正数', 400)
    return q
  })

  const [[dim]] = await conn.query(
    'SELECT product_id, warehouse_id FROM inventory_containers WHERE id = ? AND deleted_at IS NULL',
    [cid],
  )
  if (!dim) throw new AppError('库存条码不存在', 404)
  await lockStockDimension(conn, dim.product_id, dim.warehouse_id)

  const [[row]] = await conn.query(
    `SELECT id, barcode, product_id, warehouse_id, location_id, remaining_qty, status,
            locked_by_task_id, unit, container_type, initial_qty
     FROM inventory_containers
     WHERE id = ? AND deleted_at IS NULL
     FOR UPDATE`,
    [cid],
  )
  if (!row) throw new AppError('库存条码不存在', 404)
  if (Number(row.product_id) !== Number(dim.product_id) || Number(row.warehouse_id) !== Number(dim.warehouse_id)) {
    throw new AppError('库存条码所属商品或仓库已变化，请刷新后重试', 409)
  }
  if (Number(row.container_type) !== 1) {
    throw new AppError('拆成小箱仅支持扫描普通整件库存条码（散件盒请使用「盒还原整件」）', 400)
  }
  if (Number(row.status) !== CONTAINER_STATUS.ACTIVE) {
    throw new AppError('来源库存条码须为「在库」状态', 400)
  }
  if (isIndividualContainer(row)) {
    throw new AppError(
      `条码 ${row.barcode} 是单件库存条码（一件一码），不可拆分`,
      400,
      'INDIVIDUAL_CONTAINER_NO_SPLIT',
    )
  }
  if (row.locked_by_task_id != null) {
    throw new AppError('该库存条码已被拣货任务锁定，不可拆箱', 409)
  }
  await assertQtyPrecision(conn, [
    { productId: row.product_id, qty: row.remaining_qty, label: '来源条码实存数量' },
    ...list.map((q) => ({ productId: row.product_id, qty: q, label: '拆箱数量' })),
  ])

  const rem = roundQty(Number(row.remaining_qty))
  const total = roundQty(list.reduce((sum, q) => sum + q, 0))
  if (total > rem) {
    throw new AppError(`各箱合计 ${total} 超过原箱剩余数量 ${rem}`, 400)
  }
  if (total === rem && list.length === 1) {
    throw new AppError('单箱全量拆出与原箱一致，请拆成至少 2 箱或填写小于原箱余量的数量', 400)
  }

  // 规则：拆箱后原旧条码一律立即清空失效（EMPTY，扫码无识别）；若有余量则同步生成全新整件 I 码，
  // 全部新条码均落 PENDING_PUTAWAY(4) 待打印并逐码扫码确认后正式生效在库。
  const newRem = roundQty(rem - total)
  await conn.query(
    'UPDATE inventory_containers SET remaining_qty = 0, status = ? WHERE id = ?',
    [CONTAINER_STATUS.EMPTY, cid],
  )

  const allQtys = newRem > 0 ? [...list, newRem] : list
  const createdRaw = await createContainersBatch(conn, {
    shared: {
      productId:       row.product_id,
      warehouseId:     row.warehouse_id,
      unit:            row.unit,
      sourceType:      SOURCE_TYPE.CONTAINER_SPLIT,
      sourceRefType:   'container_split_cases',
      sourceRefId:     cid,
      remark:          remark || `自 ${row.barcode} 拆箱`,
      barcodePrefix:   'I',
      containerType:   1,
      locationId:      row.location_id,
      containerStatus: CONTAINER_STATUS.PENDING_PUTAWAY,
    },
    qtys: allQtys,
  })
  const created = createdRaw.map((c, idx) => ({
    ...c,
    isRemainder: newRem > 0 && idx === createdRaw.length - 1,
  }))
  const remainderContainer = newRem > 0 ? created[created.length - 1] : null
  const createdIds = created.map((c) => c.containerId)
  if (createdIds.length) {
    await conn.query('UPDATE inventory_containers SET parent_id = ? WHERE id IN (?)', [cid, createdIds])
  }

  const stockAfter = await syncStockFromContainers(conn, row.product_id, row.warehouse_id)
  await logContainerSplitBatch(conn, {
    productId: row.product_id,
    warehouseId: row.warehouse_id,
    stockQty: stockAfter,
    sourceContainerId: cid,
    sourceBarcode: row.barcode,
    targets: created,
    operatorId,
    operatorName,
  })

  return {
    sourceContainerId:    cid,
    sourceBarcode:        row.barcode,
    sourceRemainingAfter: 0,
    remainderQty:         newRem,
    remainderContainer,
    created,
    productId:            row.product_id,
    warehouseId:          row.warehouse_id,
  }
}

const MERGE_CASES_MAX_SOURCES = 50

/**
 * 同仓多箱合并整件（多个普通整件 I 码 → 1 个新整件 I 码，不依赖散件盒）：
 * - 全部来源必须同商品、同仓、在库（ACTIVE）、未锁定、非散件盒、非单件码（一件一码）；
 * - 锁序严格遵循 lockStockDimension(商品,仓库) → 来源容器按 id 升序 FOR UPDATE；
 * - 合并后原来源全部置 EMPTY(remaining_qty=0)，新整件 I 码继承首扫条码库位（或指定库位）并刷新缓存与批量流水。
 */
async function mergeContainersToCase(conn, {
  sourceContainerIds,
  locationId = null,
  remark = null,
  operatorId = null,
  operatorName = null,
}) {
  const { roundQty } = require('../utils/unitConversion')
  const { MOVE_TYPE } = require('./inventoryEngine')
  if (!Array.isArray(sourceContainerIds) || sourceContainerIds.length < 2) {
    throw new AppError('请至少扫描 2 个待合并的整件库存条码', 400)
  }
  if (sourceContainerIds.length > MERGE_CASES_MAX_SOURCES) {
    throw new AppError(`单次最多合并 ${MERGE_CASES_MAX_SOURCES} 箱`, 400)
  }
  const orderedIds = sourceContainerIds.map(Number)
  if (orderedIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new AppError('库存条码无效', 400)
  }
  const uniqueIds = [...new Set(orderedIds)]
  if (uniqueIds.length !== orderedIds.length) {
    throw new AppError('请勿重复扫描同一个库存条码', 400)
  }
  const sortedIds = [...uniqueIds].sort((a, b) => a - b)

  const [dims] = await conn.query(
    'SELECT id, product_id, warehouse_id FROM inventory_containers WHERE id IN (?) AND deleted_at IS NULL',
    [sortedIds],
  )
  if (dims.length !== sortedIds.length) throw new AppError('存在找不到的库存条码，请重新扫码', 404)
  const productId = Number(dims[0].product_id)
  const warehouseId = Number(dims[0].warehouse_id)
  if (dims.some((d) => Number(d.product_id) !== productId || Number(d.warehouse_id) !== warehouseId)) {
    throw new AppError('合并的库存条码必须属于同一商品且在同一仓库', 400)
  }

  await lockStockDimension(conn, productId, warehouseId)

  const [rows] = await conn.query(
    `SELECT id, barcode, product_id, warehouse_id, location_id, remaining_qty, status,
            locked_by_task_id, unit, container_type, initial_qty
     FROM inventory_containers
     WHERE id IN (?) AND deleted_at IS NULL
     ORDER BY id ASC
     FOR UPDATE`,
    [sortedIds],
  )
  if (rows.length !== sortedIds.length) throw new AppError('库存条码状态已变化，请刷新后重试', 409)

  const rowById = new Map(rows.map((r) => [Number(r.id), r]))
  const orderedRows = orderedIds.map((id) => rowById.get(id))
  for (const row of orderedRows) {
    if (Number(row.product_id) !== productId || Number(row.warehouse_id) !== warehouseId) {
      throw new AppError('库存条码所属商品或仓库已变化，请重新扫码', 409)
    }
    if (Number(row.container_type) !== 1) {
      throw new AppError('多箱合并仅支持普通整件库存条码，散件盒请使用「盒还原整件」', 400)
    }
    if (Number(row.status) !== CONTAINER_STATUS.ACTIVE || Number(row.remaining_qty) <= 0) {
      throw new AppError(`条码 ${row.barcode} 不是有余量的在库状态，无法合并`, 400)
    }
    if (isIndividualContainer(row)) {
      throw new AppError(`条码 ${row.barcode} 是单件库存条码（一件一码），不可合并`, 400, 'INDIVIDUAL_CONTAINER_NO_SPLIT')
    }
    if (row.locked_by_task_id != null) {
      throw new AppError(`条码 ${row.barcode} 已被拣货任务锁定，不可合并`, 409)
    }
  }

  await assertQtyPrecision(
    conn,
    orderedRows.map((row) => ({ productId, qty: row.remaining_qty, label: `来源条码 ${row.barcode} 数量` })),
  )

  let resolvedLocationId = orderedRows[0].location_id != null ? Number(orderedRows[0].location_id) : null
  if (locationId != null) {
    const [[loc]] = await conn.query(
      'SELECT id, warehouse_id FROM warehouse_locations WHERE id = ? AND status = 1 AND deleted_at IS NULL FOR SHARE',
      [locationId],
    )
    if (!loc) throw new AppError('目标库位不存在或已停用', 404)
    if (Number(loc.warehouse_id) !== warehouseId) throw new AppError('目标库位与合并商品不在同一仓库', 400)
    resolvedLocationId = Number(loc.id)
  }

  const totalQty = roundQty(orderedRows.reduce((sum, r) => sum + Number(r.remaining_qty), 0))
  const sourceBarcodes = orderedRows.map((r) => r.barcode)
  const primarySourceId = Number(orderedRows[0].id)

  await conn.query(
    'UPDATE inventory_containers SET remaining_qty = 0, status = ? WHERE id IN (?)',
    [CONTAINER_STATUS.EMPTY, sortedIds],
  )

  const created = await createContainer(conn, {
    productId,
    warehouseId,
    initialQty:      totalQty,
    unit:            orderedRows[0].unit,
    sourceType:      SOURCE_TYPE.CONTAINER_SPLIT,
    sourceRefType:   'container_merge_cases',
    sourceRefId:     primarySourceId,
    remark:          remark || `由 ${sourceBarcodes.join('、')} 合并`,
    barcodePrefix:   'I',
    containerType:   1,
    locationId:      resolvedLocationId,
    containerStatus: CONTAINER_STATUS.PENDING_PUTAWAY,
  })
  await conn.query('UPDATE inventory_containers SET parent_id = ? WHERE id = ?', [primarySourceId, created.containerId])

  const stockAfter = await syncStockFromContainers(conn, productId, warehouseId)
  const opId = operatorId ?? 0
  const opName = operatorName ?? '系统'
  const logRows = [
    ...orderedRows.map((row) => [
      MOVE_TYPE.CONTAINER_SPLIT, 3, productId, warehouseId,
      roundQty(Number(row.remaining_qty)), stockAfter, stockAfter,
      'container_merge', primarySourceId,
      Number(row.id), SOURCE_TYPE.CONTAINER_SPLIT, primarySourceId,
      `合并 ${roundQty(Number(row.remaining_qty))} 到 ${created.barcode}`,
      opId, opName,
    ]),
    [
      MOVE_TYPE.CONTAINER_SPLIT, 3, productId, warehouseId,
      totalQty, stockAfter, stockAfter,
      'container_merge', primarySourceId,
      created.containerId, SOURCE_TYPE.CONTAINER_SPLIT, primarySourceId,
      `由 ${sourceBarcodes.join('、')} 合并为 ${totalQty}`,
      opId, opName,
    ],
  ]
  if (logRows.length) {
    await conn.query(
      `INSERT INTO inventory_logs
         (move_type, type, product_id, warehouse_id,
          quantity, before_qty, after_qty,
          ref_type, ref_id,
          container_id, log_source_type, log_source_ref_id,
          remark, operator_id, operator_name)
       VALUES ?`,
      [logRows],
    )
  }

  return {
    newContainerId: Number(created.containerId),
    newBarcode:     created.barcode,
    totalQty,
    productId,
    warehouseId,
    locationId:     resolvedLocationId,
    sources:        orderedRows.map((row) => ({
      containerId: Number(row.id),
      barcode:     row.barcode,
      qty:         roundQty(Number(row.remaining_qty)),
    })),
  }
}

/**
 * 从「已锁定于某任务」的单一容器拆出待归还数量（改单减量专用）
 * 与 splitContainer 的区别：splitContainer 要求源容器必须是未锁定的 ACTIVE 容器
 * （面向普通拆分/转入场景）；本函数专门处理已锁定于任务的容器——拆出的部分继续
 * 锁定在同一任务下，直到 PDA 扫码确认归还库位（confirmContainerReturn）才真正解锁。
 * 若整只容器数量都要归还则无需拆分，直接把该容器整只登记为待归还。
 *
 * @param {object} conn
 * @param {object} params
 * @param {number} params.taskId
 * @param {number} params.containerId
 * @param {number} params.qty
 * @returns {{ containerId: number, barcode: string, qty: number, wholeContainer: boolean }}
 */
async function splitTaskLockedContainerForReturn(conn, { taskId, containerId, qty, dimension, operatorId = null, operatorName = null }) {
  const { roundQty } = require('../utils/unitConversion')
  assertQtyScale(qty, '拆分归还数量')
  const dim = dimension ?? (await conn.query(
    'SELECT product_id, warehouse_id FROM inventory_containers WHERE id = ? AND deleted_at IS NULL', [containerId],
  ))[0][0]
  if (!dim) throw new AppError('库存条码不存在', 404)
  await lockStockDimension(conn, dim.product_id, dim.warehouse_id)
  const [[row]] = await conn.query(
    `SELECT id, barcode, product_id, warehouse_id, location_id, remaining_qty, status,
            locked_by_task_id, unit, container_type
     FROM inventory_containers
     WHERE id = ? AND deleted_at IS NULL
     FOR UPDATE`,
    [containerId],
  )
  if (!row) throw new AppError('库存条码不存在', 404)
  if (Number(row.product_id) !== Number(dim.product_id) || Number(row.warehouse_id) !== Number(dim.warehouse_id)) {
    throw new AppError('库存条码所属商品或仓库已变化，请刷新后重试', 409)
  }
  if (Number(row.status) !== CONTAINER_STATUS.ACTIVE) throw new AppError('仅在库条码可拆分归还', 409)
  await assertQtyPrecision(conn, [{ productId: row.product_id, qty, label: '拆分归还数量' }, {productId: row.product_id, qty: row.remaining_qty, label: '来源条码实存数量'}])
  if (Number(row.locked_by_task_id) !== Number(taskId)) {
    throw new AppError('库存条码未锁定于该任务，无法拆分归还', 409)
  }
  const rem = roundQty(row.remaining_qty)
  const q = roundQty(qty)
  if (!Number.isFinite(q) || q <= 0 || q > rem) throw new AppError('拆分归还数量无效', 400)

  if (q === rem) {
    return { containerId: row.id, barcode: row.barcode, qty: rem, wholeContainer: true }
  }

  const newRem = roundQty(rem - q)
  const newStatus = newRem === 0 ? CONTAINER_STATUS.EMPTY : CONTAINER_STATUS.ACTIVE
  await conn.query(
    'UPDATE inventory_containers SET remaining_qty = ?, status = ? WHERE id = ?',
    [newRem, newStatus, row.id],
  )

  const { containerId: newId, barcode: newBc } = await createContainer(conn, {
    productId:       row.product_id,
    warehouseId:     row.warehouse_id,
    initialQty:      q,
    unit:            row.unit,
    sourceType:      SOURCE_TYPE.CONTAINER_SPLIT,
    sourceRefId:     row.id,
    sourceRefType:   'sale_order_adjustment_return',
    remark:          `改单归还拆分自 ${row.barcode}`,
    barcodePrefix:   'B',
    containerType:   2,
    locationId:      row.location_id,
    containerStatus: CONTAINER_STATUS.ACTIVE,
  })
  // 新容器继续锁定在原任务下，直到 PDA 确认归还库位才解锁，避免拆分瞬间"看起来"可用
  await conn.query(
    'UPDATE inventory_containers SET parent_id = ?, locked_by_task_id = ?, locked_at = NOW() WHERE id = ?',
    [row.id, taskId, newId],
  )

  // 改单归还拆分同样留痕。这里不调 syncStockFromContainers——两个容器的 remaining 之和不变，
  // 复用已锁定维度的当前余额，避免读到确认请求早于并发上架的快照。
  const [[stockRow]] = await conn.query(
    'SELECT quantity FROM inventory_stock WHERE product_id = ? AND warehouse_id = ? FOR UPDATE',
    [row.product_id, row.warehouse_id],
  )
  await logContainerSplit(conn, {
    productId: row.product_id, warehouseId: row.warehouse_id, qty: q,
    stockQty: stockRow ? Number(stockRow.quantity) : 0,
    sourceContainerId: row.id, sourceBarcode: row.barcode,
    targetContainerId: newId, targetBarcode: newBc,
    operatorId, operatorName,
  })

  return {
    containerId: newId,
    barcode: newBc,
    qty: q,
    wholeContainer: false,
    sourceBarcode: row.barcode,
    sourceContainerType: Number(row.container_type || 1),
    sourceRemainingAfter: newRem,
  }
}

/**
 * 单任务改单的 FIFO 归还。按原明细在每只容器上的有效 PICK 分配份额。
 * 一只容器的全部实拣都退回时，将原条码整只归位，实存数量保持原值。
 */
async function reserveTaskLockedContainersForReturn(conn, { taskId, itemId, productId, warehouseId, pickedQty, qty }) {
  const { roundQty } = require('../utils/unitConversion')
  assertQtyScale(qty, '待归还数量')
  await assertQtyPrecision(conn, [{ productId, qty, label: '待归还数量' }])
  let remaining = roundQty(qty)
  if (!(remaining > 0)) return []
  await lockStockDimension(conn, productId, warehouseId)
  const [containers] = await conn.query(
    `SELECT id, barcode, remaining_qty, warehouse_id FROM inventory_containers
     WHERE locked_by_task_id=? AND product_id=? AND deleted_at IS NULL AND status=?
     ORDER BY id FOR UPDATE`,
    [taskId, productId, CONTAINER_STATUS.ACTIVE],
  )
  const [scans] = await conn.query(
    `SELECT container_id, product_id, qty FROM scan_logs
     WHERE task_id=? AND item_id=? AND COALESCE(scan_purpose,1)=1 ORDER BY id FOR UPDATE`,
    [taskId, itemId],
  )
  const pickedByContainer = new Map(containers.map(c => [Number(c.id), 0]))
  let totalPicked = 0
  for (const scan of scans) {
    const id = Number(scan.container_id)
    if (!pickedByContainer.has(id) || Number(scan.product_id) !== Number(productId) || !(Number(scan.qty) > 0)) {
      throw new AppError('拣货记录与任务锁定条码不一致，无法分配归还数量', 409)
    }
    pickedByContainer.set(id, roundQty(pickedByContainer.get(id) + Number(scan.qty)))
    totalPicked = roundQty(totalPicked + Number(scan.qty))
  }
  if (totalPicked !== Number(pickedQty) || remaining > totalPicked) {
    throw new AppError('任务实拣记录与已拣或待归还数量不一致，请核实拣货记录', 409)
  }
  await assertQtyPrecision(conn, containers.flatMap(c => [
    { productId, qty: c.remaining_qty, label: '来源条码实存数量' },
    { productId, qty: pickedByContainer.get(Number(c.id)), label: '来源条码实拣数量' },
  ]))
  const returns = []
  for (const c of containers) {
    const id = Number(c.id)
    const picked = pickedByContainer.get(id)
    if (!picked || picked > Number(c.remaining_qty) || Number(c.warehouse_id) !== Number(warehouseId)) {
      throw new AppError('任务锁定条码与当前仓库或实拣数量不一致', 409)
    }
    if (remaining === 0) continue
    const take = Math.min(picked, remaining)
    const portion = take === picked
      ? { containerId: id, barcode: c.barcode, qty: take, wholeContainer: true }
      : await splitTaskLockedContainerForReturn(conn, {
        taskId, containerId: id, qty: take, dimension: { product_id: productId, warehouse_id: warehouseId },
      })
    returns.push({ ...portion, originalContainerId: id })
    remaining = roundQty(remaining - take)
  }
  return returns
}

/**
 * PDA 扫码确认归还：解锁指定容器（或其拆分出的部分），写入实际归还库位
 * （改单减量专用，由 warehouse-tasks.adjust.js 的 confirmContainerReturn 调用）
 *
 * @param {object} conn
 * @param {object} params
 * @param {number} params.containerId
 * @param {number} [params.targetLocationId]
 */
async function unlockAndRelocateContainer(conn, { containerId, targetLocationId = null }) {
  const sets = ['locked_by_task_id = NULL', 'locked_at = NULL']
  const params = []
  if (targetLocationId != null) {
    sets.push('location_id = ?')
    params.push(targetLocationId)
  }
  params.push(containerId)
  const [result] = await conn.query(
    `UPDATE inventory_containers SET ${sets.join(', ')} WHERE id = ?`,
    params,
  )
  if (result.affectedRows !== 1) throw new AppError('库存条码不存在', 404)
}

// 库存码允许英文字母大小写差异。排序规则还会把部分不同字符判为相同，
// 因此唯一键定位后和等待库存锁后，都要重新比对实际条码。
function sameSplitBarcode(stored, scanned) {
  const fold = value => value.replace(/[a-z]/g, c => c.toUpperCase())
  return typeof stored === 'string' && fold(stored) === fold(scanned)
}

async function inheritedSplitLocation(conn, row) {
  if (row.location_id == null) return null
  const [[loc]] = await conn.query(
    'SELECT id, code FROM warehouse_locations WHERE id=? AND warehouse_id=? AND deleted_at IS NULL FOR SHARE',
    [row.location_id, row.warehouse_id],
  )
  return loc ?? null
}

/**
 * 拆合/还原新条码扫码确认生效（PENDING_PUTAWAY(4) → ACTIVE(1)）。
 * 锁序严格遵循：lockStockDimension(商品,仓库) → 单容器 FOR UPDATE → 同步库存缓存。
 * 扫到已拆箱清空或已作废的旧条码时统一返回 404 BARCODE_UNRECOGNIZED。
 */
async function confirmSplitContainer(conn, {
  barcode,
  expectedContainer,
  expectedLocation,
  locationId = null,
  scopeWarehouseIds = null,
  pdaWarehouseId = null,
}) {
  const { assertInScope } = require('../utils/warehouseScope')
  const code = String(barcode || '').trim()
  if (!code) throw new AppError('请扫描新条码', 400)

  const [[dim]] = await conn.query(
    `SELECT id, barcode, product_id, warehouse_id, status, container_type, source_type
     FROM inventory_containers
     WHERE barcode = ? AND deleted_at IS NULL
     LIMIT 1`,
    [code],
  )
  if (!dim || !sameSplitBarcode(dim.barcode, code) || isInvalidatedOldContainer(dim)) {
    throw new AppError(UNRECOGNIZED_BARCODE_MESSAGE, 404, 'BARCODE_UNRECOGNIZED')
  }
  assertInScope(scopeWarehouseIds, dim.warehouse_id, '库存条码')
  if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(dim.warehouse_id)) {
    throw new AppError('该库存条码不属于当前PDA绑定仓库', 403)
  }

  const held = await lockStockDimension(conn, dim.product_id, dim.warehouse_id)

  const [[row]] = await conn.query(
    `SELECT id, barcode, product_id, warehouse_id, location_id, remaining_qty,
            status, container_type, source_type, source_ref_type, transfer_order_id, unit
     FROM inventory_containers
     WHERE id = ? AND deleted_at IS NULL
     FOR UPDATE`,
    [dim.id],
  )
  if (!row || !sameSplitBarcode(row.barcode, code) || isInvalidatedOldContainer(row)) {
    throw new AppError(UNRECOGNIZED_BARCODE_MESSAGE, 404, 'BARCODE_UNRECOGNIZED')
  }
  if (Number(row.product_id) !== Number(dim.product_id) || Number(row.warehouse_id) !== Number(dim.warehouse_id)) {
    throw new AppError('库存条码所属仓库已变化，请重新扫码', 409)
  }
  assertInScope(scopeWarehouseIds, row.warehouse_id, '库存条码')
  if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(row.warehouse_id)) {
    throw new AppError('该库存条码不属于当前PDA绑定仓库', 403)
  }

  // 先核账号和设备仓，再核清单中的实物。已生效条码可能已经拣货，重扫只核身份。
  const pending = Number(row.status) === CONTAINER_STATUS.PENDING_PUTAWAY
  if (expectedContainer && (expectedContainer.containerId !== Number(row.id)
    || (expectedContainer.productId != null && expectedContainer.productId !== Number(row.product_id))
    || (pending && expectedContainer.qty != null && expectedContainer.qty !== Number(row.remaining_qty)))) {
    throw new AppError('条码、商品或数量已变化，请刷新清单并重新核对实物', 409, 'SPLIT_CONTAINER_CHANGED')
  }

  let target = null
  if (expectedLocation && locationId == null) throw new AppError('请指定核对过的目标库位', 400)
  if (locationId != null) {
    const [[loc]] = await conn.query(
      'SELECT id, warehouse_id, code, barcode FROM warehouse_locations WHERE id = ? AND status = 1 AND deleted_at IS NULL FOR SHARE',
      [locationId],
    )
    if (!loc) throw new AppError('目标库位不存在或已停用', 404)
    if (Number(loc.warehouse_id) !== Number(row.warehouse_id)) {
      throw new AppError('目标库位与该条码不在同一仓库', 400)
    }
    if (expectedLocation && (expectedLocation.code !== loc.code
      || !(sameSplitBarcode(loc.code, expectedLocation.scan) || sameSplitBarcode(loc.barcode, expectedLocation.scan)))) {
      throw new AppError('目标库位或条码已变化，请重新扫描库位', 409, 'SPLIT_TARGET_CHANGED')
    }
    target = loc
  }

  if (Number(row.status) === CONTAINER_STATUS.ACTIVE) {
    if (row.source_type !== SOURCE_TYPE.CONTAINER_SPLIT) {
      throw new AppError('该条码已在库，不属于待确认的拆合新条码', 400, 'NOT_SPLIT_PENDING_CONTAINER')
    }
    const existing = await inheritedSplitLocation(conn, row)
    return {
      alreadyConfirmed: true,
      containerId: Number(row.id),
      barcode: row.barcode,
      qty: Number(row.remaining_qty),
      unit: row.unit,
      productId: Number(row.product_id),
      warehouseId: Number(row.warehouse_id),
      locationId: existing ? Number(existing.id) : null,
      locationCode: existing?.code ?? null,
    }
  }

  if (!pending) {
    throw new AppError(UNRECOGNIZED_BARCODE_MESSAGE, 404, 'BARCODE_UNRECOGNIZED')
  }
  if (row.transfer_order_id != null) {
    throw new AppError('该条码正在调拨在途，请前往「调拨入库」扫码上架确认', 400, 'TRANSFER_IN_TRANSIT_USE_SCAN_IN')
  }
  if (row.source_type !== SOURCE_TYPE.CONTAINER_SPLIT) {
    throw new AppError('该条码属于收货或退货待上架条码，请前往对应上架页面扫码确认', 400, 'NOT_SPLIT_PENDING_CONTAINER')
  }

  if (!(Number(row.remaining_qty) > 0)) {
    throw new AppError('新条码余量无效，请核对实物和拆合记录', 409, 'SPLIT_QUANTITY_INVALID')
  }
  await assertQtyPrecision(conn, [{ productId: row.product_id, qty: row.remaining_qty, label: '待确认新码数量' }])
  if (!target && row.location_id != null) {
    target = await inheritedSplitLocation(conn, row)
    if (!target) throw new AppError('原库位已失效，请核对实物并指定本仓有效库位', 409, 'SPLIT_LOCATION_CHANGED')
  }
  const resolvedLocationId = target ? Number(target.id) : null
  const [activation] = await conn.query(
    'UPDATE inventory_containers SET status = ?, location_id = ?, is_overdue = 0, putaway_flagged_overdue = 0, putaway_deadline_at = NULL WHERE id = ? AND status = ? AND deleted_at IS NULL',
    [CONTAINER_STATUS.ACTIVE, resolvedLocationId, row.id, CONTAINER_STATUS.PENDING_PUTAWAY],
  )
  if (activation.affectedRows !== 1) throw new AppError('新条码状态已变化，请刷新后重新扫码', 409)
  const stockAfter = await syncStockFromContainers(conn, row.product_id, row.warehouse_id, held)

  return {
    alreadyConfirmed: false,
    containerId: Number(row.id),
    barcode: row.barcode,
    qty: Number(row.remaining_qty),
    unit: row.unit,
    productId: Number(row.product_id),
    warehouseId: Number(row.warehouse_id),
    locationId: resolvedLocationId,
    locationCode: target?.code ?? null,
    stockAfter,
  }
}

module.exports = {
  isInvalidatedOldContainer,
  UNRECOGNIZED_BARCODE_MESSAGE,
  confirmSplitContainer,
  createContainer,
  createContainersBatch,
  lockStockDimension,
  lockStockDimensions,
  promotePendingContainerToActive,
  applyCountedContainers,
  deductFromContainers,
  deductFromSpecificContainers,
  deductSpecificGroups,
  deductFromTaskLockedContainers,
  syncStockFromContainers,
  readLockedContainerQuantity,
  getStockProjection,
  getStockProjections,
  getAvailableStockForDecision,
  transferContainers,
  adjustContainersForStockcheck,
  assertStockcheckLossSupported,
  adjustContainerStock,
  lockContainer,
  reserveTaskLockedContainersForReturn,
  splitTaskLockedContainerForReturn,
  unlockAndRelocateContainer,
  unlockContainersByTask,
  splitContainer,
  splitContainerToCases,
  mergeContainersToCase,
  extractFromPlasticBoxToTask,
  logContainerSplitBatch,
  CONTAINER_STATUS,
  SOURCE_TYPE,
}
