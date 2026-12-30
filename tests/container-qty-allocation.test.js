'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const qtyPrecision = require('../backend/src/utils/qtyPrecision')
const unitConversion = require('../backend/src/utils/unitConversion')
const AppError = require('../backend/src/utils/AppError')

const filename = path.resolve(__dirname, '../backend/src/engine/containerEngine.js')
const module_ = { exports: {} }
vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
  module: module_,
  require(id) {
    if (id === '../utils/qtyPrecision') return qtyPrecision
    if (id === '../utils/unitConversion') return unitConversion
    if (id === '../utils/AppError') return AppError
    return {}
  },
}, { filename })

function fixture(quantities) {
  const writes = []
  const selects = []
  const conn = {
    async query(sql, params) {
      if (sql.includes('FROM product_items')) return [[{id:7,name:'小数商品',allow_decimal_qty:1}]]
      if (sql.startsWith('UPDATE inventory_containers')) {
        if (sql.includes('id IN (?)')) {
          assert.match(sql, /SET remaining_qty=\?, status=\? WHERE id IN \(\?\)/)
          if (sql.includes('locked_by_task_id IS NULL')) {
            assert.match(sql, /product_id=\? AND warehouse_id=\? AND locked_by_task_id IS NULL/)
            assert.deepEqual(Array.from(params.slice(3, 5)), [7, 1])
            assert.equal(params[5].length, params[2].length)
          } else {
            assert.match(sql, /product_id=\? AND warehouse_id=\? AND locked_by_task_id=\?/)
            assert.deepEqual(Array.from(params.slice(3)), [7, 1, 3])
          }
          assert.match(sql, /transfer_order_id IS NULL/)
          assert.match(sql, /status=1 AND deleted_at IS NULL AND remaining_qty>0/)
          assert.ok(params[2].length && params[2].length <= 500)
          for (const id of params[2]) writes.push({ qty: params[0], status: params[1], id })
          return [{ affectedRows: params[2].length }]
        }
        writes.push({ qty: params[0], status: params[1], id: params[2] })
        return [{ affectedRows: 1 }]
      }
      selects.push(sql)
      if (sql.includes('AS lockedQty')) return [[{ lockedQty: 0 }]]
      assert.match(sql, /FROM inventory_containers/)
      assert.match(sql, /FOR UPDATE/)
      return [quantities.map((qty, index) => ({ id: index + 1, barcode: `B${index + 1}`, remaining_qty: qty, unit: '个' }))]
    },
  }
  return { conn, writes, selects }
}

for (const functionName of ['deductFromContainers', 'deductFromTaskLockedContainers']) {
  const deduct = module_.exports[functionName]
  const input = { productId: 7, warehouseId: 1, taskId: 3 }
  test(`${functionName}: exact decimal exhaustion marks both containers EMPTY`, async () => {
    const f = fixture([0.1, 0.2])
    const result = await deduct(f.conn, { ...input, qty: 0.3 })
    assert.deepEqual(f.writes, [{ qty: 0, status: 2, id: 1 }, { qty: 0, status: 2, id: 2 }])
    assert.equal(result[0].taken, 0.1)
    assert.equal(result[1].taken, 0.2)
    assert.equal(result[1].remainingAfter, 0)
    assert.match(f.selects[0], functionName === 'deductFromContainers' ? /locked_by_task_id IS NULL/ : /locked_by_task_id = \?/)
  })
  test(`${functionName}: availability sum and legal input noise do not cause shortage`, async () => {
    for (const [stock, qty] of [[[0.1, 0.7], 0.8], [[0.3], 0.1 + 0.2]]) {
      const f = fixture(stock)
      await deduct(f.conn, { ...input, qty })
      assert.ok(f.writes.every(row => row.qty === 0 && row.status === 2))
    }
  })
  test(`${functionName}: partial deduction has exact two-decimal remainder`, async () => {
    const f = fixture([0.2, 0.2])
    const result = await deduct(f.conn, { ...input, qty: 0.3 })
    assert.deepEqual(f.writes, [{ qty: 0, status: 2, id: 1 }, { qty: 0.1, status: 1, id: 2 }])
    assert.equal(result[1].taken, 0.1)
    assert.equal(result[1].remainingAfter, 0.1)
  })
  test(`${functionName}: actual shortage is rejected before any deduction`, async () => {
    const f = fixture([0.1, 0.2])
    await assert.rejects(() => deduct(f.conn, { ...input, qty: 0.31 }), error => error.statusCode === 400)
    assert.equal(f.writes.length, 0)
  })
  test(`${functionName}: overprecision is rejected before querying or writing`, async () => {
    const f = fixture([1])
    await assert.rejects(() => deduct(f.conn, { ...input, qty: 0.301 }), error => error.code === 'QTY_DECIMALS_EXCEEDED')
    assert.equal(f.selects.length, 0)
    assert.equal(f.writes.length, 0)
  })
}

