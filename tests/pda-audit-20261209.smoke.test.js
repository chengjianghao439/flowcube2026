'use strict'

/**
 * 2026-12-09 PDA 全页面审查报告后端专项回归（隔离 MySQL 8 测试库）：
 * - 问题 01：收货任务 submittedOnly 服务端过滤与分页总数（草稿不挤出已下发单，ERP 默认仍见草稿）
 * - 问题 02：散件盒低水位/空盒补盒查询修复（不再引用不存在列 barcode_confirmed，含余量=5 边界与空盒）
 * - 问题 03：全仓待确认拆合新条码分页返回 total，且最早（第 201+ 个）有效新码可直接扫码确认生效
 * - 问题 04：按订单拣货任务池分页、总数与稳定排序（同秒同优先级无重复/漏单，与 SKU 汇总对齐）
 * - 问题 05：打包列表 findAll 与待出库退货列表 listReturnOutPending 返回真实 unitTotals 单位汇总
 *
 * 严格自洁：所有合成夹具均在 finally 中逆序清理。
 */
const assert = require('node:assert/strict')
const test = require('node:test')

assert.equal(process.env.NODE_ENV, 'test', '必须在 NODE_ENV=test 下运行')
assert.ok(['127.0.0.1', 'localhost'].includes(process.env.DB_HOST), `仅允许回环测试库，实际 DB_HOST=${process.env.DB_HOST}`)
assert.match(String(process.env.DB_NAME || ''), /^flowcube_(?:.*_)?test$/, `仅允许 flowcube_*test 测试库，实际 DB_NAME=${process.env.DB_NAME}`)

const { pool } = require('../backend/src/config/db')
const inboundQuery = require('../backend/src/modules/inbound-tasks/inbound-tasks.query')
const plasticBoxSvc = require('../backend/src/modules/plastic-boxes/plastic-boxes.service')
const splitSvc = require('../backend/src/modules/inventory/inventory.split')
const wtQuery = require('../backend/src/modules/warehouse-tasks/warehouse-tasks.query')

const tag = `PA${Date.now().toString().slice(-6)}`

