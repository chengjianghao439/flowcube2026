#!/usr/bin/env node
'use strict'

/**
 * 独立 MySQL 8 端到端冒烟验收：库存作业边界（ERP 不得直改库存 / PDA 专属物理执行）
 *
 * 覆盖：
 *   §1 废止入口 410：/api/admin/putaway、/api/inventory/outbound、/api/stockcheck/:id/items
 *   §2 移库/拆箱/散件盒路由收口（ERP 403 + 零库存变动；绑定本仓 PDA 成功）
 *   §3 其他出库两段式（ERP 发起申请零扣库 → ERP 执行 403 → 本仓 PDA 扫指定容器扣库 + 幂等）
 *   §4 报废两段式（ERP 审批零扣库 → ERP 执行 403 → 本仓 PDA 扫码扣指定容器）
 *   §5 收货两段式撤回（含未上架 + 已上架双容器逐箱核实，少核 1 箱必 409）
 *   §6 盘点强制经 PDA 审批（零差异同样不得绕过审批；1 → 4 → 5 → 2）
 *   §7 期初库存导入两段式（Excel 导入仅落暂存批，零容器/库存写入 → PDA 核实复扫落账）
 *   §8 调拨在途到货差异闭环（ERP force-close 拒 409 → B 仓 PDA 登记 → ERP 批准 → B 仓 PDA 核销置 VOID + has_transfer_history=1）
 *
 * 运行（使用独立测试库，绝不连生产库）：
 *   npm run smoke:inventory-pda-boundary
 */

const assert = require('node:assert/strict')
const { reviewBody } = require('./helpers/stockInitReview')
const ExcelJS = require('../backend/node_modules/exceljs')
const {
  prepareSmokeContext,
  dbQuery,
  login,
  randomRef,
} = require('./helpers/smokeTestKit')
const { createSession: createPdaSession } = require('../backend/src/modules/pda/pda.sessions.service')
const bcrypt = require('../backend/node_modules/bcryptjs')
const { CONTAINER_STATUS } = require('../backend/src/engine/containerEngine')

const log = {
  step: (msg) => console.log(`\n── ${msg}`),
  pass: (msg) => console.log(`  [PASS] ${msg}`),
  done: (msg) => console.log(`\n══ [DONE] ${msg} ══\n`),
}

async function createTestProduct(pool, label) {
  const code = randomRef(`BND-${label}`).slice(0, 36)
  const [r] = await pool.query(
    "INSERT INTO product_items (code, name, unit, sale_price_a, cost_price) VALUES (?, ?, '个', 120, 80)",
    [code, `边界测试商品-${label}`],
  )
  return { id: r.insertId, code, name: `边界测试商品-${label}`, unit: '个' }
}

async function createSecondWarehouse(pool, label) {
  const code = randomRef(`WH-${label}`).slice(0, 20)
  const [w] = await pool.query(
    'INSERT INTO inventory_warehouses (code, name, is_active) VALUES (?, ?, 1)',
    [code, `边界测试仓-${label}`],
  )
  const whId = w.insertId
  const locCode = randomRef(`LOC-${label}`).slice(0, 24)
  const [l] = await pool.query(
    'INSERT INTO warehouse_locations (warehouse_id, code, name, barcode, status) VALUES (?, ?, ?, ?, 1)',
    [whId, locCode, `库位-${label}`, `R${String(whId).padStart(3, '0')}${String(Date.now()).slice(-4)}`, ],
  )
  return { id: whId, name: `边界测试仓-${label}`, locationId: l.insertId, locationCode: locCode }
}

async function createSecondaryLocation(pool, warehouseId, label) {
  const code = randomRef(`LOC2-${label}`).slice(0, 24)
  const [l] = await pool.query(
    'INSERT INTO warehouse_locations (warehouse_id, code, name, barcode, status) VALUES (?, ?, ?, ?, 1)',
    [warehouseId, code, `库位2-${label}`, `R2${String(warehouseId).padStart(2, '0')}${String(Date.now()).slice(-5)}`],
  )
  return { id: l.insertId, code }
}

async function seedStockViaInbound(ctx, token, { product, qtyList, locationId }) {
  const { http, pool, supplier, warehouse, pdaHeaders } = ctx
  const totalQty = qtyList.reduce((s, q) => s + q, 0)
  const po = await http.post('/api/purchase', {
    token,
    json: {
      supplierId: supplier.id,
      supplierName: supplier.name,
      warehouseId: warehouse.id,
      warehouseName: warehouse.name,
      items: [{
        productId: product.id,
        productCode: product.code,
        productName: product.name,
        unit: product.unit,
        quantity: totalQty,
        unitPrice: 80,
      }],
    },
  })
  assert.equal(po.status, 201, `建采购单失败: ${JSON.stringify(po.data)}`)
  const poId = Number(po.data.data.id)
  const cf = await http.post(`/api/purchase/${poId}/confirm`, { token })
  assert.ok(cf.ok, `确认采购单失败: ${JSON.stringify(cf.data)}`)

  const taskResp = await http.post('/api/inbound-tasks', { token, json: { poId } })
  const taskId = Number(taskResp.data?.data?.taskId)
  assert.ok(Number.isFinite(taskId) && taskId > 0, `建收货任务失败: ${JSON.stringify(taskResp.data)}`)
  const subResp = await http.post(`/api/inbound-tasks/${taskId}/submit`, { token })
  assert.ok(subResp.ok, `提交收货任务失败: ${JSON.stringify(subResp.data)}`)

  const recv = await http.post(`/api/inbound-tasks/${taskId}/receive`, {
    token,
    headers: pdaHeaders(),
    json: { productId: product.id, packages: qtyList.map(qty => ({ qty })) },
  })
  assert.ok(recv.ok, `PDA 收货失败: ${JSON.stringify(recv.data)}`)

  const [containers] = await pool.query(
    'SELECT id, barcode, remaining_qty, status FROM inventory_containers WHERE inbound_task_id=? AND deleted_at IS NULL ORDER BY id ASC',
    [taskId],
  )
  assert.equal(containers.length, qtyList.length)

  if (locationId) {
    for (const c of containers) {
      const put = await http.post(`/api/inbound-tasks/${taskId}/putaway`, {
        token,
        headers: pdaHeaders(),
        json: { containerId: Number(c.id), locationId },
      })
      assert.ok(put.ok, `PDA 上架失败: ${JSON.stringify(put.data)}`)
    }
  }
  return { poId, taskId, containers }
}

// 用两个独立采购单验证撤回只能影响本单，且流转要从整仓在库数量开始。
async function prepareVoidReceipt(ctx, token, product, qtyList) {
  const { http, pdaHeaders, location } = ctx
  const task = await seedStockViaInbound(ctx, token, { product, qtyList, locationId: location.id })
  const base = '/api/inbound-tasks/' + task.taskId
  const request = () => http.post(base + '/request-void', { token, json: { reason: '合成批次核实' } })
  assert.equal((await request()).status, 200)
  for (const { barcode } of task.containers) {
    const verified = await http.post(base + '/void-verify-container', { token, headers: pdaHeaders(), json: { barcode } })
    assert.equal(verified.status, 200)
  }
  const execute = () => http.post(base + '/void-receipt', { token, headers: pdaHeaders(), json: {} })
  const logs = async () => (await ctx.pool.query(
    "SELECT type, container_id, quantity, before_qty, after_qty FROM inventory_logs WHERE ref_type='inbound_task' AND ref_id=? AND move_type=11 ORDER BY id",
    [task.taskId],
  ))[0]
  return { ...task, execute, logs }
}

async function getStockQty(pool, productId, warehouseId) {
  const [rows] = await pool.query(
    'SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?',
    [productId, warehouseId],
  )
  return rows[0] ? Number(rows[0].quantity) : 0
}

// 只拦本次期初请求写入回执的时点，不替换任何 SQL 结果。另一连接按真实 PDA 入口上架后再继续。
async function completeDuringPutaway(key, complete, putaway) {
  const { pool } = require('../backend/src/config/db')
  const acquire = pool.getConnection
  let calls = 0
  pool.getConnection = async function (...args) {
    const conn = await acquire.apply(this, args)
    return new Proxy(conn, {
      get(target, name) {
        if (name !== 'query') {
          const value = target[name]
          return typeof value === 'function' ? value.bind(target) : value
        }
        return async (sql, values, ...rest) => {
          const result = await target.query(sql, values, ...rest)
          if (values?.[0] === key && /INSERT INTO operation_requests\b/i.test(sql)) {
            calls++
            pool.getConnection = acquire
            await putaway()
          }
          return result
        }
      },
    })
  }
  try {
    const response = await complete()
    assert.equal(calls, 1, '必须在期初领取原键后、锁库存前完成上架')
    return response
  } finally {
    pool.getConnection = acquire
  }
}

