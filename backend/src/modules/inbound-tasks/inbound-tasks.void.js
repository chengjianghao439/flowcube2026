const { commitFulfillment } = require('../fulfillment/fulfillment.refresh')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { CONTAINER_STATUS, syncStockFromContainers, lockStockDimension, getStockProjection } = require('../../engine/containerEngine')
const { MOVE_TYPE, writeInventoryLog } = require('../../engine/inventoryEngine')
const { appendInboundEvent, assertPurchaseOrdersOpen } = require('./inbound-tasks.helpers')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { assertInScope, scopeFilter, effectiveWarehouseScope } = require('../../utils/warehouseScope')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { recomputePurchasePayable } = require('./inbound-tasks.settle')
const { findById } = require('./inbound-tasks.query')
const { voidPendingPrintJobsForContainers } = require('../print-jobs/print-jobs.service')
const { assertShortReceiptCanReopen } = require('./inbound-tasks.short-receipt')

/**
 * 撤回收货：把已收货（含已上架、已完成自动结算）的收货订单整单打回「待收货(1)」，
 * 反冲已上架容器造成的库存与已自动结算的应付，允许现场重新收货。
 *
 * 安全边界：只要该任务名下任何一个容器的 remaining_qty 与 initial_qty 不一致
 * （说明已经被后续拣货/拆分/调拨等动作动过），整单拒绝撤回——这些容器已经不是
 * "收货这件事本身"能单方面撤销的了，须走盘点处理实际差异。
 */