const returnItem = { taskId: 3, itemId: 11, productId: 7, warehouseId: 1 }

function returnFixture(quantities, picks = quantities, allowDecimal = 1) {
  const selects = []
  const rows = quantities.map((qty, index) => ({
    id: index + 1, barcode: `B${index + 1}`, product_id: 7, warehouse_id: 1,
    remaining_qty: qty, status: 1, locked_by_task_id: 3,
  }))
  const conn = {
    async query(sql, params) {
      if (sql.includes('FROM product_items')) return [[{id:7,name:'小数商品',allow_decimal_qty:allowDecimal}]]
      if (sql.includes('INSERT INTO inventory_stock')) {
        assert.deepEqual([...params], [7, 1])
        assert.match(sql, /ON DUPLICATE KEY UPDATE product_id = product_id/)
        return [{ affectedRows: 1 }]
      }
      if (sql.includes('SELECT quantity FROM inventory_stock')) {
        assert.deepEqual([...params], [7, 1])
        assert.match(sql, /FOR UPDATE/)
        return [[{ quantity: quantities.reduce((total, n) => total + n, 0) }]]
      }
      if (sql.includes('FROM scan_logs')) {
        assert.match(sql, /task_id=\? AND item_id=\? AND COALESCE\(scan_purpose,1\)=1/)
        assert.match(sql, /FOR UPDATE/)
        assert.deepEqual([...params], [3, 11])
        return [picks.map((qty, index) => ({ container_id: index + 1, product_id: 7, qty }))]
      }
      // Every requested return in these fixtures is a whole original container.
      // A write here is evidence that floating residue incorrectly split one.
      assert.doesNotMatch(sql, /^\s*(INSERT|UPDATE)/, 'whole-container return must preserve original container identity')
      selects.push(sql)
      if (sql.includes('WHERE locked_by_task_id=?')) return [rows]
      if (sql.includes('FROM inventory_containers WHERE id') || sql.includes('WHERE id = ?')) {
        return [[rows.find(row => row.id === params[0])]]
      }
      throw new Error(`Unexpected SQL: ${sql}`)
    },
  }
  return { conn, selects }
}

test('return allocation of 0.3 across 0.1/0.2 keeps both original containers whole', async () => {
  const f = returnFixture([0.5, 0.2], [0.1, 0.2])
  const result = await module_.exports.reserveTaskLockedContainersForReturn(f.conn, { ...returnItem, pickedQty: 0.3, qty: 0.3 })
  assert.equal(result.length, 2)
  assert.equal(result[0].containerId, 1)
  assert.equal(result[1].containerId, 2)
  assert.equal(result[0].wholeContainer, true)
  assert.equal(result[1].wholeContainer, true)
  assert.equal(result[1].qty, 0.2)
})
test('an integer return cannot unlock two fractional original picks on an integer-only product', async () => {
  const f = returnFixture([1, 1], [0.5, 0.5], 0)
  await assert.rejects(
    module_.exports.reserveTaskLockedContainersForReturn(f.conn, { ...returnItem, pickedQty: 1, qty: 1 }),
    error => error.code === 'QTY_INTEGER_REQUIRED',
  )
})
test('direct whole-container return accepts legal floating noise without splitting', async () => {
  const f = returnFixture([0.3])
  const result = await module_.exports.splitTaskLockedContainerForReturn(f.conn, { taskId: 3, containerId: 1, qty: 0.1 + 0.2 })
  assert.equal(result.containerId, 1)
  assert.equal(result.wholeContainer, true)
  assert.equal(result.qty, 0.3)
})
test('return allocation still rejects genuine insufficiency', async () => {
  const f = returnFixture([0.5, 0.2], [0.1, 0.2])
  await assert.rejects(() => module_.exports.reserveTaskLockedContainersForReturn(f.conn, { ...returnItem, pickedQty: 0.3, qty: 0.31 }), error => error.statusCode === 409)
  const single = returnFixture([0.3])
  await assert.rejects(() => module_.exports.splitTaskLockedContainerForReturn(single.conn, { taskId: 3, containerId: 1, qty: 0.31 }), error => error.statusCode === 400)
})
test('return allocation rejects genuine third decimals before selecting stock', async () => {
  for (const name of ['reserveTaskLockedContainersForReturn', 'splitTaskLockedContainerForReturn']) {
    const f = returnFixture([0.3])
    await assert.rejects(() => module_.exports[name](f.conn, { taskId: 3, productId: 7, containerId: 1, qty: 0.301 }), error => error.code === 'QTY_DECIMALS_EXCEEDED')
    assert.equal(f.selects.length, 0)
  }
})