async function createBoundPdaHeaders(pool, warehouseId, label, userId) {
  const code = randomRef(`PDA-${label}`).slice(0, 32)
  const secret = 'smoke-pda-secret'
  const hash = await bcrypt.hash(secret, 4)
  await pool.query(
    `INSERT INTO pda_devices (device_code, device_name, warehouse_id, status, secret_hash)
     VALUES (?, ?, ?, 'active', ?)`,
    [code, `边界测试PDA-${label}`, warehouseId, hash],
  )
  const sess = await createPdaSession({
    deviceCode: code,
    deviceSecret: secret,
    userId,
  })
  return (extra = {}) => ({ 'X-Client': 'pda', 'X-PDA-Session': sess.sessionToken, ...extra })
}

async function assertInitVerifyReceipts(ctx, token, key, original, body) {
  const { http, pool, pdaHeaders } = ctx
  const { batchId, itemId } = original
  const action = 'stock_init.verify'
  const scoped = `${action}.${itemId}`
  const url = `/api/import/stock-batches/${batchId}/items/${itemId}/verify`
  const post = (k, json) => http.post(url, {
    token, headers: { ...pdaHeaders(), 'X-Request-Key': k }, json,
  })
  const conflict = async (k, json) => {
    const r = await post(k, json)
    assert.equal(r.status, 409, '不能把不同核实内容或无法核实的旧回执当作本次保存成功')
    assert.equal(r.data.code, 'REQUEST_BODY_CONFLICT')
    assert.ok(r.data.data == null)
  }
  const count = body.existingScans[0]
  const label = body.newContainers[0]
  const redistributed = {
    existingScans: [{ ...count, qty: count.qty - 1 }],
    newContainers: [{ ...label, qty: label.qty + 1 }],
  }
  await conflict(key, redistributed)
  await conflict(key, { ...body, existingScans: [{ ...count, qty: count.qty + 0.001 }] })
  await conflict(key, { ...body, existingScans: [{ ...count, reverified: true }] })
  await conflict(key, { ...body, newContainers: [{ ...label, qty: 1 }, { ...label, qty: 1 }] })
  await conflict(key, { ...body, keepScanIds: [] })
  await conflict(key, { ...body, existingScans: [], missingScans: [{ containerId: count.containerId, reason: '实物缺失' }] })
  await conflict(key, { confirmZero: true, zeroReason: '现场重新核对' })

  // 仅在本测试库复制成功结果。总量和建标清单不足以证明原有每箱实盘数、缺失原因与保留方式。
  const fixedKey = randomRef('init-fixed')
  const scopedKey = randomRef('init-scoped')
  const copied = await dbQuery(pool, `INSERT INTO operation_requests
    (request_key, action, user_id, status, response_json, response_message, resource_type, resource_id, request_fingerprint)
    SELECT c.k, c.act, r.user_id, r.status, r.response_json, r.response_message, r.resource_type, r.resource_id, NULL
      FROM operation_requests r CROSS JOIN (SELECT ? AS k, ? AS act UNION ALL SELECT ?, ?) c
     WHERE r.request_key=? AND r.action=? AND r.status=1 AND r.resource_id=? AND r.request_fingerprint IS NOT NULL`,
  [fixedKey, action, scopedKey, scoped, key, scoped, itemId])
  assert.equal(copied.affectedRows, 2)
  for (const k of [key, fixedKey, scopedKey]) {
    if (k !== key) {
      await conflict(k, body)
      await conflict(k, redistributed)
    }
    for (const query of [action, scoped]) {
      const found = await http.get(`/api/system/request-status/${k}?action=${query}`, { token, headers: pdaHeaders() })
      assert.equal(found.status, 200)
      const receipt = found.data.data
      assert.equal(receipt.status, 'success')
      assert.equal(receipt.resourceType, 'stock_init_item')
      assert.equal(receipt.resourceId, itemId)
      assert.deepEqual(receipt.data, original)
    }
  }
  const retry = await post(key, {
    ...body, confirmZero: false, zeroReason: null, missingScans: [],
    existingScans: [{ ...count, qty: 6.000000000000001 }],
    newContainers: [{ ...label, qty: 2.0000000000000004 }],
  })
  assert.equal(retry.status, 200)
  assert.deepEqual(retry.data.data, original)
}

