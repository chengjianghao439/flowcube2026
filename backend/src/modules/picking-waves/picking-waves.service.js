const { CURRENT_PACKAGE_LABEL_SQL } = require('../packages/package-label')
const { autoAssignAfterCommit } = require('../warehouse-tasks/warehouse-tasks.sorting-bin')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { WT_STATUS, WT_STATUS_ACTIVE } = require('../../constants/warehouseTaskStatus')
const {
  assertTaskPickScanClosure,
  readyToShipWithinTransaction,
  getPickingSaleId,
  lockPickingSales,
} = require('../warehouse-tasks/warehouse-tasks.service')
const { getInboundClosureThresholds } = require('../../utils/inboundThresholds')
const { buildPackagePrintSummary } = require('../../utils/printSummary')
const { normalizePagination } = require('../../utils/pagination')

/**
 * 按各任务明细汇总刷新波次行的 picked_qty（只读任务表，禁止反向写任务）
 */
async function refreshWavePickedFromTasks(exec, waveId) {
  const [waveTasks] = await exec.query('SELECT task_id FROM picking_wave_tasks WHERE wave_id = ?', [waveId])
  const taskIds = waveTasks.map(t => t.task_id)
  if (!taskIds.length) return

  const [rows] = await exec.query(
    `SELECT product_id, COALESCE(SUM(picked_qty), 0) AS sum_picked
     FROM warehouse_task_items WHERE task_id IN (?)
     GROUP BY product_id`,
    [taskIds],
  )
  const sumByProduct = Object.fromEntries(rows.map(r => [r.product_id, Number(r.sum_picked)]))

  const [waveItems] = await exec.query('SELECT id, product_id FROM picking_wave_items WHERE wave_id = ?', [waveId])
  for (const wi of waveItems) {
    const sp = sumByProduct[wi.product_id] ?? 0
    await exec.query('UPDATE picking_wave_items SET picked_qty = ? WHERE id = ?', [sp, wi.id])
  }
}

const WAVE_STATUS_CODE = {
  PENDING: 1,
  PICKING: 2,
  SORTING: 3,
  DONE: 4,
  CANCELLED: 5,
}

const WAVE_STATUS   = {
  [WAVE_STATUS_CODE.PENDING]: '待拣货',
  [WAVE_STATUS_CODE.PICKING]: '拣货中',
  [WAVE_STATUS_CODE.SORTING]: '待分拣',
  [WAVE_STATUS_CODE.DONE]: '已完成',
  [WAVE_STATUS_CODE.CANCELLED]: '已取消',
}
const WAVE_PRIORITY = { 1: '紧急', 2: '普通', 3: '低' }

const fmt = r => ({
  id:            r.id,
  waveNo:        r.wave_no,
  warehouseId:   r.warehouse_id,
  warehouseName: r.warehouse_name || null,
  status:        r.status,
  statusName:    WAVE_STATUS[r.status],
  priority:      r.priority || 2,
  priorityName:  WAVE_PRIORITY[r.priority] || '普通',
  taskCount:     r.task_count,
  operatorId:    r.operator_id,
  operatorName:  r.operator_name,
  remark:        r.remark,
  createdAt:     r.created_at,
  updatedAt:     r.updated_at,
})

const genWaveNo = conn => generateDailyCode(conn, 'W', 'picking_waves', 'wave_no')

async function lockWaveForTransition(conn, id) {
  const [[wave]] = await conn.query(
    'SELECT id, status, warehouse_id FROM picking_waves WHERE id = ? FOR UPDATE',
    [id],
  )
  if (!wave) throw new AppError('批次不存在', 404)
  return wave
}

async function casWaveStatus(conn, { id, fromStatus, toStatus, extraSet = '', extraParams = [] }) {
  const setExtra = extraSet ? `, ${extraSet}` : ''
  const [result] = await conn.query(
    `UPDATE picking_waves
     SET status = ?${setExtra}
     WHERE id = ? AND status = ?`,
    [toStatus, ...extraParams, id, fromStatus],
  )
  if (result.affectedRows !== 1) {
    throw new AppError('批次状态已变化，请刷新后重试', 409)
  }
}

// ── 列表查询 ──────────────────────────────────────────────────────────────────