test('任务锁定出库的末批数量必须准确，部分扣减仍保留原箱标识和余量', async () => {
  const deduct = module_.exports.deductFromTaskLockedContainers
  const input = { productId: 7, warehouseId: 1, taskId: 3, qty: 5.03 }
  const run = async failAt => {
    const f = fixture([...Array(501).fill(0.01), 0.08, 0.12])
    const batches = []
    const conn = { async query(sql, params) {
      if (sql.startsWith('UPDATE inventory_containers')) {
        if (Array.isArray(params[2])) {
          assert.match(sql, /product_id=\? AND warehouse_id=\? AND locked_by_task_id=\? AND transfer_order_id IS NULL/)
          assert.deepEqual(Array.from(params.slice(3)), [7, 1, 3])
          batches.push(params[2].length)
        } else {
          assert.match(sql, /id=\? AND product_id=\? AND warehouse_id=\? AND locked_by_task_id=\?/)
          assert.deepEqual(Array.from(params), [0.06, 1, 502, 7, 1, 3, 0.08])
          batches.push('partial')
        }
        if (batches.length === failAt) return [{ affectedRows: 0 }]
      }
      return f.conn.query(sql, params)
    } }
    const result = await deduct(conn, input)
    assert.deepEqual(batches, [500, 1, 'partial'])
    assert.equal(result.length, 502)
    assert.equal(result.at(-1).taken, 0.02)
    assert.equal(result.at(-1).remainingAfter, 0.06)
    assert.equal(f.writes.length, 502)
    assert.deepEqual(f.writes.at(-1), { qty: 0.06, status: 1, id: 502 })
  }
  await run(null)
  for (const failAt of [1, 2, 3]) {
    await assert.rejects(run(failAt), { statusCode: 409, code: 'INVENTORY_MOVEMENT_MISMATCH' })
  }
})

test('任务出库按锁后的箱号、条码和逐箱数量复核，在写入前拒绝缺箱、多箱、串码和量差', async () => {
  const check = async (entries, qty = 0.3) => {
    const f = fixture([0.1, 0.2])
    await assert.rejects(module_.exports.deductFromTaskLockedContainers(f.conn, {
      productId: 7, warehouseId: 1, taskId: 3, qty, pickedContainers: new Map(entries),
    }), { statusCode: 409, code: 'SHIP_PICK_EVIDENCE_MISMATCH' })
    assert.deepEqual(f.writes, [])
  }
  const a = [1, { barcode: 'B1', units: 10 }], b = [2, { barcode: 'B2', units: 20 }]
  await check([])
  await check([a])
  await check([a, b, [3, { barcode: 'B3', units: 5 }]])
  await check([a, [3, b[1]]])
  await check([a, [2, { barcode: 'b2', units: 20 }]])
  await check([[1, { barcode: 'B1', units: 20 }], [2, { barcode: 'B2', units: 10 }]])
  await check([a,b], 0.2)
  const ok = fixture([0.1, 0.2])
  await module_.exports.deductFromTaskLockedContainers(ok.conn, {
    productId: 7, warehouseId: 1, taskId: 3, qty: 0.1 + 0.2, pickedContainers: new Map([b, a]),
  })
  assert.deepEqual(ok.writes.map(row => row.id), [1,2])
})

test('先进先出跨批扣减复核整箱和尾箱，任一批少行即失败', async () => {
  const deduct = module_.exports.deductFromContainers
  const run = async failAt => {
    const f = fixture([...Array(501).fill(0.01), 0.08, 0.12])
    const calls = []
    const conn = { async query(sql, params) {
      if (sql.startsWith('UPDATE inventory_containers')) {
        assert.match(sql, /locked_by_task_id IS NULL AND transfer_order_id IS NULL/)
        if (Array.isArray(params[2])) {
          calls.push(params[2].length)
          assert.match(sql, /\(id, remaining_qty, CAST\(barcode AS BINARY\)\) IN \(\?\)/)
          assert.deepEqual(Array.from(params.slice(3, 5)), [7, 1])
          assert.deepEqual(Array.from(params[5], entry => Array.from(entry)), Array.from(params[2], id => [id, 0.01, 'B' + id]))
        } else {
          calls.push('partial')
          assert.match(sql, /remaining_qty=\? AND CAST\(barcode AS BINARY\)=\?/)
          assert.deepEqual(Array.from(params), [0.06, 1, 502, 7, 1, 0.08, 'B502'])
        }
        if (calls.length === failAt) return [{ affectedRows: 0 }]
      }
      return f.conn.query(sql, params)
    } }
    const rows = await deduct(conn, { productId: 7, warehouseId: 1, qty: 5.03 })
    assert.deepEqual(calls, [500, 1, 'partial'])
    assert.equal(rows.length, 502)
    assert.equal(rows.at(-1).remainingAfter, 0.06)
    assert.equal(f.writes.length, 502)
  }
  await run(null)
  for (const n of [1, 2, 3]) {
    await assert.rejects(run(n), { statusCode: 409, code: 'INVENTORY_MOVEMENT_MISMATCH' })
  }
})