test('PDA 审查 2026-12-09 P1 与单位汇总后端回归', async () => {
  let whId = null
  let locId = null
  let productId = null
  const createdInboundIds = []
  const createdContainerIds = []
  const createdTaskIds = []

  try {
    const [whRes] = await pool.query(
      'INSERT INTO inventory_warehouses (code, name, address) VALUES (?, ?, ?)',
      [`WH-${tag}`, `审查回归仓-${tag}`, '测试地址'],
    )
    whId = Number(whRes.insertId)

    const [locRes] = await pool.query(
      'INSERT INTO warehouse_locations (warehouse_id, code, name, status) VALUES (?, ?, ?, 1)',
      [whId, `LOC-${tag}`, '测试库位'],
    )
    locId = Number(locRes.insertId)

    const [prodRes] = await pool.query(
      'INSERT INTO product_items (code, name, unit, allow_decimal_qty, is_active) VALUES (?, ?, ?, 1, 1)',
      [`P-${tag}`, `审查导轨-${tag}`, '米'],
    )
    productId = Number(prodRes.insertId)

    // ── 问题 01：201 张较早的已下发收货单 + 250 张较新的草稿 ──────────────────
    const submittedRows = []
    for (let i = 1; i <= 201; i++) {
      submittedRows.push([
        `IN-${tag}-S${String(i).padStart(3, '0')}`,
        whId,
        `审查回归仓-${tag}`,
        1,
        '2026-12-01 10:00:00',
        '2026-12-01 10:00:00',
      ])
    }
    const [subRes] = await pool.query(
      'INSERT INTO inbound_tasks (task_no, warehouse_id, warehouse_name, status, submitted_at, created_at) VALUES ?',
      [submittedRows],
    )
    for (let i = 0; i < 201; i++) createdInboundIds.push(Number(subRes.insertId) + i)

    const draftRows = []
    for (let i = 1; i <= 250; i++) {
      draftRows.push([
        `IN-${tag}-D${String(i).padStart(3, '0')}`,
        whId,
        `审查回归仓-${tag}`,
        1,
        null,
        '2026-12-09 10:00:00',
      ])
    }
    const [drfRes] = await pool.query(
      'INSERT INTO inbound_tasks (task_no, warehouse_id, warehouse_name, status, submitted_at, created_at) VALUES ?',
      [draftRows],
    )
    for (let i = 0; i < 250; i++) createdInboundIds.push(Number(drfRes.insertId) + i)

    const p1 = await inboundQuery.findAll({
      page: 1, pageSize: 100, status: [1, 2], submittedOnly: true, scopeWarehouseIds: [whId],
    })
    assert.equal(p1.pagination.total, 201, 'submittedOnly=true 总数必须精准为 201')
    assert.equal(p1.list.length, 100)
    assert.ok(p1.list.every(t => t.submittedAt != null), 'submittedOnly=true 不得返回草稿')

    const p2 = await inboundQuery.findAll({
      page: 2, pageSize: 100, status: [1, 2], submittedOnly: true, scopeWarehouseIds: [whId],
    })
    const p3 = await inboundQuery.findAll({
      page: 3, pageSize: 100, status: [1, 2], submittedOnly: true, scopeWarehouseIds: [whId],
    })
    const collectedSubmitted = new Set([...p1.list, ...p2.list, ...p3.list].map(t => t.id))
    assert.equal(collectedSubmitted.size, 201, '分页累计必须覆盖全部 201 张已下发单且无重复')

    const erpDefault = await inboundQuery.findAll({
      page: 1, pageSize: 20, status: [1, 2], scopeWarehouseIds: [whId],
    })
    assert.equal(erpDefault.pagination.total, 451, '未传 submittedOnly 时 ERP 仍可见全部草稿与已下发单')

    // ── 问题 02：补盒低水位 / 阈值 5 边界 / 空盒查询（无 barcode_confirmed 500） ──
    const [wholeRes] = await pool.query(
      `INSERT INTO inventory_containers
         (barcode, container_type, product_id, warehouse_id, location_id, initial_qty, remaining_qty, unit, status, source_type)
       VALUES (?, 1, ?, ?, ?, 12.00, 12.00, '米', 1, 'inbound')`,
      [`I${tag}W01`, productId, whId, locId],
    )
    createdContainerIds.push(Number(wholeRes.insertId))

    const [boxRes] = await pool.query(
      `INSERT INTO inventory_containers
         (barcode, container_type, product_id, warehouse_id, location_id, initial_qty, remaining_qty, unit, status, source_type)
       VALUES (?, 2, ?, ?, ?, 5.00, 5.00, '米', 1, 'manual')`,
      [`B${tag}L01`, productId, whId, locId],
    )
    const boxId = Number(boxRes.insertId)
    createdContainerIds.push(boxId)

    const alertAt5 = await plasticBoxSvc.findReplenishAlerts({ warehouseId: whId, lowThreshold: 5, scopeWarehouseIds: [whId] })
    assert.equal(alertAt5.total, 1, '余量正好为阈值 5 时必须命中低水位补盒提醒')
    assert.equal(alertAt5.lowCount, 1)
    assert.equal(alertAt5.items[0].unit, '米')
    assert.equal(alertAt5.items[0].looseBoxQty, 5)

    const alertAt4 = await plasticBoxSvc.findReplenishAlerts({ warehouseId: whId, lowThreshold: 4, scopeWarehouseIds: [whId] })
    assert.equal(alertAt4.total, 0, '阈值降为 4 时余量 5 不应命中')

    await pool.query('UPDATE inventory_containers SET status = 2, remaining_qty = 0 WHERE id = ?', [boxId])
    const alertEmpty = await plasticBoxSvc.findReplenishAlerts({ warehouseId: whId, lowThreshold: 5, scopeWarehouseIds: [whId] })
    assert.equal(alertEmpty.total, 1)
    assert.equal(alertEmpty.emptyCount, 1)
    assert.equal(alertEmpty.items[0].alertType, 'empty_box')

    // ── 问题 03：205 个待确认新条码分页 + 直接确认最早（第 205 个）条码 ──────────
    const splitPendingRows = []
    for (let i = 1; i <= 205; i++) {
      splitPendingRows.push([
        `I${tag}S${String(i).padStart(3, '0')}`,
        1,
        productId,
        whId,
        locId,
        2.5,
        2.5,
        '米',
        4,
        'container_split',
        'container_split',
      ])
    }
    const [spRes] = await pool.query(
      `INSERT INTO inventory_containers
         (barcode, container_type, product_id, warehouse_id, location_id, initial_qty, remaining_qty, unit, status, source_type, source_ref_type)
       VALUES ?`,
      [splitPendingRows],
    )
    for (let i = 0; i < 205; i++) createdContainerIds.push(Number(spRes.insertId) + i)

    const pc1 = await splitSvc.listPendingConfirmContainersOp([whId], { pdaWarehouseId: whId, page: 1, pageSize: 100 })
    const pc2 = await splitSvc.listPendingConfirmContainersOp([whId], { pdaWarehouseId: whId, page: 2, pageSize: 100 })
    const pc3 = await splitSvc.listPendingConfirmContainersOp([whId], { pdaWarehouseId: whId, page: 3, pageSize: 100 })
    assert.equal(pc1.total, 205)
    assert.equal(typeof pc1.awaitingPrintTotal, 'number')
    assert.equal(pc1.list.length, 100)
    assert.equal(pc2.list.length, 100)
    assert.equal(pc3.list.length, 5)
    const oldestBarcode = `I${tag}S001`
    assert.ok(!pc1.list.some(c => c.barcode === oldestBarcode), '最早条码位于首页之后')
    assert.ok(pc3.list.some(c => c.barcode === oldestBarcode), '翻页后可在末页看到最早条码')

    const confirmed = await splitSvc.confirmSplitContainerOp(
      { barcode: oldestBarcode, isPda: true, pdaWarehouseId: whId },
      [whId],
    )
    assert.equal(confirmed.barcode, oldestBarcode)
    assert.equal(confirmed.alreadyConfirmed, false)

    const pcAfter = await splitSvc.listPendingConfirmContainersOp([whId], { pdaWarehouseId: whId, page: 1, pageSize: 100 })
    assert.equal(pcAfter.total, 204, '确认第 205 个条码后待确认总数应减为 204')

    const legacyPending = await splitSvc.listPendingConfirmContainersOp([whId], { pdaWarehouseId: whId })
    assert.ok(Array.isArray(legacyPending), '不传分页参数时兼容返回数组')

    // ── 问题 04 & 问题 05：55 个同秒同优先级待拣任务分页 + 打包/退货出库 unitTotals ──
    const pickTaskRows = []
    for (let i = 1; i <= 55; i++) {
      pickTaskRows.push([
        `WT-${tag}-P${String(i).padStart(3, '0')}`,
        'sale_out',
        `客户-${tag}`,
        whId,
        `审查回归仓-${tag}`,
        1,
        2,
        '2026-12-09 12:00:00',
      ])
    }
    const [wtRes] = await pool.query(
      `INSERT INTO warehouse_tasks
         (task_no, task_type, customer_name, warehouse_id, warehouse_name, status, priority, created_at)
       VALUES ?`,
      [pickTaskRows],
    )
    const pickTaskIds = []
    for (let i = 0; i < 55; i++) {
      const tid = Number(wtRes.insertId) + i
      pickTaskIds.push(tid)
      createdTaskIds.push(tid)
    }
    await pool.query(
      `INSERT INTO warehouse_task_items (task_id, product_id, product_code, product_name, unit, required_qty, picked_qty) VALUES ?`,
      [pickTaskIds.map(tid => [tid, productId, `P-${tag}`, `审查导轨-${tag}`, '米', 2.5, 0])],
    )

    const mt1 = await wtQuery.findMyTasks([whId], { page: 1, pageSize: 25 })
    const mt2 = await wtQuery.findMyTasks([whId], { page: 2, pageSize: 25 })
    const mt3 = await wtQuery.findMyTasks([whId], { page: 3, pageSize: 25 })
    assert.equal(mt1.total, 55, '订单任务池分页总数必须为 55')
    assert.equal(mt1.list.length, 25)
    assert.equal(mt2.list.length, 25)
    assert.equal(mt3.list.length, 5)
    const allPagedIds = new Set([...mt1.list, ...mt2.list, ...mt3.list].map(t => t.id))
    assert.equal(allPagedIds.size, 55, '同优先级同创建时间翻页不得重复或漏单')

    const skuSummary = await wtQuery.findMyTaskSkuSummary([whId])
    assert.equal(skuSummary.length, 1)
    assert.equal(skuSummary[0].orderCount, 55, 'SKU 汇总订单数与订单分页总数必须一致')

    const legacyMyTasks = await wtQuery.findMyTasks([whId])
    assert.ok(Array.isArray(legacyMyTasks), '不传分页参数时兼容返回数组')

    // 打包列表 + 退货出库列表 unitTotals 验证
    const [packAndRetRes] = await pool.query(
      `INSERT INTO warehouse_tasks
         (task_no, task_type, customer_name, warehouse_id, warehouse_name, status, priority)
       VALUES
         (?, 'sale_out', ?, ?, ?, 5, 2),
         (?, 'sale_return_out', ?, ?, ?, 6, 2)`,
      [
        `WT-${tag}-PK1`, `打包客户-${tag}`, whId, `审查回归仓-${tag}`,
        `WT-${tag}-RO1`, `返货客户-${tag}`, whId, `审查回归仓-${tag}`,
      ],
    )
    const packTaskId = Number(packAndRetRes.insertId)
    const retOutTaskId = packTaskId + 1
    createdTaskIds.push(packTaskId, retOutTaskId)
    await pool.query(
      `INSERT INTO warehouse_task_items (task_id, product_id, product_code, product_name, unit, required_qty, picked_qty) VALUES ?`,
      [[
        [packTaskId, productId, `P-${tag}`, `审查导轨-${tag}`, '米', 12.5, 12.5],
        [retOutTaskId, productId, `P-${tag}`, `审查导轨-${tag}`, '米', 7.5, 7.5],
      ]],
    )

    const packList = await wtQuery.findAll({ page: 1, pageSize: 20, status: 5, scopeWarehouseIds: [whId] })
    const foundPack = packList.list.find(t => t.id === packTaskId)
    assert.ok(foundPack, '应查到打包任务')
    assert.deepEqual(foundPack.unitTotals, [{ unit: '米', qty: 12.5 }])

    const [retLockRes] = await pool.query(
      `INSERT INTO inventory_containers
         (barcode, container_type, product_id, warehouse_id, location_id, initial_qty, remaining_qty, unit, status, source_type, locked_by_task_id)
       VALUES (?, 1, ?, ?, ?, 7.50, 7.50, '米', 1, 'inbound', ?)`,
      [`I${tag}RL1`, productId, whId, locId, retOutTaskId],
    )
    createdContainerIds.push(Number(retLockRes.insertId))

    const retOutList = await wtQuery.listReturnOutPending({ scopeWarehouseIds: [whId], warehouseId: whId, page: 1, pageSize: 100 })
    const foundRet = retOutList.list.find(t => t.id === retOutTaskId)
    assert.ok(foundRet, '应查到待出库返货任务')
    assert.deepEqual(foundRet.unitTotals, [{ unit: '米', qty: 7.5 }])
    assert.deepEqual(foundRet.lockedBarcodes, [`I${tag}RL1`])

    const retDetail = await wtQuery.findById(retOutTaskId, [whId])
    assert.deepEqual(retDetail.lockedBarcodes, [`I${tag}RL1`], '指定退货任务 findById 必须返回与队列一致的 lockedBarcodes')
  } finally {
    if (createdTaskIds.length) {
      await pool.query('DELETE FROM warehouse_task_items WHERE task_id IN (?)', [createdTaskIds])
      await pool.query('DELETE FROM warehouse_tasks WHERE id IN (?)', [createdTaskIds])
    }
    if (createdContainerIds.length) {
      await pool.query('DELETE FROM inventory_containers WHERE id IN (?)', [createdContainerIds])
    }
    if (productId && whId) {
      await pool.query('DELETE FROM inventory_stock WHERE product_id = ? AND warehouse_id = ?', [productId, whId])
    }
    if (createdInboundIds.length) {
      await pool.query('DELETE FROM inbound_tasks WHERE id IN (?)', [createdInboundIds])
    }
    if (locId) await pool.query('DELETE FROM warehouse_locations WHERE id = ?', [locId])
    if (productId) await pool.query('DELETE FROM product_items WHERE id = ?', [productId])
    if (whId) await pool.query('DELETE FROM inventory_warehouses WHERE id = ?', [whId])
    await pool.end()
  }
})