async function findAll({ page = 1, pageSize = 20, keyword = '', status = null, warehouseId = null, startDate = '', endDate = '', scopeWarehouseIds = null }) {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const like = `%${keyword}%`
  const conds = ['w.wave_no LIKE ?']
  const params = [like]
  if (status)      { conds.push('w.status = ?');       params.push(status) }
  if (warehouseId) { conds.push('w.warehouse_id = ?'); params.push(warehouseId) }
  if (startDate)   { conds.push('w.created_at >= ?');  params.push(`${startDate} 00:00:00`) }
  if (endDate)     { conds.push('w.created_at <= ?');  params.push(`${endDate} 23:59:59`) }
  // 仓库数据权限（2026-08-21 审计 A.3 修复）：限仓用户只看到自己仓库的波次
  if (Array.isArray(scopeWarehouseIds)) {
    conds.push(scopeWarehouseIds.length ? 'w.warehouse_id IN (?)' : '1=0')
    if (scopeWarehouseIds.length) params.push(scopeWarehouseIds)
  }
  const where = conds.join(' AND ')

  const [rows] = await pool.query(
    `SELECT w.*, wh.name AS warehouse_name
     FROM picking_waves w
     LEFT JOIN inventory_warehouses wh ON wh.id = w.warehouse_id
     WHERE ${where}
     ORDER BY w.priority ASC, w.created_at DESC, w.id DESC
     LIMIT ? OFFSET ?`,
    [...params, ps, offset],
  )
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM picking_waves w WHERE ${where}`, params,
  )

  // 批量聚合（2026-08-22 性能）：此前逐行查 picking_wave_items 聚合（列表页 1+N），
  // 改为一次 IN 查询取回本页全部波次的 itemCount/totalQty/pickedQty。
  const waveIds = rows.map(r => r.id)
  const aggMap = new Map()
  if (waveIds.length) {
    const [aggRows] = await pool.query(
      `SELECT wave_id, COUNT(*) AS cnt, SUM(total_qty) AS totalQty, SUM(picked_qty) AS pickedQty
       FROM picking_wave_items WHERE wave_id IN (?) GROUP BY wave_id`,
      [waveIds],
    )
    for (const a of aggRows) {
      aggMap.set(Number(a.wave_id), {
        itemCount: Number(a.cnt),
        totalQty: Number(a.totalQty || 0),
        pickedQty: Number(a.pickedQty || 0),
      })
    }
  }

  const list = rows.map(r => ({
    ...fmt(r),
    ...(aggMap.get(Number(r.id)) || { itemCount: 0, totalQty: 0, pickedQty: 0 }),
  }))

  return { list, pagination: { page: currentPage, pageSize: ps, total } }
}

// ── 详情 ──────────────────────────────────────────────────────────────────────

async function findById(id, scopeWarehouseIds = null, { refreshProgress = true } = {}) {
  const [[row]] = await pool.query(
    `SELECT w.*, wh.name AS warehouse_name
     FROM picking_waves w
     LEFT JOIN inventory_warehouses wh ON wh.id = w.warehouse_id
     WHERE w.id = ?`,
    [id],
  )
  if (!row) throw new AppError('批次不存在', 404)
  // 单据级数据权限（2026-08-21 审计 A.3 修复）：限仓用户不能看他人仓库波次
  assertInScope(scopeWarehouseIds, row.warehouse_id, '波次')

  const wave = fmt(row)
  const inboundThresholds = await getInboundClosureThresholds()

  const [tasks] = await pool.query(
    `SELECT wt.wave_id, wt.task_id, wt.sale_order_id, wt.sale_order_no, wt.customer_name,
            t.status AS task_status, t.task_no
     FROM picking_wave_tasks wt
     LEFT JOIN warehouse_tasks t ON t.id = wt.task_id
     WHERE wt.wave_id = ?`,
    [id],
  )
  wave.tasks = tasks.map(t => ({
    taskId:       t.task_id,
    taskNo:       t.task_no,
    taskStatus:   t.task_status,
    saleOrderId:  t.sale_order_id,
    saleOrderNo:  t.sale_order_no,
    customerName: t.customer_name,
  }))

  const [items] = await pool.query(
    `SELECT pwi.*, p.article_number, p.spec, p.color
       FROM picking_wave_items pwi
       JOIN product_items p ON p.id = pwi.product_id
      WHERE pwi.wave_id = ? ORDER BY pwi.id ASC`, [id],
  )

  const [pickLinesRows] = await pool.query(
    `SELECT wt.task_id, wti.id AS item_id, wti.product_id, wti.required_qty, wti.picked_qty
     FROM picking_wave_tasks wt
     JOIN warehouse_task_items wti ON wti.task_id = wt.task_id
     WHERE wt.wave_id = ?
     ORDER BY wt.id ASC, wti.id ASC`,
    [id],
  )

  // 只读详情不再写回 picking_wave_items；活动波次按实时任务明细在内存汇总已拣数量。
  const livePickedByProduct = new Map()
  if (refreshProgress && Number(row.status) < 4) {
    for (const pl of pickLinesRows) {
      const pid = Number(pl.product_id)
      livePickedByProduct.set(pid, (livePickedByProduct.get(pid) || 0) + Number(pl.picked_qty || 0))
    }
  }

  wave.items = items.map(i => ({
    id:          i.id,
    productId:   i.product_id,
    productCode: i.product_code,
    productName: i.product_name,
    unit:        i.unit,
    articleNumber: i.article_number || null,
    spec:        i.spec || null,
    color:       i.color || null,
    totalQty:    Number(i.total_qty),
    pickedQty:   livePickedByProduct.has(Number(i.product_id))
      ? Math.round(livePickedByProduct.get(Number(i.product_id)) * 100) / 100
      : Number(i.picked_qty),
  }))
  wave.pickLines = pickLinesRows.map(r => ({
    taskId:      r.task_id,
    itemId:      r.item_id,
    productId:   r.product_id,
    requiredQty: Number(r.required_qty),
    pickedQty:   Number(r.picked_qty),
  }))

  const [packagePrintRows] = Number(wave.status) === WAVE_STATUS_CODE.CANCELLED
    ? [[]]
    : await pool.query(
      `SELECT
          p.id,
          p.barcode,
          j.id AS job_id,
          j.status,
          j.updated_at,
          j.error_message,
          pr.code AS printer_code,
          pr.name AS printer_name
       FROM picking_wave_tasks pwt
       INNER JOIN packages p ON p.warehouse_task_id = pwt.task_id AND p.status <> 3
       LEFT JOIN (
         SELECT j1.*
         FROM print_jobs j1
         INNER JOIN (
           SELECT ref_id, MAX(id) AS max_id
           FROM print_jobs
           WHERE ${CURRENT_PACKAGE_LABEL_SQL}
           GROUP BY ref_id
         ) latest ON latest.max_id = j1.id
       ) j ON j.ref_id = p.id AND j.ref_type = 'package'
       LEFT JOIN printers pr ON pr.id = j.printer_id
       WHERE pwt.wave_id = ?`,
      [id],
    )
  wave.printSummary = buildPackagePrintSummary(packagePrintRows, packagePrintRows.length, {
    timeoutMinutes: inboundThresholds.printTimeoutMinutes,
  })

  return wave
}

// ── 创建波次 ──────────────────────────────────────────────────────────────────

async function create({ taskIds, remark, priority = 2 }, scopeWarehouseIds = null) {
  if (!taskIds?.length || taskIds.length < 2) {
    throw new AppError('请选择至少 2 个任务创建批次', 400)
  }
  const normalizedTaskIds = taskIds.map(id => Number(id)).filter(id => Number.isFinite(id) && id > 0)
  const uniqueTaskIds = [...new Set(normalizedTaskIds)].sort((a, b) => a - b)
  if (uniqueTaskIds.length !== taskIds.length) {
    throw new AppError('批次任务不可重复选择', 400)
  }

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()

    // 查询并锁定选中的任务。按 id 排序加锁，避免并发创建波次时同一批任务重复绑定。
    const [tasks] = await conn.query(
      `SELECT t.*, wh.name AS warehouse_name
       FROM warehouse_tasks t
       LEFT JOIN inventory_warehouses wh ON wh.id = t.warehouse_id
       WHERE t.id IN (?) AND t.deleted_at IS NULL
       ORDER BY t.id ASC
       FOR UPDATE`,
      [uniqueTaskIds],
    )

    // 先验证每个已查到任务的仓库，再返回状态/绑定信息，避免越仓请求泄漏任务或波次编号。
    for (const task of tasks) assertInScope(scopeWarehouseIds, task.warehouse_id, '波次')

    if (tasks.length !== uniqueTaskIds.length) {
      throw new AppError('部分任务不存在', 400)
    }

    // 目标任务锁已串行化创建。首次一致性读在取得任务锁之后，
    // 这里无需再锁波次行，否则与持有波次锁后核对任务的入口形成反向等待。
    const [activeWaveRows] = await conn.query(
      `SELECT pwt.task_id, pw.wave_no, pw.status
       FROM picking_wave_tasks pwt
       INNER JOIN picking_waves pw ON pw.id = pwt.wave_id
       WHERE pwt.task_id IN (?) AND pw.status <> 5`,
      [uniqueTaskIds],
    )
    if (activeWaveRows.length) {
      const task = tasks.find(t => Number(t.id) === Number(activeWaveRows[0].task_id))
      throw new AppError(
        `任务 ${task?.task_no || activeWaveRows[0].task_id} 已在批次 ${activeWaveRows[0].wave_no} 中，不能重复创建批次`,
        409,
      )
    }

    // 校验：仅销售出库且处于备货中、无退回/改单挂起的任务可建批次
    const invalidType = tasks.find(t => t.task_type && t.task_type !== 'sale_out')
    if (invalidType) {
      throw new AppError(`任务 ${invalidType.task_no} 不是销售出库任务，无法创建批次`, 400)
    }
    const invalid = tasks.find(t => Number(t.status) !== WT_STATUS.PICKING)
    if (invalid) {
      throw new AppError(`任务 ${invalid.task_no} 状态不是"备货中"，无法创建批次`, 400)
    }
    const pendingHandoff = tasks.find(t => t.cancel_requested_at || t.adjustment_requested_at)
    if (pendingHandoff) {
      throw new AppError(`任务 ${pendingHandoff.task_no} 正在处理退回或改单确认，无法加入批次`, 409)
    }

    // 校验：所有任务必须同一仓库
    const whIds = [...new Set(tasks.map(t => t.warehouse_id))]
    if (whIds.length > 1) {
      throw new AppError('选中任务不属于同一仓库，无法创建批次', 400)
    }

    // 仓库数据权限（2026-08-21 审计 A.3 修复）：限仓用户不能用他人仓库的任务建波次
    assertInScope(scopeWarehouseIds, whIds[0], '波次')

    const warehouseId = whIds[0]
    const waveNo = await genWaveNo(conn)

    // 创建波次主记录
    const safePriority = [1, 2, 3].includes(priority) ? priority : 2
    const [result] = await conn.query(
      `INSERT INTO picking_waves (wave_no, warehouse_id, status, priority, task_count, remark)
       VALUES (?, ?, 1, ?, ?, ?)`,
      [waveNo, warehouseId, safePriority, tasks.length, remark || null],
    )
    const waveId = result.insertId

    // 批量写入波次任务关联
    if (tasks.length) {
      const waveTaskRows = tasks.map(t => [waveId, t.id, t.sale_order_id, t.sale_order_no, t.customer_name])
      await conn.query(
        `INSERT INTO picking_wave_tasks (wave_id, task_id, sale_order_id, sale_order_no, customer_name)
         VALUES ?`,
        [waveTaskRows],
      )
    }

    // 同商品主档可能改名，成员快照仍保留原值；按商品合计，使用最早明细的显示快照。
    // 波次行唯一键是 wave_id/product_id，不能按名称或编码再分组。
    const [allItems] = await conn.query(
      `SELECT i.product_id, i.product_code, i.product_name, i.unit, g.total_qty
       FROM (
         SELECT product_id, MIN(id) AS snapshot_item_id, SUM(required_qty) AS total_qty
         FROM warehouse_task_items
         WHERE task_id IN (?)
         GROUP BY product_id
       ) g
       JOIN warehouse_task_items i ON i.id = g.snapshot_item_id
       ORDER BY i.product_id ASC`,
      [uniqueTaskIds],
    )

    if (allItems.length) {
      const waveItemRows = allItems.map(item => [
        waveId, item.product_id, item.product_code, item.product_name, item.unit, item.total_qty, 0,
      ])
      await conn.query(
        `INSERT INTO picking_wave_items (wave_id, product_id, product_code, product_name, unit, total_qty, picked_qty)
         VALUES ?`,
        [waveItemRows],
      )
    }

    await conn.commit()
    return { waveId, waveNo }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// ── 开始拣货（1 → 2）──────────────────────────────────────────────────────────

async function startPicking(id, { userId, userName }, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const wave = await lockWaveForTransition(conn, id)
    assertInScope(scopeWarehouseIds, wave.warehouse_id, '波次')
    if (Number(wave.status) !== WAVE_STATUS_CODE.PENDING) {
      throw new AppError('只有"待拣货"状态可以开始拣货', 409)
    }
    await casWaveStatus(conn, {
      id,
      fromStatus: WAVE_STATUS_CODE.PENDING,
      toStatus: WAVE_STATUS_CODE.PICKING,
      extraSet: 'operator_id = ?, operator_name = ?',
      extraParams: [userId, userName],
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// ── 完成拣货（2 → 3 待分拣）────────────────────────────────────────────────────

async function finishPicking(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const wave = await lockWaveForTransition(conn, id)
    assertInScope(scopeWarehouseIds, wave.warehouse_id, '波次')
    if (Number(wave.status) !== WAVE_STATUS_CODE.PICKING) {
      throw new AppError('只有"拣货中"状态可以完成拣货', 409)
    }
    const [waveTasks] = await conn.query(
      `SELECT wt.id AS task_id, wt.status
       FROM picking_wave_tasks pwt
       JOIN warehouse_tasks wt ON wt.id = pwt.task_id
       WHERE pwt.wave_id = ? ORDER BY wt.id ASC FOR UPDATE`,
      [id],
    )
    await refreshWavePickedFromTasks(conn, id)
    for (const t of waveTasks) {
      // 同 finish()：成员任务可能已被单独取消，跳过已终结的，不阻塞其余任务的拣货完成判定。
      if (!WT_STATUS_ACTIVE.includes(Number(t.status))) continue
      await assertTaskPickScanClosure(conn, t.task_id)
    }
    await casWaveStatus(conn, {
      id,
      fromStatus: WAVE_STATUS_CODE.PICKING,
      toStatus: WAVE_STATUS_CODE.SORTING,
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// ── 完成分拣（3 → 4 已完成）─ 将已拣数量回写到各任务 ──────────────────────────

async function finish(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  let queueWarehouse
  try {
    // 事务前读取成员归属。锁住波次、销售单和任务以后，再按当前行复核。
    const [members] = await conn.query(
      `SELECT wt.id AS task_id, wt.task_type, wt.sale_order_id, wt.warehouse_id
       FROM picking_wave_tasks pwt JOIN warehouse_tasks wt ON wt.id = pwt.task_id
       WHERE pwt.wave_id = ?`,
      [id],
    )
    await conn.beginTransaction()
    const wave = await lockWaveForTransition(conn, id)
    assertInScope(scopeWarehouseIds, wave.warehouse_id, '波次')
    if (Number(wave.status) !== WAVE_STATUS_CODE.SORTING) {
      throw new AppError('只有「待分拣」状态可以完成批次', 409)
    }
    for (const member of members) {
      if (Number(member.warehouse_id) !== Number(wave.warehouse_id)) {
        throw new AppError('批次成员仓库已变化，请刷新后核对', 409, 'PICKING_WAVE_MEMBER_CHANGED')
      }
    }
    const salesByTask = new Map(members.map(member => [Number(member.task_id), getPickingSaleId(member)]))
    await lockPickingSales(conn, [...salesByTask.values()])
    const [waveTasks] = await conn.query(
      `SELECT wt.id AS task_id, wt.task_type, wt.sale_order_id, wt.warehouse_id,
              wt.status, wt.cancel_requested_at, wt.adjustment_requested_at
       FROM picking_wave_tasks pwt
       JOIN warehouse_tasks wt ON wt.id = pwt.task_id
       WHERE pwt.wave_id = ? ORDER BY wt.id ASC FOR UPDATE`,
      [id],
    )
    if (waveTasks.length !== salesByTask.size || waveTasks.some(t =>
      Number(t.warehouse_id) !== Number(wave.warehouse_id) || salesByTask.get(Number(t.task_id)) !== getPickingSaleId(t))) {
      throw new AppError('批次成员或销售单已变化，请刷新后核对', 409, 'PICKING_WAVE_MEMBER_CHANGED')
    }
    await refreshWavePickedFromTasks(conn, id)
    for (const t of waveTasks) {
      // 成员任务可能已经脱离波次被单独取消（/warehouse-tasks/:id/cancel 不会通知所属波次），
      // 此时它不再是 WT_STATUS_ACTIVE，强行推进会因非法状态迁移抛异常，导致整个波次永久卡在
      // 待分拣、无法完成也无法取消。跳过已终结的成员任务，不阻塞其余仍在进行中的任务。
      const taskStatus = Number(t.status)
      if (!WT_STATUS_ACTIVE.includes(taskStatus)) continue
      // 已推进的活动成员仍可能等待实物归还/改单确认，保留单任务拣货完成的相同守卫。
      if (t.cancel_requested_at) {
        throw new AppError('该任务正在拣货退回中，不可继续拣货', 409)
      }
      if (t.adjustment_requested_at) {
        throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
      }
      // 单任务/PDA 入口可以先完成拣货；已进入分拣或后续阶段的成员无需再次推进。
      // 波次只把仍在拣货的任务交接到待分拣，不能令已推进成员倒退或卡住整批。
      if ([WT_STATUS.SORTING, WT_STATUS.CHECKING, WT_STATUS.PACKING, WT_STATUS.SHIPPING].includes(taskStatus)) continue
      const taskId = Number(t.task_id)
      await readyToShipWithinTransaction(conn, taskId, {
        lockedSaleId: salesByTask.get(taskId), scopeWarehouseIds,
        onSorting: warehouseId => { queueWarehouse = warehouseId },
      })
    }

    await casWaveStatus(conn, {
      id,
      fromStatus: WAVE_STATUS_CODE.SORTING,
      toStatus: WAVE_STATUS_CODE.DONE,
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
  if (queueWarehouse) await autoAssignAfterCommit([queueWarehouse], 'auto_after_wave_done')
}

// ── 取消波次 ──────────────────────────────────────────────────────────────────

async function cancel(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    // 事务前预读成员归属，保证加锁顺序与 finish() 一致：波次 → 销售单 → 成员任务(按 id 升序)
    const [members] = await conn.query(
      `SELECT wt.id AS task_id, wt.task_type, wt.sale_order_id
       FROM picking_wave_tasks pwt
       JOIN warehouse_tasks wt ON wt.id = pwt.task_id
       WHERE pwt.wave_id = ?`,
      [id],
    )
    await conn.beginTransaction()
    const wave = await lockWaveForTransition(conn, id)
    assertInScope(scopeWarehouseIds, wave.warehouse_id, '波次')
    const currentStatus = Number(wave.status)
    if (currentStatus === WAVE_STATUS_CODE.DONE || currentStatus === WAVE_STATUS_CODE.CANCELLED) {
      throw new AppError('批次已完成或已取消', 409)
    }
    await lockPickingSales(conn, members.map(m => getPickingSaleId(m)))
    const [waveTasks] = await conn.query(
      `SELECT wt.id, wt.task_no, wt.status
       FROM picking_wave_tasks pwt
       JOIN warehouse_tasks wt ON wt.id = pwt.task_id
       WHERE pwt.wave_id = ?
       ORDER BY wt.id ASC
       FOR UPDATE`,
      [id],
    )
    const progressed = waveTasks.find(t => [WT_STATUS.CHECKING, WT_STATUS.PACKING, WT_STATUS.SHIPPING, WT_STATUS.SHIPPED].includes(Number(t.status)))
    if (progressed) {
      throw new AppError(`任务 ${progressed.task_no} 已进入复核/打包/出库阶段，无法取消批次`, 409, 'PICKING_WAVE_MEMBER_PROGRESSED')
    }
    // 取消批次只解散批次编组（picking_waves.status → 5），不取消成员销售出库任务：
    // 销售出库任务的取消由销售订单统一驱动（直接调 cancelWarehouseTask 会恒抛 409 SALE_ORDER_CANCEL_REQUIRED）。
    // 解散后成员任务保留原备货/分拣状态，可单独继续执行或重新编入新批次（create 只校验 pw.status <> 5）。
    await casWaveStatus(conn, {
      id,
      fromStatus: currentStatus,
      toStatus: WAVE_STATUS_CODE.CANCELLED,
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  findAll,
  findById,
  create,
  startPicking,
  finishPicking,
  finish,
  cancel,
}
