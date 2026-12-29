#!/usr/bin/env node
'use strict'

/**
 * 采购订单预计量纳入销售占库（ATP）+ 取消/短装「先解绑」拦截 —— 回归。
 *
 * 覆盖（迁移 228，2026-09-02）：
 *   1. 销售占库判定把「已提交采购单实测预计到货量」算进可用（现货 0 也能占）。
 *   2. 占库超出现货的部分记录 sale_order_expected_bindings（绑定到具体采购单）。
 *   3. 采购单取消 → 409 BINDING_SALE_DEPENDENCY 拦截，需先到销售单解除绑定。
 *   4. 释放销售占库 → 绑定作废。
 *   5. 解除绑定后采购单可正常取消。
 *
 * 依赖真实 MySQL（与其它 smoke 一致），用全新商品实例保证现货=0，测完清理。
 */

const { interleave } = require('./helpers/interleaved-read')
const { randomUUID } = require('node:crypto')

const {
  createLogger,
  prepareSmokeContext,
  dbQuery,
  login,
  randomRef,
} = require('./helpers/smokeTestKit')

async function main() {
  const log = createLogger()
  const ctx = await prepareSmokeContext()
  const { pool, http } = ctx
  try {
    const { token } = await login(ctx.http, 'smoke_admin', 'SmokeAdmin123!')
    if (!token) throw new Error('管理员登录失败')

    // ── 造无现货商品（新插入，无任何容器）＋ 一张已提交采购单（在途 5）──
    const code = `ATP${randomRef('P').replace(/-/g, '').slice(0, 10)}`
    const [prod] = await pool.query(
      "INSERT INTO product_items (code, name, unit, sale_price_a, cost_price) VALUES (?, 'ATP测试商品', '个', 20, 10)",
      [code],
    )
    const productId = Number(prod.insertId)
    const poNo = `POATP${Date.now()}`
    const [po] = await pool.query(
      `INSERT INTO purchase_orders (order_no, supplier_id, supplier_name, warehouse_id, warehouse_name, status, operator_id, operator_name, expected_date)
       VALUES (?, 1, 'Smoke供应商', ?, 'Smoke仓库', 2, 1, 'Smoke管理员', DATE_ADD(CURDATE(), INTERVAL 7 DAY))`,
      [poNo, ctx.warehouse.id],
    )
    const poId = Number(po.insertId)
    await pool.query(
      'INSERT INTO purchase_order_items (order_id, product_id, product_code, product_name, unit, quantity, unit_price, amount) VALUES (?,?,?,?,?,5,10,50)',
      [poId, productId, code, 'ATP测试商品', '个'],
    )

    // ── 建销售单 qty 5（现货 0，必须靠采购单预计量）──
    const saleResp = await http.post('/api/sale', {
      token,
      json: {
        customerId: ctx.customer.id, customerName: ctx.customer.name,
        warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name,
        items: [{ productId, productCode: code, productName: 'ATP测试商品', unit: '个', quantity: 5, unitPrice: 20 }],
      },
    })
    log.assert('★ 在途占库：建销售单成功', saleResp.ok,
      `status=${saleResp.status} ${JSON.stringify(saleResp.data?.message || '')}`)
    const saleId = saleResp.data?.data?.id
    if (!saleId) throw new Error('销售单未创建')
    const [itemRow] = await dbQuery(pool, 'SELECT id FROM sale_order_items WHERE order_id=? AND product_id=?', [saleId, productId])
    const itemId = Number(itemRow.id)

    const reservePath = `/api/sale/${saleId}/reserve`
    const headers = { 'X-Request-Key': randomUUID() }
    const expectedConflict = await http.post(reservePath, { token, headers, json: { expectedReserveFingerprint: 'a'.repeat(64) } })
    log.assert('★ 订单预览失效时整单占库拒绝', expectedConflict.status === 409 && expectedConflict.data?.code === 'SALE_RESERVATION_PREVIEW_CONFLICT', `status=${expectedConflict.status} code=${expectedConflict.data?.code}`)
    if (expectedConflict.status !== 409) throw new Error('旧预览不得写入占库')
    const [unreserved] = await dbQuery(pool, 'SELECT reserved_qty FROM sale_order_items WHERE id=?', [itemId])
    log.assert('失效预览零预占', Number(unreserved.reserved_qty) === 0, `reserved=${unreserved.reserved_qty}`)

    // 只对本脚本的串行只读请求切换 Node 进程时区，数据库连接和业务日期仍为 +08:00。
    const [poDay] = await dbQuery(pool, 'SELECT CAST(expected_date AS CHAR) AS ymd FROM purchase_orders WHERE id=?', [poId])
    async function checkPreviewDate(bound) {
      const saved = process.env.TZ
      try {
        for (const zone of ['Asia/Shanghai', 'UTC']) {
          process.env.TZ = zone
          const result = await http.get(`/api/sale/${saleId}/reserve-preview`, { token })
          const line = result.data?.data?.items?.find(item => Number(item.itemId) === itemId)
          const wh = line?.warehouses?.find(w => Number(w.warehouseId) === Number(ctx.warehouse.id))
          const actual = bound ? line?.boundExpectedDate : wh?.earliestExpectedDate
          log.assert(`${zone} ${bound ? '已绑定' : '可占'}采购交期和原始日期相同`,
            result.ok && /^\d{4}-\d{2}-\d{2}$/.test(poDay.ymd) && actual === poDay.ymd,
            `status=${result.status} expected=${poDay.ymd} actual=${actual}`)
        }
      } finally {
        if (saved === undefined) delete process.env.TZ
        else process.env.TZ = saved
      }
    }
    await checkPreviewDate(false)
    const preview = await http.get(`/api/sale/${saleId}/reserve-preview`, { token })
    const expectedReserveFingerprint = preview.data?.data?.reserveFingerprint
    log.assert('★ 从正式预览读取占库依据', /^[a-f0-9]{64}$/.test(expectedReserveFingerprint ?? ''), `status=${preview.status}`)
    const previewWh = preview.data?.data?.items?.[0]?.warehouses?.find(w => Number(w.warehouseId) === Number(ctx.warehouse.id))
    log.assert('★ 预览拆清现货可用与在途可占',
      previewWh && Number(previewWh.physicalAvailable) === 0 && Number(previewWh.expectedAvailable) === 5 && Number(previewWh.available) === 5 && /^\d{4}-\d{2}-\d{2}$/.test(previewWh.earliestExpectedDate || ''),
      JSON.stringify(previewWh))
    const json = { expectedReserveFingerprint, items: [{ id: itemId, warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name, qty: 5 }] }
    // 第二条连接在预览已读明细、尚未计算可用量时提交真实占库。
    let rv
    const during = await interleave(/FROM sale_order_items\b[^;]*\bWHERE\s+(?:i\.)?order_id\s*=\s*\?\s+ORDER BY\s+(?:i\.)?id/i,
      () => http.get('/api/sale/' + saleId + '/reserve-preview', { token }),
      async () => { rv = await http.post(reservePath, { token, headers, json }) })
    const same = during.data?.data
    const duringItem = same?.items?.find(i => Number(i.itemId) === itemId)
    const duringWh = duringItem?.warehouses.find(w => Number(w.warehouseId) === Number(ctx.warehouse.id))
    log.assert('并发占库不能拼接旧明细和新库存、绑定或事件',
      during.ok && duringItem?.reservedQty === 0 && duringItem.boundQty === 0 && duringWh?.available === 5
        && duringWh.expectedAvailable === 5 && same.reservationEventId === preview.data.data.reservationEventId
        && same.reserveFingerprint === expectedReserveFingerprint,
      JSON.stringify({ reserved: duringItem?.reservedQty, bound: duringItem?.boundQty, available: duringWh?.available, event: same?.reservationEventId }))
    const replay = await http.post(reservePath, { token, headers, json })
    log.assert('原预览与请求键重放仍可返回原成功', replay.ok, `status=${replay.status}`)
    log.assert('★ 现货 0 也可占库（采购单预计量支撑）', rv.ok,
      `status=${rv.status} ${JSON.stringify(rv.data?.message || '')}`)

    const fulfillment = await http.get(`/api/fulfillment/sale/${saleId}`, { token })
    const fItem = fulfillment.data?.data?.delivery?.items?.[0]
    log.assert('★ 查看态履约接口同步返回采购在途与绑定口径',
      fItem && Number(fItem.expectedQty) === 5 && Number(fItem.physicalAvailable) === 0 && Number(fItem.expectedAvailable) === 0 && Number(fItem.boundQty) === 5 && /^\d{4}-\d{2}-\d{2}$/.test(fItem.boundExpectedDate || ''),
      JSON.stringify(fItem))

    log.assert('履约与采购原日期相同', fItem?.boundExpectedDate === poDay.ymd)
    const [bind] = await dbQuery(pool,
      'SELECT COUNT(*) AS n FROM sale_order_expected_bindings WHERE purchase_order_id=? AND released_at IS NULL', [poId])
    log.assert('★ 超出现货部分已记录采购单绑定', Number(bind.n) > 0, `bindings=${bind.n}`)

    const auditSql = require('../backend/scripts/audit-business-consistency.cjs').checks.find(x => x.id === 'reservation_coverage').sql
    const coverage = () => dbQuery(pool, `SELECT * FROM (${auditSql}) q WHERE product_id=?`, [productId])
    log.assert('整单仅由在途支撑时无虚假现货缺口', (await coverage()).length === 0)

    const cx = await http.post(`/api/purchase/${poId}/cancel`, { token })
    log.assert('★ 采购单取消被绑定拦截（409 BINDING_SALE_DEPENDENCY）',
      cx.status === 409 && cx.data?.code === 'BINDING_SALE_DEPENDENCY',
      `status=${cx.status} code=${cx.data?.code}`)
    log.assert('拦截信息列出被占用销售单', /SO|销售单/.test(cx.data?.message || ''), cx.data?.message)

    const rl = await http.post(`/api/sale/${saleId}/release`, { token, json: { items: [{ id: itemId, qty: 5 }] } })
    log.assert('释放销售占库', rl.ok, `status=${rl.status}`)

    const [bind2] = await dbQuery(pool,
      'SELECT COUNT(*) AS n FROM sale_order_expected_bindings WHERE purchase_order_id=? AND released_at IS NULL', [poId])
    log.assert('★ 释放后绑定作废', Number(bind2.n) === 0, `bindings=${bind2.n}`)

    log.assert('释放后原在途记录不再计入预占核对', (await coverage()).length === 0)

    // 已占满时不开放补占预览，单独建立部分绑定，核对交期后按原流程释放。
    const partial = await http.post(reservePath, {
      token, headers: { 'X-Request-Key': randomUUID() },
      json: { items: [{ id: itemId, warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name, qty: 2 }] },
    })
    log.assert('部分占用在途量', partial.ok, `status=${partial.status}`)
    await checkPreviewDate(true)
    const latest = await http.get('/api/sale/' + saleId + '/reserve-preview', { token })
    const current = latest.data?.data
    const latestItem = current?.items?.find(i => Number(i.itemId) === itemId)
    log.assert('后续预览读取部分占用后的原单和采购交期',
      latest.ok && latestItem?.reservedQty === 2 && latestItem.boundQty === 2 && latestItem.remainToReserve === 3
      && latestItem.warehouses.find(w => Number(w.warehouseId) === Number(ctx.warehouse.id))?.available === 3
      && current.reservationEventId > same?.reservationEventId)
    const clear = await http.post(`/api/sale/${saleId}/release`, { token, json: { items: [{ id: itemId, qty: 2 }] } })
    log.assert('释放部分绑定后仍可取消采购', clear.ok, `status=${clear.status}`)

    const cx2 = await http.post(`/api/purchase/${poId}/cancel`, { token })
    log.assert('★ 解除绑定后采购单可取消', cx2.ok, `status=${cx2.status}`)

    // ── 多仓分仓拆行占库（原子拆行 + 金额按分守恒 + 超可用拦截 + 同仓重复拦截）──
    const wh2Code = `ATPW${Date.now().toString().slice(-6)}`
    const [wh2Res] = await pool.query(
      "INSERT INTO inventory_warehouses (code, name, is_active) VALUES (?, 'ATP分仓测试仓', 1)",
      [wh2Code],
    )
    const wh2Id = Number(wh2Res.insertId)
    const poSplit1No = `POATPS1${Date.now()}`
    const poSplit2No = `POATPS2${Date.now()}`
    const [poS1] = await pool.query(
      `INSERT INTO purchase_orders (order_no, supplier_id, supplier_name, warehouse_id, warehouse_name, status, operator_id, operator_name, expected_date)
       VALUES (?, 1, 'Smoke供应商', ?, ?, 2, 1, 'Smoke管理员', DATE_ADD(CURDATE(), INTERVAL 5 DAY))`,
      [poSplit1No, ctx.warehouse.id, ctx.warehouse.name],
    )
    const [poS2] = await pool.query(
      `INSERT INTO purchase_orders (order_no, supplier_id, supplier_name, warehouse_id, warehouse_name, status, operator_id, operator_name, expected_date)
       VALUES (?, 1, 'Smoke供应商', ?, 'ATP分仓测试仓', 2, 1, 'Smoke管理员', DATE_ADD(CURDATE(), INTERVAL 6 DAY))`,
      [poSplit2No, wh2Id],
    )
    await pool.query(
      'INSERT INTO purchase_order_items (order_id, product_id, product_code, product_name, unit, quantity, unit_price, amount) VALUES ? ',
      [[
        [Number(poS1.insertId), productId, code, 'ATP测试商品', '个', 5, 10, 50],
        [Number(poS2.insertId), productId, code, 'ATP测试商品', '个', 4, 10, 40],
      ]],
    )

    const sale2Resp = await http.post('/api/sale', {
      token,
      json: {
        customerId: ctx.customer.id, customerName: ctx.customer.name,
        warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name,
        items: [{ productId, productCode: code, productName: 'ATP测试商品', unit: '个', quantity: 7, unitPrice: 3.33 }],
      },
    })
    const sale2Id = sale2Resp.data?.data?.id
    const [item2Row] = await dbQuery(pool, 'SELECT id, amount FROM sale_order_items WHERE order_id=? AND product_id=?', [sale2Id, productId])
    const item2Id = Number(item2Row.id)

    const dupSplit = await http.post(`/api/sale/${sale2Id}/reserve`, {
      token,
      headers: { 'X-Request-Key': randomUUID() },
      json: {
        items: [{ id: item2Id, warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name, qty: 3 }],
        splits: [{ sourceItemId: item2Id, warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name, qty: 4 }],
      },
    })
    log.assert('★ 分仓重复同仓被拒绝', dupSplit.status === 400, `status=${dupSplit.status} ${dupSplit.data?.message || ''}`)

    const overAvailSplit = await http.post(`/api/sale/${sale2Id}/reserve`, {
      token,
      headers: { 'X-Request-Key': randomUUID() },
      json: {
        items: [{ id: item2Id, warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name, qty: 2 }],
        splits: [{ sourceItemId: item2Id, warehouseId: wh2Id, warehouseName: 'ATP分仓测试仓', qty: 5 }],
      },
    })
    log.assert('★ 分仓超过目标仓可用库存被拒绝并回滚', overAvailSplit.status === 400 && overAvailSplit.data?.code === 'STOCK_SHORTAGE',
      `status=${overAvailSplit.status} code=${overAvailSplit.data?.code}`)
    const rowsAfterRollback = await dbQuery(pool, 'SELECT id FROM sale_order_items WHERE order_id=?', [sale2Id])
    log.assert('超可用失败后未留下脏拆行', rowsAfterRollback.length === 1, `rows=${rowsAfterRollback.length}`)

    const splitHeaders = { 'X-Request-Key': randomUUID() }
    const splitBody = {
      items: [{ id: item2Id, warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name, qty: 3 }],
      splits: [{ sourceItemId: item2Id, warehouseId: wh2Id, warehouseName: 'ATP分仓测试仓', qty: 4 }],
    }
    const sendSplit = json => http.post(`/api/sale/${sale2Id}/reserve`, { token, headers: splitHeaders, json })
    // 在本次占库已读取明细、尚未核对分仓主档时，另一连接停用本测试专用的第二仓。
    try {
      const lostWarehouse = await interleave(/SELECT \* FROM sale_order_items WHERE order_id = \? ORDER BY id/,
        () => sendSplit(splitBody),
        () => pool.query('UPDATE inventory_warehouses SET is_active=0 WHERE id=?', [wh2Id]))
      log.assert('提交中停用的目标仓拒绝分仓占库', lostWarehouse.status === 400 && /已停用/.test(lostWarehouse.data?.message),
        'status=' + lostWarehouse.status)
      const [unchanged] = await dbQuery(pool,
        `SELECT COUNT(*) AS n, SUM(reserved_qty) AS reserved,
          (SELECT COUNT(*) FROM stock_reservations WHERE ref_id=? AND ref_type='sale_order' AND status=1) AS active,
          (SELECT COUNT(*) FROM sale_order_expected_bindings WHERE sale_order_id=? AND released_at IS NULL) AS bound
         FROM sale_order_items WHERE order_id=?`, [sale2Id, sale2Id, sale2Id])
      log.assert('目标仓停用后未留拆行、预占或采购绑定',
        Number(unchanged.n) === 1 && Number(unchanged.reserved) === 0 && Number(unchanged.active) === 0 && Number(unchanged.bound) === 0,
        JSON.stringify(unchanged))
    } finally {
      await pool.query('UPDATE inventory_warehouses SET is_active=1 WHERE id=?', [wh2Id])
    }
    const okSplit = await sendSplit(splitBody)
    const repeatedSplit = await sendSplit(splitBody)
    log.assert('原键原分仓请求仍可重放', repeatedSplit.ok, `status=${repeatedSplit.status}`)
    for (const changed of [
      { ...splitBody, splits: [{ ...splitBody.splits[0], qty: 3 }] },
      { ...splitBody, items: [{ ...splitBody.items[0], qty: 2 }] },
      { items: splitBody.items },
      { splits: splitBody.splits },
    ]) {
      const denied = await sendSplit(changed)
      log.assert('原键改拆行或原行内容必须明确冲突', denied.status === 409 && denied.data?.code === 'CHANGE_REQUEST_CONFLICT',
        `status=${denied.status} code=${denied.data?.code}`)
    }
    log.assert('★ 多仓分仓拆行占库成功', okSplit.ok, `status=${okSplit.status} ${okSplit.data?.message || ''}`)
    const splitItems = await dbQuery(pool, 'SELECT warehouse_id, quantity, reserved_qty, amount FROM sale_order_items WHERE order_id=? ORDER BY id', [sale2Id])
    const totalSplitAmount = Math.round(splitItems.reduce((s, r) => s + Number(r.amount), 0) * 100) / 100
    log.assert('★ 拆出 2 行且数量与金额按分完全守恒',
      splitItems.length === 2
      && Number(splitItems[0].quantity) === 3 && Number(splitItems[0].reserved_qty) === 3
      && Number(splitItems[1].warehouse_id) === wh2Id && Number(splitItems[1].quantity) === 4 && Number(splitItems[1].reserved_qty) === 4
      && totalSplitAmount === Number(item2Row.amount),
      JSON.stringify({ splitItems, origAmount: item2Row.amount, totalSplitAmount }))

    const rl2 = await http.post(`/api/sale/${sale2Id}/release`, { token, json: {} })
    log.assert('分仓订单释放占库成功', rl2.ok, `status=${rl2.status}`)
  } finally {
    // 清理测试数据（稳妥起见：按唯一 code 定位并清理，失败不阻塞主流程）
    try {
      const products = await dbQuery(pool, "SELECT id FROM product_items WHERE code LIKE 'ATP%' AND deleted_at IS NULL")
      for (const p of products) {
        await pool.query('DELETE FROM sale_order_expected_bindings WHERE product_id=?', [p.id])
        await pool.query('DELETE FROM stock_reservations WHERE product_id=?', [p.id])
        const saleItemPairs = await dbQuery(pool, 'SELECT order_id, id FROM sale_order_items WHERE product_id=?', [p.id])
        for (const si of saleItemPairs) {
          await pool.query('DELETE FROM sale_order_items WHERE id=?', [si.id])
          await pool.query('DELETE FROM sale_orders WHERE id=?', [si.order_id])
        }
        const poItems = await dbQuery(pool, 'SELECT order_id FROM purchase_order_items WHERE product_id=?', [p.id])
        for (const poi of poItems) {
          await pool.query('DELETE FROM purchase_order_items WHERE order_id=?', [poi.order_id])
          await pool.query('DELETE FROM purchase_orders WHERE id=?', [poi.order_id])
        }
        await pool.query('DELETE FROM inventory_stock WHERE product_id=?', [p.id])
        await pool.query('DELETE FROM product_items WHERE id=?', [p.id])
      }
      await pool.query("DELETE FROM inventory_warehouses WHERE code LIKE 'ATPW%'")
    } catch (e) {
      log.assert('清理失败（不阻断）', false, e.message)
    }
    await ctx.close()
    await require('../backend/src/config/db').pool.end()
  }
  const counts = log.summary()
  process.exitCode = counts.failed > 0 ? 1 : 0
}

main().catch((e) => {
  console.error('[ATP] 未捕获异常：', e)
  process.exitCode = 1
})