async function voidReceipt(taskId, operator, scopeWarehouseIds = null, { pdaWarehouseId = null } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const taskRow = await lockStatusRow(conn, {
      table: 'inbound_tasks',
      id: taskId,
      columns: 'id, task_no, status, audit_status, warehouse_id, closed_reason, void_requested_at',
      entityName: '收货订单',
    })
    assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '收货订单')
    if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(taskRow.warehouse_id)) {
      throw new AppError('当前 PDA 设备绑定仓库与收货任务仓库不一致，禁止跨仓执行撤回', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    if (!taskRow.void_requested_at) {
      throw new AppError('请先由 ERP 发起撤回收货申请，再由 PDA 逐箱核实执行', 409, 'INBOUND_VOID_REQUEST_REQUIRED')
    }
    const rule = assertStatusAction('inboundTask', 'voidReceipt', Number(taskRow.status))
    await assertPurchaseOrdersOpen(conn, taskId, '撤回收货')
    await assertShortReceiptCanReopen(conn, taskRow)

    // 已登记付款的收货单不得撤回（2026-09-26 一致性审查 · 任务 2 层 2）。
    // 本函数末尾会调 recomputePurchasePayable 按「剩余收货」全量重算该采购单应付（此处归零），
    // 但已登记的付款（payment_records.paid_amount 与 payment_entries 资金流水）不会回滚：
    // 账面会留下「已付 ¥X、应付 ¥0」的无主差额，而这笔钱在系统里没有任何撤销付款登记的入口，
    // 一旦放过就再也对不平。故在动容器之前显式拒绝，并指向真实可用的替代路径。
    // 只拦 paid_amount > 0：仅财务已确认(confirm_status>0)而尚未付款的，重算会自动打回待确认
    // （见 inbound-tasks.settle.js 的 confirm_status CASE），那是既有的、可恢复的设计，
    // 拦下来反而会锁死——因为同样没有「取消确认」的入口。
    const [paidRows] = await conn.query(
      `SELECT DISTINCT pr.order_no, pr.paid_amount
         FROM inbound_task_items iti
         JOIN payment_records pr ON pr.type = 1 AND pr.order_id = iti.purchase_order_id
        WHERE iti.task_id = ? AND pr.paid_amount > 0`,
      [taskId],
    )
    if (paidRows.length) {
      const paidTotal = paidRows.reduce((sum, r) => sum + Number(r.paid_amount), 0)
      const detail = paidRows
        .map(r => `${r.order_no} 已付 ¥${Number(r.paid_amount).toFixed(2)}`)
        .join('、')
      throw new AppError(
        `该收货单对应的应付已登记付款（${detail}），不能撤回收货：`
        + '撤回会把应付金额反冲，已付出的钱在账面上将失去对应的应付，而付款登记无法撤销。'
        + '如确需把货退回供应商，请改用采购退货单（冲减应付，多付部分与供应商对账）。',
        409,
        'INBOUND_TASK_PAYABLE_PAID',
        {
          paidTotal,
          orders: paidRows.map(r => ({ orderNo: r.order_no, paidAmount: Number(r.paid_amount) })),
        },
      )
    }

    // 已存在关联采购退货单（草稿/已确认/已执行）时，若撤回本任务会导致原采购行剩余已收量
    // 小于累计退货量，将造成「已退 > 已收」、应付归零而退货凭证仍冲减 2202 的三方撕裂。
    // 锁序：inbound_tasks(X) → purchase_returns(S)，退货流程不反向锁收货任务，无死锁风险。
    const [taskReceiveLines] = await conn.query(
      `SELECT purchase_order_id, purchase_item_id, product_id, COALESCE(SUM(received_qty), 0) AS received_qty
         FROM inbound_task_items
        WHERE task_id = ? AND purchase_order_id IS NOT NULL
        GROUP BY purchase_order_id, purchase_item_id, product_id`,
      [taskId],
    )
    const receivedPoIds = [...new Set(
      taskReceiveLines
        .filter(r => Math.round(Number(r.received_qty || 0) * 100) > 0)
        .map(r => Number(r.purchase_order_id))
        .filter(id => Number.isFinite(id) && id > 0),
    )]
    if (receivedPoIds.length) {
      const [activeReturnRows] = await conn.query(
        `SELECT pr.id AS return_id, pr.return_no, pr.purchase_order_id,
                pri.purchase_item_id, pri.product_id, pri.quantity
           FROM purchase_returns pr
           JOIN purchase_return_items pri ON pri.return_id = pr.id
          WHERE pr.purchase_order_id IN (?) AND pr.deleted_at IS NULL AND pr.status IN (1, 2, 3)
          FOR SHARE`,
        [receivedPoIds],
      )
      if (activeReturnRows.length) {
        const [otherReceiptRows] = await conn.query(
          `SELECT iti.purchase_order_id, iti.purchase_item_id, iti.product_id,
                  COALESCE(SUM(iti.received_qty), 0) AS other_received_qty
             FROM inbound_task_items iti
             JOIN inbound_tasks it ON it.id = iti.task_id
            WHERE iti.purchase_order_id IN (?) AND iti.task_id <> ?
              AND it.deleted_at IS NULL AND it.status <> 5
            GROUP BY iti.purchase_order_id, iti.purchase_item_id, iti.product_id`,
          [receivedPoIds, taskId],
        )
        const otherByItem = new Map()
        const otherByPoProduct = new Map()
        for (const r of otherReceiptRows) {
          const units = Math.round(Number(r.other_received_qty || 0) * 100)
          if (r.purchase_item_id != null) {
            const key = Number(r.purchase_item_id)
            otherByItem.set(key, (otherByItem.get(key) || 0) + units)
          }
          const prodKey = `${Number(r.purchase_order_id)}:${Number(r.product_id)}`
          otherByPoProduct.set(prodKey, (otherByPoProduct.get(prodKey) || 0) + units)
        }
        const returnedByItem = new Map()
        const returnedByPoProduct = new Map()
        const returnNosByItem = new Map()
        const returnNosByPoProduct = new Map()
        for (const r of activeReturnRows) {
          const units = Math.round(Number(r.quantity || 0) * 100)
          if (units <= 0) continue
          if (r.purchase_item_id != null) {
            const key = Number(r.purchase_item_id)
            returnedByItem.set(key, (returnedByItem.get(key) || 0) + units)
            if (!returnNosByItem.has(key)) returnNosByItem.set(key, new Set())
            returnNosByItem.get(key).add(r.return_no)
          }
          const prodKey = `${Number(r.purchase_order_id)}:${Number(r.product_id)}`
          returnedByPoProduct.set(prodKey, (returnedByPoProduct.get(prodKey) || 0) + units)
          if (!returnNosByPoProduct.has(prodKey)) returnNosByPoProduct.set(prodKey, new Set())
          returnNosByPoProduct.get(prodKey).add(r.return_no)
        }
        const conflictNos = new Set()
        for (const line of taskReceiveLines) {
          if (Math.round(Number(line.received_qty || 0) * 100) <= 0) continue
          if (line.purchase_item_id != null) {
            const itemKey = Number(line.purchase_item_id)
            const need = returnedByItem.get(itemKey) || 0
            if (need > 0 && (otherByItem.get(itemKey) || 0) < need) {
              for (const no of (returnNosByItem.get(itemKey) || [])) conflictNos.add(no)
            }
          }
          const prodKey = `${Number(line.purchase_order_id)}:${Number(line.product_id)}`
          const prodNeed = returnedByPoProduct.get(prodKey) || 0
          if (prodNeed > 0 && (otherByPoProduct.get(prodKey) || 0) < prodNeed) {
            for (const no of (returnNosByPoProduct.get(prodKey) || [])) conflictNos.add(no)
          }
        }
        if (conflictNos.size) {
          const returnNoList = [...conflictNos]
          throw new AppError(
            `关联采购单已存在依赖本批实收的采购退货单（${returnNoList.join('、')}），无法撤回收货：`
            + '撤回会导致采购单剩余已收数量小于退货数量，造成库存、应付和凭证对不平。'
            + '未执行的退货单请先取消后再撤回；已出库执行的退货单不能通过撤回收货反冲。',
            409,
            'INBOUND_TASK_HAS_PURCHASE_RETURNS',
            { returnNos: returnNoList },
          )
        }
      }
    }

    // 统一加锁顺序：先按 (product_id, warehouse_id) 升序对涉及维度取 inventory_stock 单行锁，
    // 再锁容器。撤回收货本质是「反向上架」（改容器状态后 syncStockFromContainers 汇总该维度
    // 全部 ACTIVE 容器），必须与 putaway 一样先取维度锁，否则两者对同一商品+仓库 ABBA 死锁
    // （void 持容器等汇总锁、putaway 持维度锁等容器锁）。见 containerEngine.lockStockDimension 注释。
    const [dimRows] = await conn.query(
      `SELECT DISTINCT product_id, warehouse_id
       FROM inventory_containers
       WHERE inbound_task_id = ? AND deleted_at IS NULL AND status IN (?, ?, ?)
       ORDER BY product_id ASC, warehouse_id ASC`,
      [taskId, CONTAINER_STATUS.ACTIVE, CONTAINER_STATUS.PENDING_PUTAWAY, CONTAINER_STATUS.EMPTY],
    )
    // 与 putaway 同序：先按 product_id 升序取商品 X 锁（用于撤回后重校 avg_cost），再锁库存维度
    const uniqueVoidProductIds = [...new Set(dimRows.map(d => Number(d.product_id)))].sort((a, b) => a - b)
    if (uniqueVoidProductIds.length) {
      await conn.query('SELECT id FROM product_items WHERE id IN (?) ORDER BY id FOR UPDATE', [uniqueVoidProductIds])
    }
    for (const d of dimRows) {
      await lockStockDimension(conn, d.product_id, d.warehouse_id)
    }

    const [containers] = await conn.query(
      `SELECT id, product_id, warehouse_id, remaining_qty, initial_qty, status, locked_by_task_id, transfer_order_id
       FROM inventory_containers
       WHERE inbound_task_id = ? AND deleted_at IS NULL AND status IN (?, ?, ?)
       FOR UPDATE`,
      [taskId, CONTAINER_STATUS.ACTIVE, CONTAINER_STATUS.PENDING_PUTAWAY, CONTAINER_STATUS.EMPTY],
    )
    // EMPTY 也纳入查询范围：已被后续销售/出库耗尽的容器同样属于"被后续动作碰过"，
    // 靠下面的 remaining_qty≠initial_qty 判断自然拦下，避免把已卖出的货当成从未收到过而误撤
    const locked = containers.filter(c => c.locked_by_task_id != null)
    if (locked.length) {
      throw new AppError(
        `存在 ${locked.length} 个库存条码正被其它仓库任务锁定拣货，无法撤回收货，请等待相关出库任务完成或取消后重试`,
        409,
      )
    }
    // 在途调拨必须单独拦截，不能只靠下面的数量比对：整箱调拨复用同一容器行
    // （transfer.service.js 的 scanOut 只改 warehouse_id / status / transfer_order_id），
    // remaining_qty 与 initial_qty 完全一致，locked_by_task_id 也为空——两道既有守卫
    // 全部放行。一旦被置 VOID：源仓已减、目的仓未入，货从账上静默消失且不留流水，
    // 调拨单还会因容器被作废而永久卡在「在途」（scanIn 校验 status=PENDING_PUTAWAY 失败）。
    // 2026-09-18 审计 P0-5 修复。
    const inTransit = containers.filter(c => c.transfer_order_id != null)
    if (inTransit.length) {
      throw new AppError(
        `存在 ${inTransit.length} 个库存条码正在调拨在途，无法撤回收货，请先在调拨单完成扫入或异常了结后重试`,
        409,
      )
    }
    // 容器已整箱调拨**完成**（scanIn 后 transfer_order_id 被清空、warehouse_id 改成调入仓）时，
    // 上面三道守卫会全部放行：同一容器行、remaining_qty 与 initial_qty 仍相等、无任务锁。
    // 而这一单此时已经不属于本仓库了——撤回会把**调入仓**的库存作废（还记成一次「撤回收货」），
    // 同时按「从未收货」反冲采购应付，调拨单却仍是已完成状态：货在调入仓账面消失、源仓应付也没了，
    // 账实从此对不上。跨仓越权也在同一处堵住：撤回只允许动作在任务所属仓库内的容器，
    // 否则持 A 仓范围的人可以作废 B 仓的库存。
    // 方案取「按容器当前仓库判定」而不是「另查调拨单状态」：前者是容器行的直接事实，
    // 不依赖调拨单表，也不会漏掉未来任何新的移仓路径。2026-09-26 一致性审查 · 任务 1。
    const movedAway = containers.filter(c => Number(c.warehouse_id) !== Number(taskRow.warehouse_id))
    if (movedAway.length) {
      const destWarehouses = [...new Set(movedAway.map(c => Number(c.warehouse_id)))]
      throw new AppError(
        `存在 ${movedAway.length} 个库存条码已调拨离开本仓库（现在仓库 #${destWarehouses.join('、#')}），不能撤回收货：`
        + '这些货已经通过调拨单进了别的仓库，撤回会把调入仓的库存一并作废并把采购应付按「从未收货」反冲，'
        + '而调拨单仍是已完成状态，账实会对不上。'
        + '如确需把货退回供应商，请改用采购退货单（冲减应付）；如需更正库存数量，请通过库存盘点处理实际差异。'
        + '本收货单不能再撤回——即使日后把这批货调回本仓也一样：这单已按调拨单在仓库之间进出过，撤回仍会被拒绝。',
        409,
        'INBOUND_TASK_CONTAINER_MOVED_AWAY',
        {
          containerCount: movedAway.length,
          destWarehouses,
          taskWarehouseId: Number(taskRow.warehouse_id),
        },
      )
    }
    // forceCloseInTransit把在途容器置VOID并清空transfer_order_id，仍须覆盖全部未删容器。
    // 曾调拨永久标记由真实scanOut/scanIn/异常了结事务置1；迁移285从在途、流水和执行事件补齐旧数据。
    // inventory_logs仍作兼容证据，但180天清理后永久事实不会消失。普通无调拨作废不被误伤。
    // 顺序仍是任务→库存维度→候选容器→其余容器当前共享读；补打只锁任务/容器，不反向请求维度。
    const [taskContainerRows] = await conn.query(
      'SELECT id, has_transfer_history FROM inventory_containers WHERE inbound_task_id = ? AND deleted_at IS NULL FOR SHARE',
      [taskId],
    )
    if (taskContainerRows.length) {
      const [transferLogs] = await conn.query(
        `SELECT container_id, ref_no
           FROM inventory_logs
          WHERE container_id IN (?) AND ref_type = 'transfer'
          FOR SHARE`,
        [taskContainerRows.map(r => Number(r.id))],
      )
      if (transferLogs.length || taskContainerRows.some(r => Number(r.has_transfer_history) === 1)) {
        const hitContainers = [...new Set([...transferLogs.map(r => Number(r.container_id)), ...taskContainerRows.filter(r => Number(r.has_transfer_history) === 1).map(r => Number(r.id))])]
        const orderNos = [...new Set(transferLogs.map(r => r.ref_no).filter(Boolean))]
        throw new AppError(
          `存在 ${hitContainers.length} 个库存条码已经参与过调拨${orderNos.length ? `（调拨单 ${orderNos.join('、')}）` : '（永久调拨事实）'}，不能撤回收货：`
          + '这些货已按调拨单在仓库之间进出过——无论是又被调回本仓，还是已在运输途中按异常了结核销——'
          + '撤回都会把它们当成「从未收货」作废、并把采购应付一并反冲，而调拨单不会回退，账实会对不上。'
          + '如确需把货退回供应商，请改用采购退货单（冲减应付）；如需更正库存数量，请通过库存盘点处理实际差异。'
          + '本收货单不能再撤回。',
          409,
          'INBOUND_TASK_CONTAINER_TRANSFERRED',
          {
            containerCount: hitContainers.length,
            transferOrderNos: orderNos,
            taskWarehouseId: Number(taskRow.warehouse_id),
          },
        )
      }
    }
    const touched = containers.filter(c => Number(c.remaining_qty) !== Number(c.initial_qty))
    if (touched.length) {
      throw new AppError(
        `存在 ${touched.length} 个库存条码已被后续拣货/拆分/移动，无法整单撤回收货，请通过库存盘点处理实际差异`,
        409,
      )
    }

    // 上架已把预计绑定兑现为现货预占；撤收不得移除这些预占的实物支撑。
    // 操作员先释放相关销售预占，或准备足够的其它现货后才可撤回。
    for (const d of dimRows) {
      const removed = containers.filter(c => Number(c.status) === CONTAINER_STATUS.ACTIVE
        && Number(c.product_id) === Number(d.product_id) && Number(c.warehouse_id) === Number(d.warehouse_id))
        .reduce((sum, c) => sum + Number(c.remaining_qty), 0)
      if (removed <= 0) continue
      const projection = await getStockProjection(conn, { productId: d.product_id, warehouseId: d.warehouse_id, lock: true })
      const [[binding]] = await conn.query(
        `SELECT COALESCE(SUM(qty),0) AS qty FROM sale_order_expected_bindings
         WHERE product_id=? AND warehouse_id=? AND released_at IS NULL FOR UPDATE`,
        [d.product_id, d.warehouse_id],
      )
      const physicalReserved = Math.max(0, projection.reserved - Number(binding.qty))
      if (projection.quantity - removed + 1e-6 < physicalReserved) {
        throw new AppError('已上架库存正在支撑销售预占，请先释放相关销售预占后再撤回收货', 409)
      }
    }

    // 核对全部待撤回容器（无论未上架 4 还是已上架 1）均已由 PDA 逐箱扫码核实
    if (containers.length) {
      const [verifiedRows] = await conn.query(
        'SELECT container_id FROM inbound_task_void_verifications WHERE task_id = ? FOR SHARE',
        [taskId],
      )
      const verifiedSet = new Set(verifiedRows.map(r => Number(r.container_id)))
      const unverified = containers.filter(c => !verifiedSet.has(Number(c.id)))
      if (unverified.length) {
        const sample = unverified.slice(0, 3).map(c => c.barcode || `#${c.id}`).join('、')
        throw new AppError(
          `还有 ${unverified.length} 个收货库存条码未在 PDA 逐箱核实（如 ${sample}），请全部扫码核实后再执行撤回`,
          409,
          'INBOUND_VOID_BOXES_UNVERIFIED',
        )
      }
    }

    for (const c of containers) {
      const wasActive = Number(c.status) === CONTAINER_STATUS.ACTIVE
      let beforeQty = null
      if (wasActive) {
        const [[stockRow]] = await conn.query(
          'SELECT quantity FROM inventory_stock WHERE product_id = ? AND warehouse_id = ?',
          [c.product_id, c.warehouse_id],
        )
        beforeQty = Number(stockRow?.quantity || 0)
      }
      await conn.query(
        `UPDATE inventory_containers SET status = ?, remaining_qty = 0, location_id = NULL WHERE id = ?`,
        [CONTAINER_STATUS.VOID, c.id],
      )
      if (wasActive) {
        const afterQty = await syncStockFromContainers(conn, c.product_id, c.warehouse_id)
        await writeInventoryLog(conn, {
          moveType: MOVE_TYPE.RECEIPT_VOID,
          type: 3,
          productId: c.product_id,
          warehouseId: c.warehouse_id,
          quantity: Number(c.remaining_qty),
          beforeQty,
          afterQty,
          refType: 'inbound_task',
          refId: taskId,
          refNo: taskRow.task_no,
          containerId: c.id,
          remark: `撤回收货 ${taskRow.task_no} 容器#${c.id}`,
          operatorId: operator?.userId || null,
          operatorName: operator?.realName || null,
        })
      }
    }

    // 容器作废后，终结其**尚未被领取**的打印任务：这些已入队的 PENDING 任务会被打印客户端
    // 照常领取（领取端 claimClientJobs 不校验业务对象状态），打出指向已作废容器（qty=0）的标签。
    // 只动 PENDING；PRINTING 不宣称可撤销——标签可能已经出纸，放回可领取只会造成重复打印。
    await voidPendingPrintJobsForContainers(conn, containers.map(c => c.id))

    // 撤回收货作废已上架 ACTIVE 容器后，按本单不含税采购单价反算重校 product_items.avg_cost
    const voidedActiveByProduct = new Map()
    // 核对全部待撤回容器（无论未上架 4 还是已上架 1）均已由 PDA 逐箱扫码核实
    if (containers.length) {
      const [verifiedRows] = await conn.query(
        'SELECT container_id FROM inbound_task_void_verifications WHERE task_id = ? FOR SHARE',
        [taskId],
      )
      const verifiedSet = new Set(verifiedRows.map(r => Number(r.container_id)))
      const unverified = containers.filter(c => !verifiedSet.has(Number(c.id)))
      if (unverified.length) {
        const sample = unverified.slice(0, 3).map(c => c.barcode || `#${c.id}`).join('、')
        throw new AppError(
          `还有 ${unverified.length} 个收货库存条码未在 PDA 逐箱核实（如 ${sample}），请全部扫码核实后再执行撤回`,
          409,
          'INBOUND_VOID_BOXES_UNVERIFIED',
        )
      }
    }

    for (const c of containers) {
      if (Number(c.status) !== CONTAINER_STATUS.ACTIVE) continue
      const pid = Number(c.product_id)
      voidedActiveByProduct.set(pid, (voidedActiveByProduct.get(pid) || 0) + Number(c.remaining_qty || 0))
    }
    if (voidedActiveByProduct.size) {
      const { calcNetPurchaseUnitCost, recalcAvgCostOnRemoval } = require('../../utils/costBasis')
      const [taskItemPrices] = await conn.query(
        `SELECT iti.product_id, iti.putaway_qty, poi.unit_price, po.tax_included, po.tax_rate
           FROM inbound_task_items iti
           JOIN purchase_order_items poi ON poi.id = iti.purchase_item_id
           JOIN purchase_orders po ON po.id = poi.order_id
          WHERE iti.task_id = ?`,
        [taskId],
      )
      const costAgg = new Map()
      for (const row of taskItemPrices) {
        const pid = Number(row.product_id)
        const q = Number(row.putaway_qty || 0)
        if (!(q > 0)) continue
        const netUnit = calcNetPurchaseUnitCost(row.unit_price, row.tax_included, row.tax_rate)
        const cur = costAgg.get(pid) || { qty: 0, val: 0 }
        cur.qty += q
        cur.val += q * netUnit
        costAgg.set(pid, cur)
      }
      for (const [pid, removedQty] of [...voidedActiveByProduct.entries()].sort((a, b) => a[0] - b[0])) {
        if (!(removedQty > 0)) continue
        const agg = costAgg.get(pid)
        // 0 元赠品上架时未压低 avg_cost，撤回同样跳过重算，避免拉高剩余库存均价
        if (!agg || !(agg.qty > 0) || !(agg.val > 0)) continue
        const [[prod]] = await conn.query('SELECT avg_cost, cost_price FROM product_items WHERE id = ?', [pid])
        if (!prod) continue
        const [[qtyRow]] = await conn.query(
          'SELECT COALESCE(SUM(remaining_qty), 0) AS globalQty FROM inventory_containers WHERE product_id = ? AND status = 1 AND deleted_at IS NULL',
          [pid],
        )
        const nextAvg = recalcAvgCostOnRemoval({
          totalQtyAfter: Number(qtyRow?.globalQty || 0),
          removedQty,
          currentAvgCost: Number(prod.avg_cost || 0) || Number(prod.cost_price || 0),
          removedUnitCost: agg.val / agg.qty,
        })
        await conn.query('UPDATE product_items SET avg_cost = ? WHERE id = ?', [nextAvg, pid])
      }
    }

    await conn.query(
      'UPDATE inbound_task_items SET received_qty = 0, putaway_qty = 0 WHERE task_id = ?',
      [taskId],
    )

    await compareAndSetStatus(conn, {
      table: 'inbound_tasks',
      id: taskId,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '收货订单',
      extraSet: {
        audit_status: 0,
        audited_at: null,
        audited_by: null,
        audited_by_name: null,
        closed_reason: null,
        void_requested_at: null,
        void_requested_by: null,
        void_requested_by_name: null,
        void_reason: null,
      },
    })
    await conn.query('DELETE FROM inbound_task_void_verifications WHERE task_id = ?', [taskId])
    // submitted_at 有意保留不重置：PDA 端只看 submitted_at 是否已设置就允许收货
    // （assertTaskCanReceive），不要求状态一定是 2；保留它可以让现场撤回后直接
    // 重新扫码收货，不用再回 ERP 点一次「提交到 PDA」。

    // 若该任务此前已把应付结算过（或部分结算），把涉及的采购单应付重新按剩余（此任务归零后）全量重算；
    // 若采购单因此不再满足全部收齐，且此前已被自动完成，需要退回「已提交(2)」，
    // 避免"已完成"的采购单底下还挂着一个被撤回重开的收货订单这种自相矛盾状态。
    const [poRows] = await conn.query(
      'SELECT DISTINCT purchase_order_id FROM inbound_task_items WHERE task_id = ?',
      [taskId],
    )
    for (const row of poRows) {
      const poId = Number(row.purchase_order_id)
      if (!Number.isFinite(poId) || poId <= 0) continue
      await recomputePurchasePayable(conn, poId)
      const [[po]] = await conn.query('SELECT status FROM purchase_orders WHERE id = ?', [poId])
      if (po && Number(po.status) === 3) {
        const reopenRule = assertStatusAction('purchase', 'reopen', Number(po.status))
        await compareAndSetStatus(conn, {
          table: 'purchase_orders',
          id: poId,
          fromStatus: reopenRule.from,
          toStatus: reopenRule.to,
          entityName: '采购单',
          extraSet: { closed_reason: null },
        })
      }
    }

    await appendInboundEvent(
      conn,
      taskId,
      'receipt_voided',
      '撤回收货',
      `收货订单 ${taskRow.task_no} 已整单撤回收货，恢复为待收货，可重新扫码收货`,
      operator,
      { containerCount: containers.length },
    )

    await commitFulfillment(conn, 'inbound', taskId)
    return findById(taskId, effectiveWarehouseScope(scopeWarehouseIds, pdaWarehouseId))
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * ERP 发起撤回收货申请（不动任何容器、库存与应付）：
 * 预跑收货撤回前置合规检查，并标记 void_requested_at 交由 PDA 逐箱核实执行。
 */
async function requestVoidReceipt(taskId, { reason = null } = {}, operator, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const taskRow = await lockStatusRow(conn, {
      table: 'inbound_tasks',
      id: taskId,
      columns: 'id, task_no, status, warehouse_id, closed_reason, void_requested_at',
      entityName: '收货订单',
    })
    assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '收货订单')
    assertStatusAction('inboundTask', 'voidReceipt', Number(taskRow.status))
    await assertPurchaseOrdersOpen(conn, taskId, '撤回收货')
    await assertShortReceiptCanReopen(conn, taskRow)

    const [paidRows] = await conn.query(
      `SELECT DISTINCT pr.order_no, pr.paid_amount
         FROM inbound_task_items iti
         JOIN payment_records pr ON pr.type = 1 AND pr.order_id = iti.purchase_order_id
        WHERE iti.task_id = ? AND pr.paid_amount > 0`,
      [taskId],
    )
    if (paidRows.length) {
      const paidTotal = paidRows.reduce((sum, r) => sum + Number(r.paid_amount), 0)
      const detail = paidRows
        .map(r => `${r.order_no} 已付 ¥${Number(r.paid_amount).toFixed(2)}`)
        .join('、')
      throw new AppError(
        `该收货单对应的应付已登记付款（${detail}），不能撤回收货：`
        + '撤回会把应付金额反冲，已付出的钱在账面上将失去对应的应付，而付款登记无法撤销。'
        + '如确需把货退回供应商，请改用采购退货单（冲减应付，多付部分与供应商对账）。',
        409,
        'INBOUND_TASK_PAYABLE_PAID',
        {
          paidTotal,
          orders: paidRows.map(r => ({ orderNo: r.order_no, paidAmount: Number(r.paid_amount) })),
        },
      )
    }

    const [containers] = await conn.query(
      `SELECT id, barcode, warehouse_id, status, initial_qty, remaining_qty, locked_by_task_id, transfer_order_id, has_transfer_history
         FROM inventory_containers
        WHERE inbound_task_id = ? AND deleted_at IS NULL
        ORDER BY id ASC
        FOR SHARE`,
      [taskId],
    )
    const activeOrPending = containers.filter(c => Number(c.status) !== CONTAINER_STATUS.VOID)
    if (activeOrPending.some(c => c.locked_by_task_id != null)) {
      throw new AppError('存在已被出库拣货任务锁定的库存条码，不能撤回收货', 409)
    }
    if (activeOrPending.some(c => c.transfer_order_id != null)) {
      throw new AppError('存在正在调拨在途的库存条码，不能撤回收货', 409)
    }
    const movedAway = activeOrPending.filter(c => Number(c.warehouse_id) !== Number(taskRow.warehouse_id))
    if (movedAway.length) {
      const destWarehouses = [...new Set(movedAway.map(c => Number(c.warehouse_id)))]
      throw new AppError(
        `存在 ${movedAway.length} 个库存条码已调拨离开本仓库（现在仓库 #${destWarehouses.join('、#')}），不能撤回收货：`
        + '这些货已经通过调拨单进了别的仓库，撤回会把调入仓的库存一并作废并把采购应付按「从未收货」反冲，'
        + '而调拨单仍是已完成状态，账实会对不上。'
        + '如确需把货退回供应商，请改用采购退货单（冲减应付）；如需更正库存数量，请通过库存盘点处理实际差异。'
        + '本收货单不能再撤回——即使日后把这批货调回本仓也一样：这单已按调拨单在仓库之间进出过，撤回仍会被拒绝。',
        409,
        'INBOUND_TASK_CONTAINER_MOVED_AWAY',
        {
          containerCount: movedAway.length,
          destWarehouses,
          taskWarehouseId: Number(taskRow.warehouse_id),
        },
      )
    }
    if (containers.length) {
      const [transferLogs] = await conn.query(
        `SELECT container_id, ref_no FROM inventory_logs WHERE container_id IN (?) AND ref_type = 'transfer' FOR SHARE`,
        [containers.map(c => Number(c.id))],
      )
      if (transferLogs.length || containers.some(c => Number(c.has_transfer_history) === 1)) {
        const hitContainers = [...new Set([
          ...transferLogs.map(r => Number(r.container_id)),
          ...containers.filter(r => Number(r.has_transfer_history) === 1).map(r => Number(r.id)),
        ])]
        const orderNos = [...new Set(transferLogs.map(r => r.ref_no).filter(Boolean))]
        throw new AppError(
          `存在 ${hitContainers.length} 个库存条码已经参与过调拨${orderNos.length ? `（调拨单 ${orderNos.join('、')}）` : '（永久调拨事实）'}，不能撤回收货：`
          + '这些货已按调拨单在仓库之间进出过——无论是又被调回本仓，还是已在运输途中按异常了结核销——'
          + '撤回都会把它们当成「从未收货」作废、并把采购应付一并反冲，而调拨单不会回退，账实会对不上。'
          + '如确需把货退回供应商，请改用采购退货单（冲减应付）；如需更正库存数量，请通过库存盘点处理实际差异。'
          + '本收货单不能再撤回。',
          409,
          'INBOUND_TASK_CONTAINER_TRANSFERRED',
          {
            containerCount: hitContainers.length,
            transferOrderNos: orderNos,
          },
        )
      }
    }
    if (activeOrPending.some(c => Number(c.remaining_qty) !== Number(c.initial_qty))) {
      throw new AppError('存在已被后续拣货/拆分/移动的库存条码，无法整单撤回收货', 409)
    }

    await conn.query(
      `UPDATE inbound_tasks
          SET void_requested_at = COALESCE(void_requested_at, NOW()),
              void_requested_by = ?,
              void_requested_by_name = ?,
              void_reason = ?
        WHERE id = ?`,
      [operator?.userId ?? null, operator?.realName ?? null, reason ? String(reason).trim().slice(0, 500) : null, taskId],
    )
    await appendInboundEvent(
      conn,
      taskId,
      'receipt_void_requested',
      '发起撤回收货申请',
      `已发起撤回收货申请，待仓库在 PDA 逐箱核实全部 ${activeOrPending.length} 个容器后执行${reason ? `（原因：${reason}）` : ''}`,
      operator,
      { containerCount: activeOrPending.length },
    )
    await conn.commit()
    return findById(taskId, scopeWarehouseIds)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function cancelVoidReceiptRequest(taskId, operator, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const taskRow = await lockStatusRow(conn, {
      table: 'inbound_tasks',
      id: taskId,
      columns: 'id, task_no, warehouse_id, void_requested_at',
      entityName: '收货订单',
    })
    assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '收货订单')
    if (!taskRow.void_requested_at) throw new AppError('该收货单当前没有待执行的撤回申请', 409)
    await conn.query(
      'UPDATE inbound_tasks SET void_requested_at = NULL, void_requested_by = NULL, void_requested_by_name = NULL, void_reason = NULL WHERE id = ?',
      [taskId],
    )
    await conn.query('DELETE FROM inbound_task_void_verifications WHERE task_id = ?', [taskId])
    await appendInboundEvent(conn, taskId, 'receipt_void_cancelled', '取消撤回收货申请', 'ERP 已取消该收货单的撤回申请', operator)
    await conn.commit()
    return findById(taskId, scopeWarehouseIds)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function listVoidPendingTasks(scopeWarehouseIds = null) {
  const scope = scopeFilter(scopeWarehouseIds, 'it.warehouse_id')
  const [tasks] = await pool.query(
    `SELECT it.id, it.task_no, it.status, it.warehouse_id, it.warehouse_name, it.supplier_name,
            it.void_requested_at, it.void_requested_by_name, it.void_reason, it.created_at
       FROM inbound_tasks it
      WHERE it.void_requested_at IS NOT NULL
        AND it.deleted_at IS NULL
        AND it.status IN (2, 3, 4)${scope.sql}
      ORDER BY it.void_requested_at ASC, it.id ASC`,
    scope.params,
  )
  const taskIds = tasks.map(t => Number(t.id))
  const containersByTask = new Map()
  const verifiedByTask = new Map()
  if (taskIds.length) {
    const [cRows] = await pool.query(
      `SELECT c.id, c.inbound_task_id, c.barcode, c.status, c.remaining_qty, c.unit,
              p.name AS product_name, p.code AS product_code, loc.code AS location_code
         FROM inventory_containers c
         LEFT JOIN product_items p ON p.id = c.product_id
         LEFT JOIN warehouse_locations loc ON loc.id = c.location_id
        WHERE c.inbound_task_id IN (?) AND c.status IN (1, 4) AND c.deleted_at IS NULL
        ORDER BY c.status DESC, c.id ASC`,
      [taskIds],
    )
    for (const c of cRows) {
      const tid = Number(c.inbound_task_id)
      const arr = containersByTask.get(tid) || []
      arr.push({
        containerId: Number(c.id),
        barcode: c.barcode,
        status: Number(c.status),
        isPutaway: Number(c.status) === 1,
        qty: Number(c.remaining_qty),
        unit: c.unit || '',
        productName: c.product_name || '',
        productCode: c.product_code || '',
        locationCode: c.location_code || null,
      })
      containersByTask.set(tid, arr)
    }
    const [vRows] = await pool.query(
      'SELECT task_id, container_id, barcode FROM inbound_task_void_verifications WHERE task_id IN (?) ORDER BY id ASC',
      [taskIds],
    )
    for (const v of vRows) {
      const tid = Number(v.task_id)
      const arr = verifiedByTask.get(tid) || []
      arr.push(Number(v.container_id))
      verifiedByTask.set(tid, arr)
    }
  }
  return tasks.map(t => {
    const tid = Number(t.id)
    const cList = containersByTask.get(tid) || []
    const verifiedIds = new Set(verifiedByTask.get(tid) || [])
    return {
      id: tid,
      taskNo: t.task_no,
      status: Number(t.status),
      warehouseId: Number(t.warehouse_id),
      warehouseName: t.warehouse_name || '',
      supplierName: t.supplier_name || '',
      voidRequestedAt: t.void_requested_at,
      voidRequestedByName: t.void_requested_by_name || null,
      voidReason: t.void_reason || null,
      totalContainers: cList.length,
      verifiedCount: cList.filter(c => verifiedIds.has(c.containerId)).length,
      containers: cList.map(c => ({ ...c, verified: verifiedIds.has(c.containerId) })),
    }
  })
}

async function verifyVoidContainer(taskId, { barcode }, operator, { scopeWarehouseIds = null, pdaWarehouseId = null, deviceId = null } = {}) {
  const clean = String(barcode || '').trim().toUpperCase()
  if (!clean) throw new AppError('请扫描待撤回的库存条码', 400)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const taskRow = await lockStatusRow(conn, {
      table: 'inbound_tasks',
      id: taskId,
      columns: 'id, task_no, status, warehouse_id, void_requested_at',
      entityName: '收货订单',
    })
    assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '收货订单')
    if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(taskRow.warehouse_id)) {
      throw new AppError('当前 PDA 设备绑定仓库与收货任务仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    if (!taskRow.void_requested_at) {
      throw new AppError('该收货单尚未由 ERP 发起撤回申请', 409, 'INBOUND_VOID_REQUEST_REQUIRED')
    }
    const [containers] = await conn.query(
      `SELECT c.id, c.barcode, c.status, loc.code AS location_code
         FROM inventory_containers c
         LEFT JOIN warehouse_locations loc ON loc.id = c.location_id
        WHERE c.inbound_task_id = ? AND c.status IN (1, 4) AND c.deleted_at IS NULL
        ORDER BY c.id ASC
        FOR SHARE`,
      [taskId],
    )
    const hit = containers.find(c => String(c.barcode || '').trim().toUpperCase() === clean)
    if (!hit) {
      throw new AppError(`条码 ${String(barcode || '').trim()} 不属于本收货单待撤回库存条码清单`, 400, 'INBOUND_VOID_BARCODE_MISMATCH')
    }
    await conn.query(
      `INSERT IGNORE INTO inbound_task_void_verifications
         (task_id, container_id, barcode, container_status, location_code, device_id, verified_by, verified_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [taskId, Number(hit.id), hit.barcode, Number(hit.status), hit.location_code || null, deviceId ?? null, operator?.userId ?? null, operator?.realName ?? null],
    )
    const [verifiedRows] = await conn.query(
      'SELECT container_id, barcode FROM inbound_task_void_verifications WHERE task_id = ? ORDER BY id ASC',
      [taskId],
    )
    const verifiedSet = new Set(verifiedRows.map(r => Number(r.container_id)))
    const verifiedCount = containers.filter(c => verifiedSet.has(Number(c.id))).length
    await conn.commit()
    return {
      taskId: Number(taskId),
      containerId: Number(hit.id),
      barcode: hit.barcode,
      verifiedCount,
      totalContainers: containers.length,
      allVerified: verifiedCount >= containers.length,
    }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  voidReceipt,
  requestVoidReceipt,
  cancelVoidReceiptRequest,
  listVoidPendingTasks,
  verifyVoidContainer,
}
