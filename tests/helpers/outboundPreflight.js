'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { pool } = require('../../backend/src/config/db')
const engine = require('../../backend/src/engine/containerEngine')
const sale = require('../../backend/src/modules/sale/sale.service')
const outbound = require('../../backend/src/modules/stock-outbound/stock-outbound.service')

async function countStockReads(run) {
  const acquire = pool.getConnection
  let reads = 0
  pool.getConnection = async function (...args) {
    const conn = await acquire.apply(this, args)
    return new Proxy(conn, { get(target, prop) {
      if (prop === 'query') return (sql, ...args) => {
        if (/^\s*SELECT\b[^]*?\bFROM (inventory_containers|inventory_stock)\b/i.test(sql)) reads++
        return target.query(sql, ...args)
      }
      return typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop]
    } })
  }
  try { return { result: await run(), reads } } finally { pool.getConnection = acquire }
}

module.exports = async function outboundPreflight(t, { customerId, warehouseId, operator, prefix }) {
  const ids = []
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    for (let i = 0; i < 6; i++) {
      const [{ insertId: productId }] = await conn.query(
        "INSERT INTO product_items(code,name,unit,allow_decimal_qty) VALUES(?,?,'件',1)",
        [prefix + 'AP' + i, '申请单核对' + i],
      )
      ids.push(productId)
      await engine.lockStockDimension(conn, productId, warehouseId)
      const box = await engine.createContainer(conn, { productId, warehouseId, initialQty: 0.3, unit: '件',
        sourceType: engine.SOURCE_TYPE.MANUAL, sourceRefId: operator.userId, containerStatus: engine.CONTAINER_STATUS.PENDING_PUTAWAY })
      await engine.promotePendingContainerToActive(conn, box.containerId, productId, warehouseId)
      await engine.syncStockFromContainers(conn, productId, warehouseId)
    }
    await conn.commit()
  } catch (error) { await conn.rollback(); throw error } finally { conn.release() }

  const [productId] = ids
  const scope = [warehouseId]
  const create = (items, submit = true, requestKey = randomUUID()) => outbound.create({
    operator, warehouseId, items, submit, requestKey, scopeWarehouseIds: scope,
  })
  const single = { productId, quantity: 0.1 }
  const submit = order => outbound.submitOrder(order.id, scope)
  const cancel = order => outbound.cancelOrder(order.id, scope)
  const order = await sale.create({ customerId, warehouseId, operator, items: [{ productId, quantity: 0.2, unitPrice: 1 }],
    requestKey: randomUUID() })
  await sale.reserveStock(order.id, operator, [], { scopeWarehouseIds: scope, requestKey: randomUUID() })
  const stock = () => engine.getStockProjection(pool, { productId, warehouseId })
  try {
    const before = await stock()
    assert.equal(before.quantity, 0.3)
    assert.equal(before.reserved, 0.2)
    await t.test('批量现货 0.30 减去已预占 0.20 严格等于 0.10', async () => {
      const rows = await engine.getStockProjections(pool, [{ productId, warehouseId }])
      assert.equal(rows.get(`${productId}:${warehouseId}`).available, 0.1)
    })
    await t.test('同货多行超出可用量，直接下发和从草稿下发都拒绝', async () => {
      const items = [single, { productId, quantity: 0.01 }]
      await assert.rejects(create(items), /当前可用库存 0.1 不足申请量 0.11/)
      const draft = await create(items, false)
      try {
        await assert.rejects(submit(draft), /当前可用库存 0.1 不足申请量 0.11/)
        assert.deepEqual(await outbound.findById(draft.id, scope), draft)
      } finally { await cancel(draft) }
    })
    await t.test('下发前再核对仓库是否可用，拒绝后草稿可以正常取消', async () => {
      const draft = await create([single], false)
      await pool.query('UPDATE inventory_warehouses SET is_active=0 WHERE id=?', [warehouseId])
      try {
        await assert.rejects(submit(draft), { statusCode: 404 })
        assert.equal((await outbound.findById(draft.id, scope)).status, 1)
      } finally {
        await pool.query('UPDATE inventory_warehouses SET is_active=1 WHERE id=?', [warehouseId])
        await cancel(draft)
      }
    })
    await t.test('商品数量策略变化后重验', async () => {
      const draft = await create([single], false)
      await pool.query('UPDATE product_items SET allow_decimal_qty=0 WHERE id=?', [productId])
      try {
        await assert.rejects(submit(draft), { code: 'QTY_INTEGER_REQUIRED' })
      } finally {
        await pool.query('UPDATE product_items SET allow_decimal_qty=1 WHERE id=?', [productId])
        await cancel(draft)
      }
    })
    await t.test('创建和提交各一次批量读库存、一次读容器，同货多行合计恰好够用', async () => {
      const items = [...ids.map(productId => ({ productId, quantity: 0.01 })), { productId, quantity: 0.09 }]
      const direct = await countStockReads(() => create(items))
      const draft = await create(items, false)
      const issued = await countStockReads(() => submit(draft))
      await cancel(direct.result)
      await cancel(draft)
      for (const attempt of [direct, issued]) {
        assert.equal(attempt.result.status, 2)
        assert.equal(attempt.result.items.length, 7)
        assert.equal(attempt.reads, 2)
      }
    })
    await t.test('200 行草稿可保留，不能创建至少需要 201 条扫码的单据', async () => {
      const items = Array(200).fill(single)
      await cancel(await create(items, false))
      const key = randomUUID()
      await assert.rejects(create([...items, single], false, key), { statusCode: 400, code: 'OUTBOUND_ITEM_LIMIT' })
      await cancel(await create([single], false, key))
    })
    for (const [field, value] of [['unitPrice', 1.00005], ['unitPrice', 10000000000], ['quantity', 10000000000]]) {
      await t.test(`拒绝不能原样保存的 ${field}=${value}`, async () => {
        await assert.rejects(create([{ ...single, [field]: value }], false), { statusCode: 400 })
      })
    }
    assert.deepEqual(await stock(), before, '申请和取消都不扣库存、不新建或释放预占')
  } finally {
    await sale.cancel(order.id, operator, scope, randomUUID())
  }
}