async function run() {
  const ctx = await prepareSmokeContext()
  let firstBatchId
  let unbindPrint
  const { http, pool, warehouse, location, pdaHeaders } = ctx
  const adminAuth = await login(http, 'smoke_admin', 'SmokeAdmin123!')
  const token = adminAuth.token
  const adminUserId = Number(adminAuth.user?.id || 2)
  await pool.query('UPDATE sys_users SET allow_self_approve = 1 WHERE id = ?', [adminUserId])
  const wh2 = await createSecondWarehouse(pool, 'B')
  const pdaWh2Headers = await createBoundPdaHeaders(pool, wh2.id, 'WH2', ctx.warehouseUser.id)

  try {
    // ── §1 废止入口 410 验证 ──
    log.step('§1 验证废止的 ERP 直改库存入口全部返回 410')
    {
      const r1 = await http.post('/api/admin/putaway', {
        token,
        json: { taskId: 1, containerId: 1, locationId: location.id },
      })
      assert.equal(r1.status, 410, `admin/putaway 应为 410, 实得 ${r1.status}`)
      assert.equal(r1.data?.code, 'ADMIN_PUTAWAY_DEPRECATED')

      const r2 = await http.post('/api/inventory/outbound', {
        token,
        json: { productId: 1, warehouseId: warehouse.id, quantity: 1, reason: 'test' },
      })
      assert.equal(r2.status, 410, `inventory/outbound 应为 410, 实得 ${r2.status}`)
      assert.equal(r2.data?.code, 'MANUAL_OUTBOUND_MOVED')

      const r3 = await http.put('/api/stockcheck/1/items', {
        token,
        json: { items: [{ id: 1, actualQty: 5 }] },
      })
      assert.equal(r3.status, 410, `stockcheck/:id/items 应为 410, 实得 ${r3.status}`)
      assert.equal(r3.data?.code, 'STOCKCHECK_MANUAL_QTY_DISABLED')
    }
    log.pass('§1 三条废止入口均返回 410')

    // ── §2 移库与拆箱路由收口 ──
    log.step('§2 验证移库与拆箱 ERP 被拒 403 且零改动，绑定 PDA 成功')
    {
      const prod = await createTestProduct(pool, 'MOVE')
      const loc2 = await createSecondaryLocation(pool, warehouse.id, 'MV')
      const { containers } = await seedStockViaInbound(ctx, token, {
        product: prod,
        qtyList: [10],
        locationId: location.id,
      })
      const c = containers[0]

      const erpMove = await http.put(`/api/inventory/containers/${c.id}/location`, {
        token,
        json: { locationId: loc2.id },
      })
      assert.equal(erpMove.status, 403, `ERP 移库应被 403 拒绝，实得 ${erpMove.status}`)

      const erpSplit = await http.post(`/api/inventory/containers/${c.id}/split`, {
        token,
        json: { splitQty: 4, locationId: location.id },
      })
      assert.equal(erpSplit.status, 403, `ERP 拆箱应被 403 拒绝，实得 ${erpSplit.status}`)

      const [[afterDeny]] = await pool.query('SELECT location_id, remaining_qty FROM inventory_containers WHERE id=?', [c.id])
      assert.equal(Number(afterDeny.location_id), Number(location.id))
      assert.equal(Number(afterDeny.remaining_qty), 10)

      const pdaMove = await http.put(`/api/inventory/containers/${c.id}/location`, {
        token,
        headers: pdaHeaders(),
        json: { locationId: loc2.id },
      })
      assert.ok(pdaMove.ok, `PDA 移库应成功: ${JSON.stringify(pdaMove.data)}`)

      const [[afterMove]] = await pool.query('SELECT location_id FROM inventory_containers WHERE id=?', [c.id])
      assert.equal(Number(afterMove.location_id), Number(loc2.id))
    }
    log.pass('§2 移库与拆箱边界验证通过')

    // ── §3 其他出库申请单 → PDA 扫码执行 ──
    log.step('§3 验证其他出库两段式（ERP 发起零扣库 → 跨仓/ERP 被拒 → 本仓 PDA 扫码扣库 + 幂等）')
    {
      const prod = await createTestProduct(pool, 'MISC')
      const { containers } = await seedStockViaInbound(ctx, token, {
        product: prod,
        qtyList: [10],
        locationId: location.id,
      })
      const c = containers[0]

      const createRes = await http.post('/api/stock-outbound-orders', {
        token,
        json: {
          warehouseId: warehouse.id,
          reasonType: 'sample',
          remark: '样品领用测试',
          submit: true,
          items: [{ productId: prod.id, quantity: 4 }],
        },
      })
      assert.equal(createRes.status, 201, `创建其他出库单失败: ${JSON.stringify(createRes.data)}`)
      const orderId = Number(createRes.data.data.id)
      const [orderItems] = await pool.query('SELECT id FROM stock_outbound_order_items WHERE order_id=?', [orderId])
      const itemId = Number(orderItems[0].id)
      // 创建申请不得扣库存
      assert.equal(await getStockQty(pool, prod.id, warehouse.id), 10)

      const erpExec = await http.post(`/api/stock-outbound-orders/${orderId}/execute`, {
        token,
        json: { scans: [{ itemId, containerId: Number(c.id), qty: 4 }] },
      })
      assert.equal(erpExec.status, 403, `ERP 执行其他出库应 403，实得 ${erpExec.status}`)

      const wrongWhExec = await http.post(`/api/stock-outbound-orders/${orderId}/execute`, {
        token,
        headers: { ...pdaWh2Headers(), 'X-Request-Key': randomRef('misc-wrong-wh') },
        json: { scans: [{ itemId, containerId: Number(c.id), qty: 4 }] },
      })
      assert.equal(wrongWhExec.status, 403, `跨仓 PDA 执行其他出库应 403，实得 ${wrongWhExec.status}`)

      const reqKey = randomRef('misc-exec')
      const pdaExec = await http.post(`/api/stock-outbound-orders/${orderId}/execute`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': reqKey },
        json: { scans: [{ itemId, containerId: Number(c.id), qty: 4 }] },
      })
      assert.ok(pdaExec.ok, `本仓 PDA 执行其他出库失败: ${JSON.stringify(pdaExec.data)}`)
      assert.equal(await getStockQty(pool, prod.id, warehouse.id), 6)

      // 幂等重放不重复扣库
      const replay = await http.post(`/api/stock-outbound-orders/${orderId}/execute`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': reqKey },
        json: { scans: [{ itemId, containerId: Number(c.id), qty: 4 }] },
      })
      assert.ok(replay.ok, `其他出库幂等重放失败: ${JSON.stringify(replay.data)}`)
      const original = { itemId, containerId: Number(c.id), qty: 4 }
      const again = scans => http.post(`/api/stock-outbound-orders/${orderId}/execute`, {
        token, headers: { ...pdaHeaders(), 'X-Request-Key': reqKey }, json: { scans },
      })
      const parts = await again([{ ...original, qty: 1 }, { ...original, qty: 3 }])
      assert.deepEqual(parts.data.data, pdaExec.data.data, '同明细与同来源箱多次扫描，应按实扣总量核对')
      for (const change of [{ itemId: itemId + 1 }, { containerId: Number(c.id) + 1 }, { qty: 3 }, { qty: 4.001 }]) {
        const changed = await again([{ ...original, ...change }])
        assert.equal(changed.status, 409)
        assert.equal(changed.data.code, 'REQUEST_BODY_CONFLICT')
      }
      assert.deepEqual((await again([original])).data.data, pdaExec.data.data)
      assert.equal(await getStockQty(pool, prod.id, warehouse.id), 6)
    }
    log.pass('§3 其他出库两段式闭环通过')

    // ── §4 报废单 ERP 审批 → PDA 扫码执行 ──
    log.step('§4 验证报废单 ERP 审批后仅限 PDA 扫码扣指定容器')
    {
      const prod = await createTestProduct(pool, 'DISP')
      const { containers } = await seedStockViaInbound(ctx, token, {
        product: prod,
        qtyList: [8],
        locationId: location.id,
      })
      const c = containers[0]

      const createDisp = await http.post('/api/disposals', {
        token,
        json: {
          warehouseId: warehouse.id,
          warehouseName: warehouse.name,
          remark: '受潮报废',
          items: [{ productId: prod.id, quantity: 3, disposeType: 3 }],
        },
      })
      assert.ok(createDisp.ok, `新建报废单失败: ${JSON.stringify(createDisp.data)}`)
      const dispId = Number(createDisp.data.data.id)
      const [dispItems] = await pool.query('SELECT id FROM inventory_disposal_items WHERE disposal_id=?', [dispId])
      const dispItemId = Number(dispItems[0].id)
      const submitDisp = await http.post(`/api/disposals/${dispId}/submit`, { token, json: {} })
      assert.ok(submitDisp.ok, `提交报废单失败: ${JSON.stringify(submitDisp.data)}`)
      const approveDisp = await http.post(`/api/disposals/${dispId}/approve`, { token, json: {} })
      assert.ok(approveDisp.ok, `审批报废单失败: ${JSON.stringify(approveDisp.data)}`)
      assert.equal(await getStockQty(pool, prod.id, warehouse.id), 8)

      const erpDispose = await http.post(`/api/disposals/${dispId}/dispose`, {
        token,
        json: { scans: [{ itemId: dispItemId, containerId: Number(c.id), qty: 3 }] },
      })
      assert.equal(erpDispose.status, 403, `ERP 直接报废应被 403 拒绝，实得 ${erpDispose.status}`)

      const disposeKey = randomRef('disp-exec')
      const dispose = (change = {}) => http.post(`/api/disposals/${dispId}/dispose`, {
        token, headers: { ...pdaHeaders(), 'X-Request-Key': disposeKey },
        json: { scans: [{ itemId: dispItemId, containerId: Number(c.id), qty: 3, ...change }] },
      })
      const pdaDispose = await dispose()
      assert.ok(pdaDispose.ok, `PDA 执行报废失败: ${JSON.stringify(pdaDispose.data)}`)
      for (const change of [{ itemId: dispItemId + 1 }, { containerId: Number(c.id) + 1 }, { qty: 2 }]) {
        const conflict = await dispose(change)
        assert.equal(conflict.status, 409)
        assert.equal(conflict.data.code, 'REQUEST_BODY_CONFLICT')
      }
      assert.deepEqual((await dispose()).data.data, pdaDispose.data.data)
      assert.equal(await getStockQty(pool, prod.id, warehouse.id), 5)
    }
    log.pass('§4 报废单 PDA 扫码执行闭环通过')

    // ── §5 收货两段式撤回（含未上架 + 已上架全容器逐箱核实） ──
    log.step('§5 验证收货撤回两段式 + 未上架/已上架全容器逐箱核实')
    {
      const prod = await createTestProduct(pool, 'VOID')
      const { taskId, containers } = await seedStockViaInbound(ctx, token, {
        product: prod,
        qtyList: [5, 6],
        locationId: null, // 先全部未上架
      })
      // 仅上架第 1 箱，第 2 箱保持 status=4 未上架
      const put1 = await http.post(`/api/inbound-tasks/${taskId}/putaway`, {
        token,
        headers: pdaHeaders(),
        json: { containerId: Number(containers[0].id), locationId: location.id },
      })
      assert.ok(put1.ok, `第 1 箱上架失败: ${JSON.stringify(put1.data)}`)
      assert.equal(await getStockQty(pool, prod.id, warehouse.id), 5)

      // 未经 ERP 发起直接撤回 → 409
      const directVoid = await http.post(`/api/inbound-tasks/${taskId}/void-receipt`, {
        token,
        headers: pdaHeaders(),
        json: {},
      })
      assert.equal(directVoid.status, 409)
      assert.equal(directVoid.data?.code, 'INBOUND_VOID_REQUEST_REQUIRED')

      // ERP 发起待撤回 → 容器与库存不变
      const reqVoid = await http.post(`/api/inbound-tasks/${taskId}/request-void`, {
        token,
        json: { reason: '供应商发错批次' },
      })
      assert.ok(reqVoid.ok, `ERP 发起撤回申请失败: ${JSON.stringify(reqVoid.data)}`)
      assert.equal(await getStockQty(pool, prod.id, warehouse.id), 5)

      // PDA 仅核验已上架的第 1 箱，未核验未上架的第 2 箱 → 仍须被拒 409
      const v1 = await http.post(`/api/inbound-tasks/${taskId}/void-verify-container`, {
        token,
        headers: pdaHeaders(),
        json: { barcode: containers[0].barcode },
      })
      assert.ok(v1.ok, `核验第 1 箱失败: ${JSON.stringify(v1.data)}`)

      const partialVoid = await http.post(`/api/inbound-tasks/${taskId}/void-receipt`, {
        token,
        headers: pdaHeaders(),
        json: {},
      })
      assert.equal(partialVoid.status, 409, `漏核未上架箱应 409，实得 ${partialVoid.status}`)
      assert.equal(partialVoid.data?.code, 'INBOUND_VOID_BOXES_UNVERIFIED')

      // 补核第 2 箱（未上架）后执行撤回 → 成功
      const v2 = await http.post(`/api/inbound-tasks/${taskId}/void-verify-container`, {
        token,
        headers: pdaHeaders(),
        json: { barcode: containers[1].barcode },
      })
      assert.ok(v2.ok, `核验第 2 箱失败: ${JSON.stringify(v2.data)}`)

      const fullVoid = await http.post(`/api/inbound-tasks/${taskId}/void-receipt`, {
        token,
        headers: pdaHeaders(),
        json: {},
      })
      assert.ok(fullVoid.ok, `PDA 完整核验后撤回收货失败: ${JSON.stringify(fullVoid.data)}`)
      assert.equal(await getStockQty(pool, prod.id, warehouse.id), 0)
    }
    log.pass('§5 收货两段式全容器逐箱核实撤回通过')

    log.step('撤回收货有偏差缓存时，保留其他采购的库存，逐箱流水始于整仓在库量')
    {
      const product = await createTestProduct(pool, 'VQ')
      const other = await seedStockViaInbound(ctx, token, { product, qtyList: [5], locationId: location.id })
      const target = await prepareVoidReceipt(ctx, token, product, [4, 2, 3])
      assert.equal(await getStockQty(pool, product.id, warehouse.id), 14)
      // 仅在隔离测试库模拟旧缓存漂移，箱内数量仍为 14。业务代码只能由在库条码同步缓存。
      await pool.query('UPDATE inventory_stock SET quantity=99 WHERE product_id=? AND warehouse_id=?', [product.id, warehouse.id])
      const done = await target.execute()
      assert.ok(done.ok, '逐箱核实后应允许撤回 ' + done.status + ' ' + done.data?.code)
      assert.equal(await getStockQty(pool, product.id, warehouse.id), 5)
      const [current] = await pool.query(
        'SELECT id,remaining_qty FROM inventory_containers WHERE product_id=? AND warehouse_id=? AND status=1 AND deleted_at IS NULL',
        [product.id, warehouse.id],
      )
      assert.deepEqual(current.map(c => [+c.id, +c.remaining_qty]), [[+other.containers[0].id, 5]])
      const [records] = await pool.query(
        'SELECT order_id,total_amount,paid_amount,balance FROM payment_records WHERE type=1 AND order_id IN (?) ORDER BY order_id',
        [[other.poId, target.poId]],
      )
      assert.deepEqual(records.map(r => [+r.order_id, +r.total_amount, +r.paid_amount, +r.balance]), [
        [other.poId, 400, 0, 400], [target.poId, 0, 0, 0],
      ])
      assert.deepEqual((await target.logs()).map(r => [+r.type, +r.container_id, +r.before_qty, +r.quantity, +r.after_qty]), [
        [3, +target.containers[0].id, 14, 4, 10],
        [3, +target.containers[1].id, 10, 2, 8],
        [3, +target.containers[2].id, 8, 3, 5],
      ])
    }
    log.pass('撤回收货前量、余量、两笔应付与逐箱记录一致')

    // ── §6 盘点强制经 PDA 审批（零差异同样不豁免） ──
    log.step('§6 验证盘点零差异仍强制经 PDA 审批（1 → 4 → 5 → 2）')
    {
      const prod = await createTestProduct(pool, 'CHK')
      const { containers } = await seedStockViaInbound(ctx, token, {
        product: prod,
        qtyList: [7],
        locationId: location.id,
      })
      const c = containers[0]

      const createChk = await http.post('/api/stockcheck', {
        token,
        json: {
          warehouseId: warehouse.id,
          warehouseName: warehouse.name,
          checkType: 2,
          scopeType: 'manual',
          productIds: [prod.id],
          remark: '零差异强制确认测试',
        },
      })
      assert.ok(createChk.ok, `建盘点单失败: ${JSON.stringify(createChk.data)}`)
      const checkId = Number(createChk.data.data.id)

      // 派发草稿（如有需要）
      const [[chkRow]] = await pool.query('SELECT status FROM inventory_checks WHERE id=?', [checkId])
      if (Number(chkRow.status) === 0) {
        const disp = await http.post(`/api/stockcheck/${checkId}/confirm`, { token, json: {} })
        assert.ok(disp.ok, `派发盘点单失败: ${JSON.stringify(disp.data)}`)
      }
      const [chkItems] = await pool.query('SELECT id FROM inventory_check_items WHERE check_id=? AND product_id=?', [checkId, prod.id])
      const chkItemId = Number(chkItems[0].id)

      const path = `/api/stockcheck/${checkId}`
      const manual = await http.put(path + '/items', { token, json: { items: [{ id: chkItemId, actualQty: 99 }] } })
      assert.equal(manual.status, 410)
      assert.equal(manual.data.code, 'STOCKCHECK_MANUAL_QTY_DISABLED')
      for (const [route, json] of [
        [`/items/${chkItemId}/scan`, { scans: [], expectedFormalVersion: 'empty' }],
        [`/items/${chkItemId}/refresh`, { expectedFormalVersion: 'empty' }],
        [`/items/${chkItemId}/surplus`, {}], ['/request-approval', {}], ['/cancel', {}],
      ]) {
        const denied = await http.post(path + route, { token, json })
        assert.equal(denied.status, 403, route)
        assert.equal(denied.data.code, 'PDA_ONLY', route)
      }
      const racedDraft = await http.post(path + '/cancel-draft', { token, json: { draftOnly: true } })
      assert.equal(racedDraft.status, 409)
      assert.equal(racedDraft.data.code, 'STOCKCHECK_NOT_DRAFT')
      const read = await http.get(path, { token })
      assert.equal(read.data.data.items[0].actualQty, null)

      // PDA 扫全量（零差异）
      const scanRes = await http.post(`/api/stockcheck/${checkId}/items/${chkItemId}/scan`, {
        token,
        headers: pdaHeaders(),
        json: { scans: [{ barcode: c.barcode, countedQty: 7 }], expectedFormalVersion: 'empty' },
      })
      assert.ok(scanRes.ok, `PDA 盘点扫码失败: ${JSON.stringify(scanRes.data)}`)

      // 即使零差异，状态 1 直接 submit 必须被拒
      const bypassSubmit = await http.post(`/api/stockcheck/${checkId}/submit`, {
        token,
        headers: pdaHeaders(),
        json: {},
      })
      assert.ok([400, 409].includes(bypassSubmit.status), `状态 1 零差异绕过审批直接落账应被拒，实得 ${bypassSubmit.status}`)

      // PDA 提交待审批（1 → 4）
      const reqApp = await http.post(`/api/stockcheck/${checkId}/request-approval`, {
        token,
        headers: pdaHeaders(),
        json: {},
      })
      assert.ok(reqApp.ok, `PDA 提交盘点审批失败: ${JSON.stringify(reqApp.data)}`)

      // 已下发单据，电脑即使有全部权限也只能查看。
      const pending = await http.get('/api/stockcheck/scan/pending', { token, headers: ctx.adminPdaHeaders() })
      assert.ok(pending.data.data.some(row => row.id === checkId && row.status === 4 && row.statusName === '待审批'))
      for (const route of ['/approve-diff', '/reject-diff', '/cancel']) {
        const erp = await http.post(path + route, { token, json: {} })
        assert.equal(erp.status, 403)
        assert.equal(erp.data.code, 'PDA_ONLY')
        const noSession = await http.post(path + route, { token, headers: { 'X-Client': 'pda' }, json: {} })
        assert.equal(noSession.status, 403)
        assert.equal(noSession.data.code, 'PDA_SESSION_REQUIRED')
      }
      const review = await http.get(path + '/scan-items', { token, headers: ctx.adminPdaHeaders() })
      const pdaApp = await http.post(path + '/approve-diff', {
        token, headers: ctx.adminPdaHeaders({ 'X-Request-Key': randomRef('sc-confirm') }),
        json: { expectedReviewVersion: review.data.data.reviewVersion },
      })
      assert.ok(pdaApp.ok, `PDA 确认盘点失败: ${JSON.stringify(pdaApp.data)}`)
      const [[afterApp]] = await pool.query('SELECT status FROM inventory_checks WHERE id=?', [checkId])
      assert.equal(Number(afterApp.status), 5)

      // ERP 不能直接 submit（403）
      const erpSubmit = await http.post(`/api/stockcheck/${checkId}/submit`, { token, json: {} })
      assert.equal(erpSubmit.status, 403, `ERP 直接落账盘点应 403，实得 ${erpSubmit.status}`)

      // PDA 最终执行落账（5 → 2）
      const pdaSubmit = await http.post(`/api/stockcheck/${checkId}/submit`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': randomRef('chk-submit') },
        json: {},
      })
      assert.ok(pdaSubmit.ok, `PDA 执行盘点落账失败: ${JSON.stringify(pdaSubmit.data)}`)
      const [[afterDone]] = await pool.query('SELECT status FROM inventory_checks WHERE id=?', [checkId])
      assert.equal(Number(afterDone.status), 2)
    }
    log.pass('§6 盘点强制经 PDA 审批闭环通过')

    // ── §7 期初库存导入暂存 → PDA 核实生效 ──
    log.step('§7 验证期初库存导入仅落暂存批，经 PDA 核实复扫后生效')
    for (const mode of ['normal', 'concurrent', 'cancel']) {
      const concurrent = mode === 'concurrent'
      const prod = await createTestProduct(pool, concurrent ? 'INIT-RACE' : mode === 'cancel' ? 'INIT-VOID' : 'INIT')
      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet('库存初始化')
      ws.addRow(['商品编码*（需已存在）', '仓库ID*', '库存数量*'])
      ws.addRow([prod.code, warehouse.id, 12])
      const buf = Buffer.from(await wb.xlsx.writeBuffer())

      const form = new FormData()
      form.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'stock-init-test.xlsx')

      const runKey = randomRef('init-imp')
      const importRes = await fetch(`${ctx.baseUrl}/api/import/stock`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Request-Key': runKey,
        },
        body: form,
      })
      const importJson = await importRes.json()
      assert.equal(importRes.status, 200, `期初导入失败: ${JSON.stringify(importJson)}`)
      // 导入本身绝不能直接建容器或写库存缓存
      assert.equal(await getStockQty(pool, prod.id, warehouse.id), 0)
      const [[cntBefore]] = await pool.query('SELECT COUNT(*) AS cnt FROM inventory_containers WHERE product_id=?', [prod.id])
      assert.equal(Number(cntBefore.cnt), 0)

      // PDA 查待核批次
      const pendingRes = await http.get('/api/import/stock-batches/pending', {
        token,
        headers: pdaHeaders(),
      })
      assert.ok(pendingRes.ok, `查询期初待核批失败: ${JSON.stringify(pendingRes.data)}`)
      const batch = (pendingRes.data.data || []).find(b => b.items?.some(i => Number(i.productId) === Number(prod.id)))
      assert.ok(batch, '未找到刚生成的期初待核批')
      if (mode === 'normal') {
        firstBatchId = batch.id
        const other = await createBoundPdaHeaders(pool, wh2.id, 'INIT2', adminUserId)
        await require('./helpers/stockInitDeviceScope').stockInitDeviceScope(ctx, {
          token, runKey, batchId: batch.id, file: buf, other, otherWarehouseId: wh2.id,
        })
      }

      const detailRes = await http.get(`/api/import/stock-batches/${batch.id}`, {
        token,
        headers: pdaHeaders(),
      })
      const item = (detailRes.data.data.items || []).find(i => Number(i.productId) === Number(prod.id))
      assert.ok(item, '待核批中缺少刚导入的商品行')
      assert.ok(item.formalVersion)
      assert.equal(item.formalVersion, batch.items.find(i => i.id === item.id).formalVersion)

      const readUrl = mode === 'normal' ? `/api/import/stock-batches/${batch.id}`
        : concurrent ? '/api/import/stock-batches/pending' : '/api/import/stock-batches'
      const read = () => http.get(readUrl, { token, headers: mode === 'cancel' ? {} : pdaHeaders() })
      const verifyItem = () => http.post(`/api/import/stock-batches/${batch.id}/items/${item.id}/verify`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': randomRef('init-opening') },
        json: { expectedFormalVersion: item.formalVersion, newContainers: [{ locationId: location.id, qty: 12 }] },
      })
      const verifyRes = await require('./helpers/stockInitReadSnapshot').verifyDuringInitRead(batch.id, item, read, verifyItem)
      assert.ok(verifyRes.ok, `PDA 期初核实建标失败: ${JSON.stringify(verifyRes.data)}`)
      const created = verifyRes.data.data?.createdBarcodes?.[0]
      assert.ok(created?.barcode, `未返回新建容器条码: ${JSON.stringify(verifyRes.data)}`)

      const detailAfterVerify = await http.get(`/api/import/stock-batches/${batch.id}`, {
        token,
        headers: pdaHeaders(),
      })
      const verifiedItem = (detailAfterVerify.data.data.items || []).find(i => Number(i.id) === Number(item.id))
      assert.notEqual(verifiedItem.formalVersion, item.formalVersion)
      assert.equal(verifiedItem.verifiedQty, 12)
      assert.equal(verifiedItem.evidenceInvalid, false)
      const scanRow = (verifiedItem?.scans || []).find(s => s.barcode === created.barcode)
      assert.ok(scanRow?.id, `未找到刚生成的期初扫码行: ${JSON.stringify(verifiedItem)}`)

      const key = randomRef('init-complete')
      const proof = require('./helpers/stockInitEvidence').stockInitEvidence(ctx, token, batch.id, item.id, scanRow.id, key)
      if (!concurrent) await proof.labelDrift('confirm', 2)
      const confirmRes = await http.post(`/api/import/stock-batches/${batch.id}/scans/${scanRow.id}/confirm-barcode`, {
        token,
        headers: pdaHeaders(),
        json: { barcode: created.barcode },
      })
      assert.ok(confirmRes.ok, `PDA 复扫确认条码失败: ${JSON.stringify(confirmRes.data)}`)

      if (mode === 'cancel') {
        await proof.editAndCancel(confirmRes.data.data.formalVersion)
        assert.equal(await getStockQty(pool, prod.id, warehouse.id), 0)
        continue
      }
      if (!concurrent) await proof.staleActions(2)
      if (!concurrent) await proof.discrepancy('request-approval', 2)
      if (!concurrent) await proof.labelDrift('request-approval', 2)
      const reqAppRes = await http.post(`/api/import/stock-batches/${batch.id}/request-approval`, {
        token,
        headers: pdaHeaders(),
        json: await reviewBody(http, token, batch.id, pdaHeaders()),
      })
      assert.ok(reqAppRes.ok, `PDA 提交期初差异确认失败: ${JSON.stringify(reqAppRes.data)}`)

      if (!concurrent) await proof.staleActions(5)
      if (!concurrent) await proof.discrepancy('approve', 5)
      if (!concurrent) await proof.labelDrift('approve', 5)
      const erpAppRes = await http.post(`/api/import/stock-batches/${batch.id}/approve`, {
        token,
        json: await reviewBody(http, token, batch.id),
      })
      assert.ok(erpAppRes.ok, `ERP 确认期初差异失败: ${JSON.stringify(erpAppRes.data)}`)

      if (!concurrent) {
        await proof.staleActions(6)
        await proof.discrepancy('complete', 6)
        for (const defect of ['quantity', 'initial', 'owner', 'source', 'kind', 'barcode', 'location', 'locked', 'transfer', 'deleted']) {
          await proof.labelDrift('complete', 6, defect)
        }
      }
      const approvedBody = await reviewBody(http, token, batch.id, pdaHeaders())
      const complete = () => http.post(`/api/import/stock-batches/${batch.id}/complete`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': key },
        json: approvedBody,
      })
      if (!concurrent) {
        await proof.balanceRace(complete)
        assert.equal(await getStockQty(pool, prod.id, warehouse.id), 0)
      }
      const inbound = concurrent && await seedStockViaInbound(ctx, token, { product: prod, qtyList: [7] })
      const completeRes = !concurrent ? await complete() : await completeDuringPutaway(key, complete, async () => {
        const put = await http.post(`/api/inbound-tasks/${inbound.taskId}/putaway`, {
          token, headers: pdaHeaders(), json: { containerId: Number(inbound.containers[0].id), locationId: location.id },
        })
        assert.equal(put.status, 200)
        assert.equal(await getStockQty(pool, prod.id, warehouse.id), 7)
      })
      assert.ok(completeRes.ok, `PDA 完成期初核实入账失败: ${JSON.stringify(completeRes.data)}`)
      const before = concurrent ? 7 : 0
      assert.equal(await getStockQty(pool, prod.id, warehouse.id), before + 12)
      const replay = await complete()
      assert.equal(replay.status, 200)
      assert.deepEqual(replay.data.data, completeRes.data.data)
      const otherRound = await http.post(`/api/import/stock-batches/${batch.id}/complete`, {
        token, headers: { ...pdaHeaders(), 'X-Request-Key': key }, json: { expectedReviewVersion: 'a'.repeat(64) },
      })
      assert.equal(otherRound.status, 409)
      assert.equal(otherRound.data.code, 'REQUEST_BODY_CONFLICT')
      const [logs] = await pool.query(
        'SELECT before_qty, quantity, after_qty FROM inventory_logs WHERE product_id=? AND warehouse_id=? AND ref_type=? AND ref_id=?',
        [prod.id, warehouse.id, 'import', batch.id],
      )
      assert.deepEqual(logs.map(r => [+r.before_qty, +r.quantity, +r.after_qty]), [[before, 12, before + 12]],
        '期初流水只计本批净增，不重复计算已提交的同期采购入库')
    }
    log.pass('§7 期初库存导入两段式核实生效通过')

    // ── §8 调拨到货差异闭环 ──
    log.step('§8 验证调拨在途容器拒绝对话直接结案，须经 B 仓 PDA 登记 → ERP 审批 → B 仓 PDA 核销')
    {
      const prod = await createTestProduct(pool, 'TRD')
      const { containers } = await seedStockViaInbound(ctx, token, {
        product: prod,
        qtyList: [9],
        locationId: location.id,
      })
      const c = containers[0]

      const createTr = await http.post('/api/transfer', {
        token,
        json: {
          fromWarehouseId: warehouse.id,
          fromWarehouseName: warehouse.name,
          toWarehouseId: wh2.id,
          toWarehouseName: wh2.name,
          items: [{
            productId: prod.id,
            productCode: prod.code,
            productName: prod.name,
            unit: prod.unit,
            quantity: 9,
          }],
        },
      })
      assert.equal(createTr.status, 201, `创建调拨单失败: ${JSON.stringify(createTr.data)}`)
      const trId = Number(createTr.data.data.id)
      const cfTr = await http.post(`/api/transfer/${trId}/confirm`, { token, json: {} })
      assert.ok(cfTr.ok, `确认调拨单失败: ${JSON.stringify(cfTr.data)}`)

      // A 仓 PDA 扫出
      const scanOut = await http.post(`/api/transfer/${trId}/scan-out`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': randomRef('tr-out') },
        json: { containerBarcode: c.barcode },
      })
      assert.ok(scanOut.ok, `A 仓 PDA 扫出失败: ${JSON.stringify(scanOut.data)}`)

      // ERP 直接 force-close 必须被 409 拒绝
      const erpClose = await http.post(`/api/transfer/${trId}/force-close`, {
        token,
        json: { reason: '试图直接作废在途容器' },
      })
      assert.equal(erpClose.status, 409, `有在途容器时 ERP force-close 应 409，实得 ${erpClose.status}`)
      assert.equal(erpClose.data?.code, 'TRANSFER_IN_TRANSIT_DISCREPANCY_REQUIRED')
      const [[cStillTransit]] = await pool.query('SELECT status, transfer_order_id FROM inventory_containers WHERE id=?', [c.id])
      assert.equal(Number(cStillTransit.status), CONTAINER_STATUS.PENDING_PUTAWAY)
      assert.equal(Number(cStillTransit.transfer_order_id), trId)

      // A 仓（错仓）PDA 登记差异必须被 403 拒绝
      const wrongReport = await http.post(`/api/transfer/${trId}/discrepancy/report`, {
        token,
        headers: pdaHeaders(),
        json: { reason: '错仓尝试登记' },
      })
      assert.equal(wrongReport.status, 403, `非调入仓 PDA 登记差异应 403，实得 ${wrongReport.status}`)

      // B 仓（调入仓）PDA 登记差异
      const reportRes = await http.post(`/api/transfer/${trId}/discrepancy/report`, {
        token: ctx.warehouseToken,
        headers: { ...pdaWh2Headers(), 'X-Request-Key': randomRef('tr-rep') },
        json: { reason: '物流途中整箱遗失', responsibleWarehouseId: warehouse.id },
      })
      assert.ok(reportRes.ok, `B 仓 PDA 登记到货差异失败: ${JSON.stringify(reportRes.data)}`)

      // 未审批前 B 仓 PDA 执行核销必须 409
      const earlyExec = await http.post(`/api/transfer/${trId}/discrepancy/execute`, {
        token: ctx.warehouseToken,
        headers: pdaWh2Headers(),
        json: {},
      })
      assert.equal(earlyExec.status, 409)

      // ERP 审批通过（不改容器）
      const appRes = await http.post(`/api/transfer/${trId}/discrepancy/approve`, { token, json: {} })
      assert.ok(appRes.ok, `ERP 审批到货差异失败: ${JSON.stringify(appRes.data)}`)
      const [[cAfterApp]] = await pool.query('SELECT status FROM inventory_containers WHERE id=?', [c.id])
      assert.equal(Number(cAfterApp.status), CONTAINER_STATUS.PENDING_PUTAWAY)

      // B 仓 PDA 执行损耗核销
      const execRes = await http.post(`/api/transfer/${trId}/discrepancy/execute`, {
        token: ctx.warehouseToken,
        headers: { ...pdaWh2Headers(), 'X-Request-Key': randomRef('tr-exec') },
        json: {},
      })
      assert.ok(execRes.ok, `B 仓 PDA 执行损耗核销失败: ${JSON.stringify(execRes.data)}`)

      const [[cAfterExec]] = await pool.query('SELECT status, transfer_order_id, has_transfer_history FROM inventory_containers WHERE id=?', [c.id])
      assert.equal(Number(cAfterExec.status), CONTAINER_STATUS.VOID)
      assert.equal(cAfterExec.transfer_order_id, null)
      assert.equal(Number(cAfterExec.has_transfer_history), 1)

      const [[trAfterExec]] = await pool.query('SELECT status, closed_reason, discrepancy_status FROM transfer_orders WHERE id=?', [trId])
      assert.equal(Number(trAfterExec.status), 4)
      assert.equal(trAfterExec.closed_reason, 'discrepancy_closed')
      assert.equal(Number(trAfterExec.discrepancy_status), 0)
    }
    log.pass('§8 调拨到货差异闭环通过')

    // ── §9 独立复验修复项专项回归（期初核实依据保护/零实盘/标签保留/printJobIds/三位小数/其他出库创建幂等） ──
    log.step('§9 验证独立复验修复项：期初不误清后上架箱、空提交拦截、重复保存不废标签、printJobIds、三位小数拦截与创建幂等')
    {
      // 用测试电脑和仓内标签用途，验证四条真实业务链都返回打印任务。
      unbindPrint = await require('./helpers/printClientIdentity').bindSmokePrintUse(ctx, 'container_label')

      // 9.1 期初盘差：核实 A 箱后新上架 B 箱，落账绝不能误清 B 箱；空提交必 400；重放不作废标签；三位小数必 400
      const prodRec = await createTestProduct(pool, 'REC')
      await pool.query('UPDATE product_items SET allow_decimal_qty = 1 WHERE id = ?', [prodRec.id])
      const { containers: [boxA] } = await seedStockViaInbound(ctx, token, {
        product: prodRec,
        qtyList: [6],
        locationId: location.id,
      })

      const wbRec = new ExcelJS.Workbook()
      const wsRec = wbRec.addWorksheet('库存初始化')
      wsRec.addRow(['商品编码*（需已存在）', '仓库ID*', '库存数量*'])
      wsRec.addRow([prodRec.code, warehouse.id, 6])
      const bufRec = Buffer.from(await wbRec.xlsx.writeBuffer())
      const formRec = new FormData()
      formRec.append('file', new Blob([bufRec], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'stock-init-reconcile.xlsx')
      const impRecRes = await fetch(`${ctx.baseUrl}/api/import/stock`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'X-Request-Key': randomRef('init-rec') },
        body: formRec,
      })
      assert.equal(impRecRes.status, 200)

      const pendingRec = await http.get('/api/import/stock-batches/pending', { token, headers: pdaHeaders() })
      const recBatch = (pendingRec.data.data || []).find(b => b.items?.some(i => Number(i.productId) === Number(prodRec.id)))
      assert.ok(recBatch, '未找到盘差期初待核批')
      const recItem = recBatch.items.find(i => Number(i.productId) === Number(prodRec.id))
      assert.equal(recItem.itemMode, 'reconcile')

      const verifyState = async () => {
        const [[row]] = await pool.query(
          `SELECT b.status AS batch_status, i.status, i.verified_qty, i.verified_snapshot_json,
                  (SELECT COUNT(*) FROM stock_init_scans s WHERE s.item_id = i.id) AS scans,
                  (SELECT COUNT(*) FROM inventory_containers c WHERE c.product_id = i.product_id) AS boxes,
                  (SELECT remaining_qty FROM inventory_containers c WHERE c.id = ?) AS qty,
                  (SELECT COUNT(*) FROM print_jobs j WHERE j.warehouse_id = b.warehouse_id) AS jobs
             FROM stock_init_items i JOIN stock_init_batches b ON b.id = i.batch_id
            WHERE i.id = ?`, [boxA.id, recItem.id],
        )
        assert.ok(row)
        return row
      }
      const priorVerify = await verifyState()
      for (const [requestKey, code] of [[null, 'REQUEST_KEY_REQUIRED'], ['x'.repeat(129), 'REQUEST_KEY_INVALID']]) {
        const invalid = await http.post(`/api/import/stock-batches/${recBatch.id}/items/${recItem.id}/verify`, {
          token, headers: { ...pdaHeaders(), ...(requestKey ? { 'X-Request-Key': requestKey } : {}) },
          json: {
            expectedFormalVersion: recItem.formalVersion,
            existingScans: [{ containerId: Number(boxA.id), qty: 6 }],
            newContainers: [{ locationId: location.id, qty: 2 }],
          },
        })
        assert.equal(invalid.status, 400, '合法实盘内容也不能无稳定键或超长键写入')
        assert.equal(invalid.data?.code, code)
        assert.deepEqual(await verifyState(), priorVerify, '无效键不改变期初批次、核实明细、实物和打印队列')
      }

      // 空提交未勾选 confirmZero 必被 400 STOCK_INIT_EMPTY_VERIFY_FORBIDDEN 拒绝
      const emptyVerify = await http.post(`/api/import/stock-batches/${recBatch.id}/items/${recItem.id}/verify`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': randomRef('init-empty') },
        json: { expectedFormalVersion: recItem.formalVersion, existingScans: [], newContainers: [] },
      })
      assert.equal(emptyVerify.status, 400, `空提交应 400，实得 ${emptyVerify.status}`)
      assert.equal(emptyVerify.data?.code, 'STOCK_INIT_EMPTY_VERIFY_FORBIDDEN')

      // 三位小数（1.004）必被 400 拒绝
      const badScaleInit = await http.post(`/api/import/stock-batches/${recBatch.id}/items/${recItem.id}/verify`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': randomRef('init-scale') },
        json: { expectedFormalVersion: recItem.formalVersion, existingScans: [{ containerId: Number(boxA.id), qty: 1.004 }], newContainers: [] },
      })
      assert.equal(badScaleInit.status, 400, `期初三位小数应 400，实得 ${badScaleInit.status}`)

      // 合法核实 A 箱 (6) + 新建标 1 箱 (2)，带稳定 X-Request-Key
      const verifyKey = randomRef('init-verify-key').padEnd(128, 'a')
      const vOk1 = await http.post(`/api/import/stock-batches/${recBatch.id}/items/${recItem.id}/verify`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': verifyKey },
        json: {
          expectedFormalVersion: recItem.formalVersion,
          existingScans: [{ containerId: Number(boxA.id), qty: 6 }],
          newContainers: [{ locationId: location.id, qty: 2 }],
        },
      })
      assert.ok(vOk1.ok, `期初核实失败: ${JSON.stringify(vOk1.data)}`)
      assert.ok(Array.isArray(vOk1.data?.data?.printJobIds) && vOk1.data.data.printJobIds.length > 0, `期初建标应返回 printJobIds: ${JSON.stringify(vOk1.data)}`)
      const newBarcode1 = vOk1.data.data.createdBarcodes[0].barcode

      // 同键重放 verify：返回同一个条码且绝不作废原标签
      const vReplay = await http.post(`/api/import/stock-batches/${recBatch.id}/items/${recItem.id}/verify`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': verifyKey },
        json: {
          expectedFormalVersion: recItem.formalVersion,
          existingScans: [{ containerId: Number(boxA.id), qty: 6 }],
          newContainers: [{ locationId: location.id, qty: 2 }],
        },
      })
      assert.ok(vReplay.ok)
      assert.equal(vReplay.data.data.createdBarcodes[0].barcode, newBarcode1, '同键重放不应重建条码')
      const [[newBoxRow]] = await pool.query('SELECT status FROM inventory_containers WHERE barcode=?', [newBarcode1])
      assert.equal(Number(newBoxRow.status), CONTAINER_STATUS.PENDING_PUTAWAY, '同键重放绝不可作废已建条码')

      // 复扫确认新建条码，并验证详情持久化了 printJobId
      const detRec = await http.get(`/api/import/stock-batches/${recBatch.id}`, { token, headers: pdaHeaders() })
      const detRecItem = detRec.data.data.items.find(i => Number(i.id) === Number(recItem.id))
      const newScanRow = detRecItem.scans.find(s => s.barcode === newBarcode1)
      assert.ok(newScanRow?.printJobId > 0, `期初详情应持久化 printJobId: ${JSON.stringify(newScanRow)}`)
      const confNew = await http.post(`/api/import/stock-batches/${recBatch.id}/scans/${newScanRow.id}/confirm-barcode`, {
        token,
        headers: pdaHeaders(),
        json: { barcode: newBarcode1 },
      })
      assert.ok(confNew.ok)
      assert.notEqual(detRecItem.formalVersion, recItem.formalVersion)
      // 旧客户端遗留的同键回执在版本检查前仍可读取，复扫之后也不重复建标。
      const legacyReplay = await http.post(`/api/import/stock-batches/${recBatch.id}/items/${recItem.id}/verify`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': verifyKey },
        json: {
          existingScans: [{ containerId: Number(boxA.id), qty: 6 }],
          newContainers: [{ locationId: location.id, qty: 2 }],
        },
      })
      assert.ok(legacyReplay.ok)
      assert.deepEqual(legacyReplay.data.data, vOk1.data.data)
      const wrongBatch = await http.post(`/api/import/stock-batches/${firstBatchId}/items/${recItem.id}/verify`, {
        token, headers: { ...pdaHeaders(), 'X-Request-Key': verifyKey },
        json: { existingScans: [{ containerId: Number(boxA.id), qty: 6 }] },
      })
      assert.equal(wrongBatch.status, 409, '同键回执不能跨批次读取')
      assert.equal(wrongBatch.data.code, 'STOCK_INIT_BATCH_MISMATCH')
      await assertInitVerifyReceipts(ctx, token, verifyKey, vOk1.data.data, {
        existingScans: [{ containerId: Number(boxA.id), qty: 6 }],
        newContainers: [{ locationId: location.id, qty: 2 }],
      })

      // 关键 P0 场景：在核实完成后、落账之前，另行上架一个新箱 B（4 件）
      const { containers: [boxB] } = await seedStockViaInbound(ctx, token, {
        product: prodRec,
        qtyList: [4],
        locationId: location.id,
      })

      // 落账前需先 PDA 提交 ERP 审批 + ERP 批准，再由 PDA 落账；B 箱必须原样保留 4 件，总库存 = A(6) + 新建(2) + B(4) = 12！
      const reqRecApp = await http.post(`/api/import/stock-batches/${recBatch.id}/request-approval`, {
        token,
        headers: pdaHeaders(),
        json: await reviewBody(http, token, recBatch.id, pdaHeaders()),
      })
      assert.ok(reqRecApp.ok, `期初提交 ERP 确认失败: ${JSON.stringify(reqRecApp.data)}`)
      const erpRecApp = await http.post(`/api/import/stock-batches/${recBatch.id}/approve`, {
        token,
        json: await reviewBody(http, token, recBatch.id),
      })
      assert.ok(erpRecApp.ok, `ERP 批准期初差异失败: ${JSON.stringify(erpRecApp.data)}`)

      // 模拟旧缓存偏大。原箱 A 6 件、后上架 B 4 件，期初仅新增 2 件，不能记成盘亏 29.25。
      const [corrupt] = await pool.query(
        'UPDATE inventory_stock SET quantity=41.25 WHERE product_id=? AND warehouse_id=? AND quantity=10',
        [prodRec.id, warehouse.id],
      )
      assert.equal(corrupt.affectedRows, 1)
      const compRec = await http.post(`/api/import/stock-batches/${recBatch.id}/complete`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': randomRef('init-rec-comp') },
        json: await reviewBody(http, token, recBatch.id, pdaHeaders()),
      })
      assert.ok(compRec.ok, `期初落账失败: ${JSON.stringify(compRec.data)}`)
      const [[boxBAfter]] = await pool.query('SELECT remaining_qty, status FROM inventory_containers WHERE id=?', [boxB.id])
      assert.equal(Number(boxBAfter.remaining_qty), 4, `后上架 B 箱绝不可被清零，实得 ${boxBAfter.remaining_qty}`)
      assert.equal(Number(boxBAfter.status), CONTAINER_STATUS.ACTIVE)
      assert.equal(await getStockQty(pool, prodRec.id, warehouse.id), 12)
      const [moves] = await pool.query(
        "SELECT type, before_qty, quantity, after_qty FROM inventory_logs WHERE product_id=? AND warehouse_id=? AND ref_type='import' AND ref_id=?",
        [prodRec.id, warehouse.id, recBatch.id],
      )
      const delta = moves.map(m => [+m.type, +m.before_qty, +m.quantity, +m.after_qty])
      console.log('期初缓存 41.25，实物 10，新增 2 的实际流水（方向、前量、变动、后量）', delta)
      assert.deepEqual(delta, [[1, 10, 2, 12]], '期初只记实际增减，缓存校正不入流水')

      // 9.2 其他出库创建幂等 + 三位小数拦截 + 部分扣减返回 printJobIds
      const badScaleOut = await http.post('/api/stock-outbound-orders', {
        token,
        json: { warehouseId: warehouse.id, reasonType: 'other', submit: true, items: [{ productId: prodRec.id, quantity: 1.004 }] },
      })
      assert.equal(badScaleOut.status, 400, `其他出库三位小数应 400，实得 ${badScaleOut.status}`)

      const outCreateKey = randomRef('out-idem-create')
      const outCreate1 = await http.post('/api/stock-outbound-orders', {
        token,
        headers: { 'X-Request-Key': outCreateKey },
        json: { warehouseId: warehouse.id, reasonType: 'other', submit: true, items: [{ productId: prodRec.id, quantity: 1 }] },
      })
      assert.equal(outCreate1.status, 201)
      const outCreate2 = await http.post('/api/stock-outbound-orders', {
        token,
        headers: { 'X-Request-Key': outCreateKey },
        json: { warehouseId: warehouse.id, reasonType: 'other', submit: true, items: [{ productId: prodRec.id, quantity: 1 }] },
      })
      assert.equal(Number(outCreate2.data?.data?.id), Number(outCreate1.data?.data?.id), '其他出库创建同键重放应返回同一单')
      const outId = Number(outCreate1.data.data.id)
      const outItemId = Number(outCreate1.data.data.items[0].id)

      // 部分扣减 boxA (6 -> 5) 必须返回非空 printJobIds
      const outExec = await http.post(`/api/stock-outbound-orders/${outId}/execute`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': randomRef('out-part-exec') },
        json: { scans: [{ itemId: outItemId, containerId: Number(boxA.id), qty: 1 }] },
      })
      assert.ok(outExec.ok, `部分其他出库执行失败: ${JSON.stringify(outExec.data)}`)
      assert.ok(Array.isArray(outExec.data?.data?.printJobIds) && outExec.data.data.printJobIds.length > 0, `部分其他出库应返回 printJobIds: ${JSON.stringify(outExec.data)}`)

      // 9.3 盘点盘盈建标：三位小数必 400，合法登记返回 printJobId
      const chkSurplus = await http.post('/api/stockcheck', {
        token,
        json: {
          warehouseId: warehouse.id,
          warehouseName: warehouse.name,
          checkType: 2,
          scopeType: 'manual',
          productIds: [prodRec.id],
          remark: '盘盈建标与打印回归',
        },
      })
      assert.ok(chkSurplus.ok)
      const chkSurplusId = Number(chkSurplus.data.data.id)
      const [[chkSurplusRow]] = await pool.query('SELECT status FROM inventory_checks WHERE id=?', [chkSurplusId])
      if (Number(chkSurplusRow.status) === 0) {
        await http.post(`/api/stockcheck/${chkSurplusId}/confirm`, { token, json: {} })
      }
      const [chkSurplusItems] = await pool.query('SELECT id FROM inventory_check_items WHERE check_id=? AND product_id=?', [chkSurplusId, prodRec.id])
      const chkSurplusItemId = Number(chkSurplusItems[0].id)

      const badSurplus = await http.post(`/api/stockcheck/${chkSurplusId}/items/${chkSurplusItemId}/surplus`, {
        token,
        headers: pdaHeaders(),
        json: { locationId: location.id, qty: 1.004 },
      })
      assert.equal(badSurplus.status, 400, `盘盈建标三位小数应 400，实得 ${badSurplus.status}`)

      const okSurplus = await http.post(`/api/stockcheck/${chkSurplusId}/items/${chkSurplusItemId}/surplus`, {
        token,
        headers: pdaHeaders(),
        json: { locationId: location.id, qty: 1.5, remark: '复验建标' },
      })
      assert.ok(okSurplus.ok, `盘盈建标失败: ${JSON.stringify(okSurplus.data)}`)
      assert.ok(Number(okSurplus.data?.data?.printJobId) > 0, `盘盈建标应返回 printJobId: ${JSON.stringify(okSurplus.data)}`)

      // 9.4 报废部分扣减返回 printJobIds + 三位小数必 400
      const createDisp2 = await http.post('/api/disposals', {
        token,
        json: {
          warehouseId: warehouse.id,
          warehouseName: warehouse.name,
          remark: '部分报废打印回归',
          items: [{ productId: prodRec.id, quantity: 1, disposeType: 3 }],
        },
      })
      assert.ok(createDisp2.ok)
      const disp2Id = Number(createDisp2.data.data.id)
      const [disp2Items] = await pool.query('SELECT id FROM inventory_disposal_items WHERE disposal_id=?', [disp2Id])
      const disp2ItemId = Number(disp2Items[0].id)
      await http.post(`/api/disposals/${disp2Id}/submit`, { token, json: {} })
      await http.post(`/api/disposals/${disp2Id}/approve`, { token, json: {} })

      const badDisp = await http.post(`/api/disposals/${disp2Id}/dispose`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': randomRef('disp-bad-scale') },
        json: { scans: [{ itemId: disp2ItemId, containerId: Number(boxA.id), qty: 1.004 }] },
      })
      assert.equal(badDisp.status, 400, `报废扫码三位小数应 400，实得 ${badDisp.status}`)

      const okDisp = await http.post(`/api/disposals/${disp2Id}/dispose`, {
        token,
        headers: { ...pdaHeaders(), 'X-Request-Key': randomRef('disp-part-exec') },
        json: { scans: [{ itemId: disp2ItemId, containerId: Number(boxA.id), qty: 1 }] },
      })
      assert.ok(okDisp.ok, `部分报废执行失败: ${JSON.stringify(okDisp.data)}`)
      assert.ok(Array.isArray(okDisp.data?.data?.printJobIds) && okDisp.data.data.printJobIds.length > 0, `部分报废应返回 printJobIds: ${JSON.stringify(okDisp.data)}`)

      await require('./helpers/outboundFinalLabels')({
        pool, http, token, randomRef, pdaHeaders,
        productId: prodRec.id, warehouseId: warehouse.id, containerId: Number(boxA.id),
        previousJob: outExec.data.data.printJobIds[0], lastDisposalJob: okDisp.data.data.printJobIds[0], otherWarehouseId: wh2.id,
      })
      const remoteAdminHeaders = await createBoundPdaHeaders(pool, wh2.id, 'admin-B', adminUserId)
      await require('./helpers/outboundWarehouseScope')({
        pool, http, token, randomRef, productId: prodRec.id, warehouseId: warehouse.id,
        local: ctx.adminPdaHeaders(), remote: remoteAdminHeaders(),
      })
      await require('./helpers/outboundParams')({
        http, token, warehouse, productId: prodRec.id, local: ctx.adminPdaHeaders(),
      })
      await require('./helpers/disposalWarehouseScope')({
        pool, http, token, warehouse, productId: prodRec.id,
        local: ctx.adminPdaHeaders(), remote: remoteAdminHeaders(),
      })
    }
    log.pass('§9 独立复验修复项全部验证通过')

    log.done('全部 9 组库存作业边界与复验修复闭环验收 100% 通过！')
  } finally {
    try { await unbindPrint?.() } finally { await ctx.close() }
  }
}

run().then(() => {
  process.exit(0)
}).catch((err) => {
  console.error('[INVENTORY-PDA-BOUNDARY] 失败:', err)
  process.exit(1)
})
