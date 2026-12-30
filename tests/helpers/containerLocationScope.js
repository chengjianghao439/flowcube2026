'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const inventory = require('../../backend/src/modules/inventory/inventory.service')
const racks = require('../../backend/src/modules/racks/racks.service')

module.exports = async function verifyContainerLocations(t, pool) {
  const tag = 'CL' + randomUUID().slice(0, 8).toUpperCase()
  const insert = async (sql, args) => Number((await pool.query(sql, args))[0].insertId)
  const warehouse = code => insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [code, tag])
  const a = await warehouse(tag + 'A'), b = await warehouse(tag + 'B')
  const productId = await insert("INSERT INTO product_items(code,name,unit) VALUES (?,?,'件')", [tag, tag])
  const code = tag + 'R'
  const rack = wh => insert('INSERT INTO warehouse_racks(warehouse_id,code) VALUES (?,?)', [wh, code])
  const rackA = await rack(a), rackB = await rack(b)
  const loc = (wh, suffix) => insert('INSERT INTO warehouse_locations(warehouse_id,code,rack) VALUES (?,?,?)', [wh, tag + suffix, code])
  const same = await loc(a, 'A'), other = await loc(b, 'B')
  const barcode = 'I' + Date.now()
  const box = async (bar, status) => insert(
    `INSERT INTO inventory_containers(barcode,warehouse_id,product_id,status,initial_qty,remaining_qty,location_id,source_type)
     VALUES (?,?,?,?,3.25,3.25,?,'container_split')`,
    [bar, a, productId, status, other],
  )
  const active = await box(barcode, 1), pending = await box(barcode + '2', 4)
  t.after(async () => {
    await pool.query('DELETE FROM inventory_containers WHERE id IN (?)', [[active, pending]])
    await pool.query('DELETE FROM warehouse_locations WHERE id IN (?)', [[same, other]])
    await pool.query('DELETE FROM warehouse_racks WHERE id IN (?)', [[rackA, rackB]])
    await pool.query('DELETE FROM product_items WHERE id=?', [productId])
    await pool.query('DELETE FROM inventory_warehouses WHERE id IN (?)', [[a, b]])
  })
  const local = { scopeWarehouseIds: [a], warehouseId: a, productId }
  const device = { scopeWarehouseIds: [a, b], pdaWarehouseId: a }
  const hint = scanRaw => racks.scanHint({ warehouseId: a, rackCode: code, scanRaw }, [a])
  const detail = row => [row.warehouseId, row.locationId, row.locationCode]
  const lists = async () => {
    const [row] = await inventory.getContainers(local)
    const single = await inventory.queryByProduct(local)
    const [group] = await inventory.queryByProductKeyword({ keyword: tag, ...local })
    return [row, single.containers[0], group.containers[0]].map(r => [r.locationCode, r.remainingQty])
  }
  const split = async () => (await inventory.listPendingConfirmContainersOp([a, b], { pdaWarehouseId: a, page: 1, pageSize: 20 })).list[0]

  await t.test('扫描详情不能显示库外库位编号及编码，双仓授权也不能错配', async () => {
    assert.deepEqual(detail(await inventory.getContainerByBarcode(barcode, [a])), [a, null, null])
    assert.deepEqual(detail((await inventory.queryByBarcode(barcode, { scopeWarehouseIds: [a, b] }))[0]), [a, null, null])
  })
  await t.test('查商品、找货和库存容器隐藏外仓库位，但仍看见本仓余量', async () => {
    assert.deepEqual(await lists(), Array(3).fill([null, 3.25]))
  })
  await t.test('查同码货架不能把外仓库位算在本仓架上', async () => {
    const result = await inventory.queryByRack(code, device)
    assert.equal(result.summary.containerCount, 0)
    assert.deepEqual(result.containers, [])
  })
  await t.test('建架提示不根据外仓库位判断已上架', async () => {
    assert.deepEqual([(await hint(barcode)).kind, (await hint(tag)).kind], ['ok', 'ok'])
  })
  await t.test('待确认新条码也只给本仓库位', async () => {
    assert.deepEqual(detail(await split()), [a, null, null])
  })
  await t.test('正常同仓定位保留，停用库位的存货仍可找回', async () => {
    await pool.query('UPDATE inventory_containers SET location_id=? WHERE id IN (?)', [same, [active, pending]])
    assert.deepEqual(detail(await split()), [a, same, tag + 'A'])
    assert.deepEqual(detail(await inventory.getContainerByBarcode(barcode, [a])), [a, same, tag + 'A'])
    assert.deepEqual(detail((await inventory.queryByBarcode(barcode, local))[0]), [a, same, tag + 'A'])
    assert.deepEqual([(await hint(barcode)).kind, (await hint(tag)).kind], ['binding', 'binding'])
    await pool.query('UPDATE warehouse_locations SET status=2 WHERE id=?', [same])
    assert.deepEqual(await lists(), Array(3).fill([tag + 'A', 3.25]))
    const result = await inventory.queryByRack(code, device)
    assert.equal(result.summary.containerCount, 1)
    assert.equal(result.containers[0].containerId, active)
  })
  await require('./pendingContainerReads')({ t, pool, insert, a, b, active, pending, productId, tag, barcode })
  await require('./splitConfirmLocation')({ t, pool, insert, a, b, other, same, tag })
}
