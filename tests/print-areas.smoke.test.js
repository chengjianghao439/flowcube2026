'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { splitSqlStatements } = require('../backend/src/database/sqlStatements')
const { provisionTestPrintClient } = require('./helpers/printClientIdentity')
const { validateTestEnvironment } = require('./helpers/testEnvironment')
validateTestEnvironment()
const { pool } = require('../backend/src/config/db')
const printers = require('../backend/src/modules/printers/printers.service')
const bindings = require('../backend/src/modules/printer-bindings/printer-bindings.service')
const racks = require('../backend/src/modules/racks/racks.service')
const locations = require('../backend/src/modules/locations/locations.service')
const plasticBoxes = require('../backend/src/modules/plastic-boxes/plastic-boxes.controller')
const products = require('../backend/src/modules/products/products.service')
const areas = require('../backend/src/modules/racks/areas')
const { resolvePrinterForJob } = require('../backend/src/modules/print-jobs/print-dispatch')
const jobs = require('../backend/src/modules/print-jobs/print-jobs.service')
const dispatch = require('../backend/src/modules/print-jobs/print-jobs.dispatch')

test('旧版五仓用途升级后只选本仓，保留停用、专用与人工分区，重复执行结果相同', async t => {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const key = randomUUID().slice(0, 12)
    const codes = Array.from({ length: 7 }, (_, i) => key + (i + 1))
    await conn.query('INSERT INTO inventory_warehouses (name,code) VALUES ?', [codes.map(code => ['升级测试', code])])
    const [warehouses] = await conn.query('SELECT id FROM inventory_warehouses WHERE code IN (?) ORDER BY code', [codes])
    const wh = [0, ...warehouses.map(w => w.id)]
    const owners = [1, 1, 2, 2, 3, 3, 4, 5, 5, 6, 6, 7, null]
    const printerCodes = owners.map((_, i) => key + '-p' + String(i + 1).padStart(2, '0'))
    const values = owners.map((n, i) => [printerCodes[i], printerCodes[i], n ? wh[n] : null, printerCodes[i], [2, 4, 6, 9].includes(i + 1) ? 0 : 1])
    await conn.query('INSERT INTO printers (name,code,warehouse_id,client_id,status) VALUES ?', [values])
    await conn.query(`INSERT INTO print_clients (client_id,hostname,warehouse_id,credential_hash,last_seen,status)
      SELECT client_id,name,warehouse_id,SHA2(UUID(),256),NOW(),1 FROM printers WHERE code IN (?)`, [printerCodes])
    const devices = async () => (await conn.query('SELECT id,status FROM printers WHERE code IN (?) ORDER BY code', [printerCodes]))[0]
    const before = await devices()
    const ids = [null, ...before.map(p => p.id)]
    const [area] = await conn.query("INSERT INTO warehouse_areas (warehouse_id,name) VALUES (?,'保留分区')", [wh[6]])
    const types = ['inventory_label', 'container_label', 'rack_label', 'pick_label', 'location_label']
    const dedicated = ['product_label', 'package_label', 'waybill']
    const legacy = [
      [1, 0, 1], [1, 1, 2], [2, 2, 4], [0, 2, 3], [3, 3, 5], [0, 3, 6],
      [4, 0, 7], [5, 0, 9], [0, 0, 8],
      [6, 0, 10], [6, 1, 11], [6, 4, 11, JSON.stringify([area.insertId])],
    ]
    await conn.query('INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code,area_ids) VALUES ?',
      [[...legacy.map(([n, type, printer, areas = null]) => [wh[n], types[type], ids[printer], printerCodes[printer - 1], areas]),
        [wh[1], 'product_label', ids[2], printerCodes[1], null],
        ...dedicated.flatMap(type => [[wh[2], type, ids[4], printerCodes[3], null], [0, type, ids[3], printerCodes[2], null]])]])
    const [product] = await conn.query("INSERT INTO product_items (code,name,unit) VALUES (?,'条码升级测试','个')", [key])
    const dir = path.join(__dirname, '../backend/src/database')
    const initial = '346_preserve_legacy_print_uses.sql'
    const correction = '348_repair_legacy_print_uses.sql'
    const replay = async file => {
      for (const statement of splitSqlStatements(fs.readFileSync(path.join(dir, file), 'utf8'))) {
        assert.match(statement.replace(/^\s*--.*$/gm, '').trim(), /^(INSERT|UPDATE)\b/i)
        await conn.query(statement)
      }
    }
    const snapshot = async () => (await conn.query(
      'SELECT id,warehouse_id,print_type,printer_id,printer_code,area_ids FROM printer_bindings WHERE printer_id IN (?) ORDER BY id', [ids.slice(1)]))[0]
    const upgrade = async () => {
      await replay(initial)
      // 夹具建在已迁移的库内。把本例的旧设备与绑定时间对齐原回执。
      await conn.query(`UPDATE printers p JOIN db_migrations m ON m.filename=?
        LEFT JOIN printer_bindings b ON b.printer_id=p.id
        SET p.updated_at=m.executed_at,b.updated_at=m.executed_at WHERE p.id IN (?)`, [initial, ids.slice(1)])
    }
    const receipt = async () => (await conn.query('SELECT id,filename,executed_at FROM db_migrations WHERE filename=?', [initial]))[0][0]
    const applied = await receipt()
    assert.ok(applied)
    const pick = async (n, jobType, options) => (await resolvePrinterForJob({ conn, warehouseId: wh[n], jobType, ...options })).printerId
    const scenario = (name, check) => t.test(name, async () => {
      await conn.query('SAVEPOINT legacy_print_case')
      try { await check() } finally { await conn.query('ROLLBACK TO SAVEPOINT legacy_print_case') }
    })
    const globalStock = async () => {
      await conn.query("UPDATE printer_bindings SET printer_id=?,printer_code=? WHERE warehouse_id=0 AND print_type='inventory_label' AND printer_id=?",
        [ids[13], printerCodes[12], ids[8]])
      await upgrade()
    }
    await scenario('346 由无仓库存机生成的公司用途不能挡住本仓库存机接替旧停用机', async () => {
      await globalStock()
      const [manual] = await conn.query("INSERT INTO warehouse_areas (warehouse_id,name) VALUES (?,'手工范围')", [wh[1]])
      await conn.query("UPDATE printer_bindings SET area_ids=JSON_ARRAY(?),updated_at=? WHERE warehouse_id=? AND print_type='container_label'",
        [manual.insertId, applied.executed_at, wh[1]])
      await replay(correction)
      assert.equal(await pick(1, 'container_label'), null)
      await conn.query("UPDATE printer_bindings SET area_ids=NULL,updated_at=? WHERE warehouse_id=? AND print_type='container_label'",
        [applied.executed_at, wh[1]])
      await replay(correction)
      assert.deepEqual([await pick(1, 'container_label'), await pick(1, 'container_label', { scopeWarehouseIds: [wh[1]] })],
        [ids[1], ids[1]])
    })
    await scenario('346 之前就有的无仓专用绑定优先于本仓库存机，即使专机还兼任公司库存用途', async () => {
      await conn.query("INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code) VALUES (0,'container_label',?,?)",
        [ids[13], printerCodes[12]])
      await globalStock()
      await conn.query("UPDATE printer_bindings SET updated_at=DATE_SUB(?,INTERVAL 1 DAY) WHERE warehouse_id=0 AND print_type='container_label'",
        [applied.executed_at])
      await replay(correction)
      assert.deepEqual([await pick(1, 'container_label'), await pick(1, 'container_label', { scopeWarehouseIds: [wh[1]] })],
        [ids[13], null])
    })
    await scenario('无仓库存机不能在重放时新增公司货架用途，本仓专机保留原槽位且只供同仓使用', async () => {
      await globalStock()
      await replay(correction)
      const routes = async () => [await pick(1, 'container_label'), await pick(1, 'container_label', { scopeWarehouseIds: [wh[1]] }),
        await pick(2, 'rack_label'), await pick(2, 'rack_label', { scopeWarehouseIds: [wh[2]] }), await pick(3, 'rack_label')]
      const first = await snapshot()
      const expected = [ids[1], ids[1], ids[3], ids[3], null]
      assert.deepEqual(await routes(), expected)
      await replay(initial)
      await replay(correction)
      assert.deepEqual(await routes(), expected)
      assert.deepEqual(await snapshot(), first)
      assert.deepEqual(first.filter(r => r.print_type === 'rack_label' && r.printer_id === ids[3]).map(r => r.warehouse_id), [0])
      assert.equal(await pick(2, 'rack_label', { scopeWarehouseIds: [wh[3]] }), null)
      await conn.query('UPDATE print_clients SET warehouse_id=? WHERE client_id=?', [wh[3], printerCodes[2]])
      assert.equal(await pick(2, 'rack_label', { scopeWarehouseIds: [wh[2], wh[3]] }), null)
    })
    await scenario('旧公司专机与仓内同机同用途已重复时原样保留', async () => {
      await conn.query("UPDATE printer_bindings SET printer_id=?,printer_code=? WHERE warehouse_id=? AND print_type='rack_label'",
        [ids[3], printerCodes[2], wh[2]])
      await globalStock()
      const rackRows = async () => (await snapshot()).filter(r => r.print_type === 'rack_label' && r.printer_id === ids[3])
      const original = await rackRows()
      assert.equal(original.length, 2)
      await replay(correction)
      await replay(initial)
      await replay(correction)
      assert.deepEqual(await rackRows(), original)
      assert.equal(await pick(2, 'rack_label', { scopeWarehouseIds: [wh[2]] }), ids[3])
    })
    await upgrade()
    const original = await snapshot()
    await scenario('产品条码、箱贴、面单接续本仓同用途公司默认，不由库存机兼任', async () => {
      await replay(correction)
      const selected = []
      for (const type of dedicated) selected.push([await pick(2, type), await pick(1, type)])
      assert.deepEqual(selected, dedicated.map(() => [ids[3], null]))
    })
    await scenario('商品打印忽略停用占位，两个仓可用时不得按在线状态猜仓', async () => {
      await replay(correction)
      const redirect = t.mock.method(pool, 'query', conn.query.bind(conn))
      try {
        const print = async scopeWarehouseIds => (await products.enqueueLabel(product.insertId, { scopeWarehouseIds }))?.printerCode ?? null
        const both = [wh[1], wh[2]]
        assert.deepEqual([await print(null), await print(both), await print([wh[1]]), await print([wh[2]])],
          [printerCodes[2], printerCodes[2], null, printerCodes[2]])
        await conn.query('UPDATE printers SET status=1 WHERE id=?', [ids[2]])
        await conn.query('UPDATE print_clients SET last_seen=DATE_SUB(NOW(),INTERVAL 2 MINUTE) WHERE client_id=?', [printerCodes[1]])
        assert.deepEqual([await print(null), await print(both), await print([wh[2]])], [null, null, printerCodes[2]])
        await conn.query('UPDATE print_clients SET revoked_at=NOW() WHERE client_id=?', [printerCodes[1]])
        assert.equal(await print(both), printerCodes[2])
      } finally { redirect.mock.restore() }
    })
    await scenario('散件盒打印仅有无仓默认时限仓回复未入队并留失败记录，不限仓和限仓同仓仍可入队', async () => {
      await replay(correction)
      await conn.query("INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code) VALUES (0,'container_label',?,?)",
        [ids[13], printerCodes[12]])
      const barcodes = ['BA', 'BB', 'BC'].map(prefix => prefix + key)
      await conn.query('INSERT INTO inventory_containers (barcode,container_type,product_id,warehouse_id,status,initial_qty,remaining_qty,source_type) VALUES ?',
        [barcodes.map(code => [code, 2, product.insertId, wh[7], 1, 0, 0, 'manual'])])
      const [boxes] = await conn.query('SELECT id FROM inventory_containers WHERE barcode IN (?) ORDER BY barcode', [barcodes])
      const redirect = t.mock.method(pool, 'query', conn.query.bind(conn))
      try {
        const print = async (box, warehouseIds, expected) => {
          const req = { params: { id: box.id }, user: { warehouseIds } }
          const res = { status(code) { assert.equal(code, 200); return this }, json(body) { return body.data } }
          const response = await plasticBoxes.printLabel(req, res, error => { throw error })
          const [rows] = await conn.query("SELECT id,status,printer_id FROM print_jobs WHERE ref_type='inventory_container' AND ref_id=? AND job_type='container_label'", [box.id])
          assert.equal(rows.length, 1)
          assert.deepEqual([rows[0].status, rows[0].printer_id], [expected ? 0 : 3, expected])
          assert.deepEqual([response.queued, response.jobId], [Boolean(expected), expected ? rows[0].id : null])
        }
        await print(boxes[0], [wh[7]], null)
        await print(boxes[1], null, ids[13])
        await conn.query("INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code) VALUES (?,'container_label',?,?)",
          [wh[7], ids[12], printerCodes[11]])
        await print(boxes[2], [wh[7]], ids[12])
      } finally { redirect.mock.restore() }
    })
    await scenario('真正无仓的公司默认只兼容未改动的旧占位，不能绕过限仓、分区及后续手工设置', async () => {
      await conn.query(`UPDATE printer_bindings SET printer_id=?,printer_code=?,updated_at=?
        WHERE warehouse_id=0 AND print_type='rack_label' AND printer_id=?`,
        [ids[13], printerCodes[12], applied.executed_at, ids[3]])
      await replay(correction)
      const resolve = options => pick(2, 'rack_label', options)
      assert.equal(await resolve(), ids[13])
      assert.equal(await resolve({ scopeWarehouseIds: [wh[2]] }), null)
      // 货架和库位入口使用 pool。只替换连接归属，真实读取和入队 SQL 都在本例回滚事务里。
      await conn.query('INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code,updated_at) VALUES ?',
        [[[0, 'location_label', ids[13], printerCodes[12], applied.executed_at],
          [wh[2], 'location_label', ids[4], printerCodes[3], applied.executed_at]]])
      const [rack] = await conn.query('INSERT INTO warehouse_racks (warehouse_id,code,barcode) VALUES (?,?,?)',
        [wh[2], key, 'H' + key])
      const [location] = await conn.query('INSERT INTO warehouse_locations (warehouse_id,code,barcode) VALUES (?,?,?)',
        [wh[2], key, 'R' + key])
      const redirect = t.mock.method(pool, 'query', conn.query.bind(conn))
      try {
        const print = async scopeWarehouseIds => [
          await racks.enqueuePrintLabel(rack.insertId, { scopeWarehouseIds }),
          await locations.enqueuePrintLabel(location.insertId, { scopeWarehouseIds }),
        ]
        assert.deepEqual((await print([wh[2]])).map(job => job?.id ?? null), [null, null])
        assert.deepEqual((await print(null)).map(job => job?.printerCode), [printerCodes[12], printerCodes[12]])
      } finally { redirect.mock.restore() }
      const [restrictedArea] = await conn.query("INSERT INTO warehouse_areas (warehouse_id,name) VALUES (?,'手工选区')", [wh[2]])
      await conn.query("UPDATE printer_bindings SET area_ids=JSON_ARRAY(?),updated_at=? WHERE warehouse_id=? AND print_type='rack_label'",
        [restrictedArea.insertId, applied.executed_at, wh[2]])
      assert.equal(await resolve(), null)
      await conn.query("UPDATE printer_bindings SET area_ids=NULL,updated_at=DATE_ADD(?,INTERVAL 2 HOUR) WHERE warehouse_id=? AND print_type='rack_label'",
        [applied.executed_at, wh[2]])
      assert.equal(await resolve(), null)
    })
    for (const [printer, name] of [[1, '重新启用库存机'], [2, '停用专用机'], [3, '调整公司默认机']]) {
      await scenario(`346 之后只${name}，旧绑定不应触发自动扩充`, async () => {
        await conn.query('UPDATE printers SET status=1-status,updated_at=? WHERE id=?', [applied.executed_at, ids[printer]])
        await conn.query('UPDATE printers SET status=1-status,updated_at=DATE_ADD(?,INTERVAL 2 HOUR) WHERE id=?', [applied.executed_at, ids[printer]])
        await replay(correction)
        const rows = await snapshot()
        const type = printer === 3 ? 'rack_label' : 'container_label'
        assert.equal(rows.some(r => r.warehouse_id === wh[1] && r.print_type === type && r.printer_id === ids[1]), false)
        if (printer === 3) assert.equal(rows.some(r => r.warehouse_id === wh[2] && r.print_type === type && r.printer_id === ids[3]), false)
      })
    }
    // 缺少时间证据时不应猜测旧用途。仅在本连接的保存点内暂时隐藏回执，随后核对原行。
    await conn.query('SAVEPOINT no_print_receipt')
    try {
      await conn.query('UPDATE db_migrations SET filename=? WHERE id=? AND filename=?', [key + '-hidden.sql', applied.id, initial])
      assert.equal(await receipt(), undefined)
      await replay(correction)
      assert.deepEqual(await snapshot(), original)
    } finally {
      await conn.query('ROLLBACK TO SAVEPOINT no_print_receipt')
      assert.deepEqual(await receipt(), applied)
    }
    await replay(correction)
    const result = await snapshot()
    const actual = []
    for (const warehouseId of wh.slice(1, 6)) {
      const selected = []
      for (const jobType of types) {
        const { printerId } = await resolvePrinterForJob({ conn, warehouseId, jobType })
        selected.push(printerId == null ? null : ids.indexOf(printerId))
      }
      actual.push(selected)
    }
    assert.deepEqual(actual, [
      [1, 1, 1, 1, 1], [null, null, 3, null, null], [null, null, null, 5, null],
      [7, 7, 7, 7, 7], [8, 8, 8, 8, 8],
    ])
    const manual = result.filter(r => r.warehouse_id === wh[6] && [types[1], types[4]].includes(r.print_type))
    assert.deepEqual(manual.map(r => [r.printer_id, r.area_ids]), [[ids[11], null], [ids[11], [area.insertId]]])
    assert.deepEqual(await devices(), before)
    await replay(initial)
    await replay(correction)
    assert.deepEqual(await snapshot(), result)
    // 346 后新设的设备只接库存用途。旧设备主动解绑后，没有占位证据，348 不得猜测补回。
    await conn.query(`INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code,updated_at)
      SELECT ?,'inventory_label',?,?,DATE_ADD(executed_at, INTERVAL 2 HOUR) FROM db_migrations WHERE filename=?`,
      [wh[7], ids[12], printerCodes[11], initial])
    await conn.query("DELETE FROM printer_bindings WHERE warehouse_id=? AND printer_id=? AND print_type='location_label'", [wh[4], ids[7]])
    const edited = await snapshot()
    assert.equal(edited.filter(r => r.warehouse_id === wh[7]).length, 1)
    assert.equal(edited.some(r => r.warehouse_id === wh[4] && r.print_type === 'location_label'), false)
    await replay(correction)
    assert.deepEqual(await snapshot(), edited)
  } finally {
    await conn.rollback()
    conn.release()
  }
})

test('分区绑定、同名设备、整批领取和断线保护', async t => {
  const key = randomUUID().slice(0, 12)
  const [wh] = await pool.query('INSERT INTO inventory_warehouses (name, code) VALUES (?, ?)', ['分区测试', key])
  const warehouseId = wh.insertId
  const scope = [warehouseId]
  const clients = [key + 'a', key + 'b']
  t.after(async () => {
    try {
      for (const table of ['print_jobs', 'printer_bindings', 'printers', 'warehouse_locations', 'warehouse_racks', 'warehouse_areas', 'stock_init_batches']) {
        await pool.query('DELETE FROM ' + table + ' WHERE warehouse_id=?', [warehouseId])
      }
      await pool.query('DELETE FROM print_clients WHERE client_id IN (?)', [clients])
      await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [warehouseId])
    } finally { await pool.end() }
  })
  await t.test('虚拟打印机新建与改仓核对目标存在性，保留停用仓和无仓旧值', async sub => {
    const [old] = await pool.query('INSERT INTO inventory_warehouses(name, code, deleted_at) VALUES (?,?,NOW())', ['已删仓', key + 'x'])
    const [off] = await pool.query('INSERT INTO inventory_warehouses(name, code, is_active) VALUES (?,?,0)', ['停用仓', key + 'y'])
    const targets = [old.insertId, off.insertId]
    const codes = [key + 'm', key + 'n', key + 'o']
    const created = []
    sub.after(async () => {
      if (created.length) await pool.query('DELETE FROM printers WHERE id IN (?)', [created])
      await pool.query('DELETE FROM inventory_warehouses WHERE id IN (?)', [targets])
    })
    const input = { name: '合成虚拟机', code: codes[0], type: 1, warehouseId: old.insertId }
    const all = [warehouseId, ...targets]
    await assert.rejects(printers.create(input, scope), { code: 'WAREHOUSE_SCOPE_DENIED' })
    await assert.rejects(printers.create(input, all), { statusCode: 404 })
    const item = await printers.create({ ...input, warehouseId: String(warehouseId) }, scope)
    created.push(item.id)
    assert.equal(item.warehouseId, warehouseId)
    await assert.rejects(printers.update(item.id, { warehouseId: old.insertId }, all), { statusCode: 404 })
    assert.equal((await printers.findById(item.id, scope)).warehouseId, warehouseId)
    assert.equal((await printers.update(item.id, { warehouseId: off.insertId }, all)).warehouseId, off.insertId)
    assert.equal((await printers.update(item.id, { warehouseId: '', description: '保留兼容' })).warehouseId, null)
    for (const [i, value] of [null, ''].entries()) {
      const global = await printers.create({ ...input, code: codes[i + 1], warehouseId: value })
      created.push(global.id)
      assert.equal(global.warehouseId, null)
      await assert.rejects(printers.update(global.id, { warehouseId }, scope), { code: 'WAREHOUSE_SCOPE_DENIED' })
    }
  })
  const [a, b] = await Promise.all(clients.map(clientId => provisionTestPrintClient(pool, { warehouseId, clientId })))
  const area = name => areas.save({ warehouseId, name, status: 1 }, scope)
  const east = await area('东区')
  const west = await area('西区')
  const rack = await racks.create({ warehouseId, code: 'X', areaId: east.id }, scope)
  assert.equal(rack.zone, '东区')
  const jobType = 'rack_label'
  const local = (identity, ids) => printers.bindLocal({ name: '同名机', type: 1, warehouseId, uses: [{ type: jobType, areaIds: ids }] }, scope, identity)
  await assert.rejects(local(a.identity, [east.id]), { code: 'PRINT_AREA_UNCOVERED' })
  const first = await local(a.identity, null)
  await t.test('旧版只指定同一台打印机，也不能把指定区域误报为默认全仓', async () => {
    await printers.setUses(first.id, [{ type: jobType, areaIds: [east.id, west.id] }], scope)
    await assert.rejects(bindings.bind(jobType, first.id, 0), { statusCode: 409, code: 'PRINT_BINDING_MANAGED_BY_WAREHOUSE' })
    await printers.setUses(first.id, [{ type: jobType, areaIds: null }], scope)
  })
  const second = await local(b.identity, [west.id])
  assert.notEqual(first.id, second.id)
  await assert.rejects(local(a.identity, null), { code: 'PRINTER_ALREADY_BOUND' })
  await t.test('另一台电脑已设置用途时，旧空快照既不能清空，也不能在重绑时覆盖', async () => {
    const stale = { warehouseId, clientId: clients[1], name: '同名机', type: 1, uses: [] }
    const expected = { ...stale, uses: [{ type: jobType, areaIds: [west.id] }] }
    const changed = [{ type: jobType, areaIds: null }]
    await assert.rejects(printers.setUses(second.id, [], scope, null, stale), { code: 'PRINT_BINDING_CHANGED' })
    await assert.rejects(printers.bindLocal({
      printerId: second.id, name: '旧配置不能覆盖', type: 1, warehouseId, uses: changed, expectedBinding: stale,
    }, scope, b.identity), { code: 'PRINT_BINDING_CHANGED' })
    assert.equal((await printers.findById(second.id, scope)).name, '同名机')
    const [prior] = await pool.query('SELECT area_ids FROM printer_bindings WHERE printer_id=?', [second.id])
    assert.deepEqual(prior, [{ area_ids: [west.id] }])
    for (const previous of [{ ...expected, name: '原打印机' }, { ...expected, type: 2 }]) {
      await assert.rejects(printers.setUses(second.id, changed, scope, null, previous), { code: 'PRINT_BINDING_CHANGED' })
    }
    const outcomes = await Promise.allSettled([changed, []].map(uses => printers.setUses(second.id, uses, scope, null, expected)))
    assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal(outcomes.find(r => r.status === 'rejected').reason.code, 'PRINT_BINDING_CHANGED')
    await printers.setUses(second.id, expected.uses, scope)
  })
  const set = (id, areaIds) => printers.setUses(id, [{ type: jobType, areaIds }], scope)
  await set(first.id, [east.id])
  await assert.rejects(set(first.id, [west.id]), { code: 'PRINT_AREA_UNCOVERED' })
  await assert.rejects(printers.update(second.id, { status: 0 }, scope), { code: 'PRINT_AREA_UNCOVERED' })
  await assert.rejects(printers.remove(first.id, scope), { code: 'PRINT_AREA_UNCOVERED' })
  await assert.rejects(area('北区'), { code: 'PRINT_AREA_UNCOVERED' })
  await pool.query('INSERT INTO stock_init_batches (batch_no,warehouse_id,mode,status) VALUES (?,?,"opening",1)', [key, warehouseId])
  const north = await area('北区')
  assert.match(north.warning, /北区/)
  await set(second.id, [west.id, north.id])
  const route = (areaId) => resolvePrinterForJob({ warehouseId, jobType, areaIds: [areaId] })
  assert.equal((await route(east.id)).printerId, first.id)
  await t.test('停用及异常状态均不派单，同用途不得跨区接替', async () => {
    try {
      await pool.query('UPDATE printers SET status=0 WHERE id=?', [first.id])
      assert.equal((await route(east.id)).printerId, null)
      await pool.query('UPDATE printers SET status=2 WHERE id=?', [first.id])
      assert.equal((await route(east.id)).printerId, null)
    } finally {
      await pool.query('UPDATE printers SET status=1 WHERE id=?', [first.id])
    }
  })
  assert.equal((await route(west.id)).printerId, second.id)
  assert.equal((await route(-1)).printerId, null)
  assert.equal((await resolvePrinterForJob({ warehouseId, jobType, areaIds: [east.id, west.id] })).printerId, null)
  const printed = await jobs.enqueueRackLabelJob({ rackId: rack.id })
  assert.equal(printed.printerCode, first.code)
  await pool.query('DELETE FROM print_jobs WHERE id=?', [printed.id])
  const [location] = await pool.query('INSERT INTO warehouse_locations (warehouse_id,code,rack,zone) VALUES (?,?,?,?)',
    [warehouseId, key, rack.code, '旧编码区'])
  const fromLocation = () => resolvePrinterForJob({ warehouseId, jobType, sources: [{ ref_type: 'warehouse_location', ref_id: location.insertId }] })
  assert.equal((await fromLocation()).printerId, first.id)
  await racks.update(rack.id, { areaId: west.id }, scope)
  assert.equal((await fromLocation()).printerId, second.id)
  await areas.save({ id: west.id, warehouseId, name: '西侧', status: 1 }, scope)
  const [[updated]] = await pool.query('SELECT code,zone FROM warehouse_locations WHERE id=?', [location.insertId])
  assert.deepEqual(updated, { code: key, zone: '旧编码区' })
  const currentRack = await racks.findById(rack.id, scope)
  assert.equal(currentRack.barcode, rack.barcode)
  assert.equal(currentRack.zone, '西侧')
  assert.equal((await fromLocation()).printerId, second.id)
  await assert.rejects(areas.save({ id: west.id, warehouseId, name: '西侧', status: 0 }, scope), { code: 'AREA_IN_USE' })
  await pool.query('UPDATE stock_init_batches SET status=3 WHERE warehouse_id=? AND batch_no=?', [warehouseId, key])
  await assert.rejects(set(second.id, [west.id]), { code: 'PRINT_AREA_UNCOVERED' })
  const other = await printers.bindLocal({ name: '另一台', type: 2, warehouseId, uses: [{ type: 'waybill', areaIds: null }] }, scope, a.identity)
  assert.equal((await resolvePrinterForJob({ jobType: 'waybill', warehouseId })).printerId, other.id)
  assert.equal((await resolvePrinterForJob({ jobType: 'package_label', warehouseId, scopeWarehouseIds: [] })).printerId, null)
  await set(second.id, null)
  // 同一仓的两位管理者并发收窄范围，不能各自假定另一台仍然覆盖北区。
  await set(first.id, null)
  const race = await Promise.allSettled([set(first.id, [east.id]), set(second.id, [west.id])])
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(race.find(r => r.status === 'rejected').reason.code, 'PRINT_AREA_UNCOVERED')
  await set(second.id, null)
  await set(first.id, [east.id])
  assert.equal((await resolvePrinterForJob({ warehouseId, jobType, areaIds: [east.id, west.id] })).printerId, second.id)
  const held = () => jobs.create({ warehouseId, jobType, printerId: first.id, manualHold: true, title: '区域测试', contentType: 'zpl', content: '^XA^XZ' })
  const ids = [(await held()).id, (await held()).id]
  const release = () => jobs.releaseManualPrintJobs(ids, { scopeWarehouseIds: scope })
  await Promise.all([release(), release()])
  const more = await held()
  await jobs.releaseManualPrintJobs([more.id], { scopeWarehouseIds: scope, batchAnchorId: ids[0] })
  ids.push(more.id)
  const assigned = async () => (await pool.query('SELECT DISTINCT printer_id FROM print_jobs WHERE id IN (?)', [ids]))[0].map(r => r.printer_id)
  assert.deepEqual(await assigned(), [first.id])
  assert.equal((await resolvePrinterForJob({ warehouseId, jobType })).printerId, second.id)
  await assert.rejects(printers.remove(first.id, scope), { code: 'PRINTER_BUSY' })
  await pool.query('UPDATE print_clients SET last_seen=DATE_SUB(NOW(), INTERVAL 2 MINUTE) WHERE client_id=?', [clients[0]])
  await dispatch.rerouteWaitingJobs()
  assert.deepEqual(await assigned(), [second.id])
  const claim = identity => dispatch.claimClientJobs({ identity, limit: 1 })
  assert.deepEqual(await claim(a.identity), [])
  const [one] = await claim(b.identity)
  assert.ok(one)
  await pool.query('UPDATE print_clients SET last_seen=IF(client_id=?,NOW(),DATE_SUB(NOW(),INTERVAL 2 MINUTE)) WHERE client_id IN (?)', [clients[0], clients])
  await dispatch.rerouteWaitingJobs()
  assert.deepEqual(await assigned(), [second.id])
  const claims = (await Promise.all([claim(b.identity), claim(b.identity), claim(b.identity)])).flat()
  assert.deepEqual([one.id, ...claims.map(j => j.id)].sort(), [...ids].sort())
  await pool.query("UPDATE print_jobs SET status=3, error_message='print client went offline' WHERE id=?", [one.id])
  const again = await jobs.releaseManualPrintJobs([one.id], { scopeWarehouseIds: scope })
  assert.deepEqual(again.failedIds, [one.id])
  assert.deepEqual(await claim(b.identity), [])

  const eastRack = await racks.create({ warehouseId, code: 'Y', areaId: east.id }, scope)
  const markOnline = (index = 0) => pool.query(
    'UPDATE print_clients SET last_seen=IF(client_id=?,NOW(),DATE_SUB(NOW(),INTERVAL 2 MINUTE)) WHERE client_id IN (?)',
    [clients[index], clients],
  )
  const row = (rackId, batch = randomUUID(), status = 0, reason = 'binding') => [
    second.id, warehouseId, jobType, reason, rackId ? 'warehouse_rack' : null, rackId,
    batch, '改派测试', 'zpl', '^XA^XZ', status,
  ]
  const insert = async rows => {
    const [result] = await pool.query(
      'INSERT INTO print_jobs (printer_id,warehouse_id,job_type,dispatch_reason,ref_type,ref_id,dispatch_batch,title,content_type,content,status) VALUES ?',
      [rows],
    )
    return result.insertId
  }
  const assignments = async batch => {
    const [rows] = await pool.query('SELECT printer_id FROM print_jobs WHERE dispatch_batch=? ORDER BY id', [batch])
    return rows.map(r => r.printer_id)
  }
  const cleanup = () => pool.query('DELETE FROM print_jobs WHERE warehouse_id=? AND title=?', [warehouseId, '改派测试'])

  for (const blocked of [49, 50, 51, 100]) {
    await t.test(`前 ${blocked} 批不匹配时，后续两张东区标签整批轮到，下一周期回到队首`, async t => {
      t.after(cleanup)
      const target = randomUUID()
      const head = randomUUID()
      const stats = require('../backend/src/utils/runtimeStats')
      const before = await stats.snapshot()
      const waiting = [row(rack.id, head), ...Array.from({ length: blocked - 1 }, () => row(rack.id))]
      await insert([...waiting, row(eastRack.id, target), row(eastRack.id, target)])
      await markOnline()
      for (let i = 0; i < Math.floor(blocked / 50); i++) {
        assert.equal(await dispatch.rerouteWaitingJobs(), 0)
        assert.deepEqual(await assignments(target), [second.id, second.id])
      }
      assert.equal(await dispatch.rerouteWaitingJobs(), 2)
      assert.deepEqual(await assignments(target), [first.id, first.id])
      const after = await stats.snapshot()
      assert.equal(after.print.scannedBatches - before.print.scannedBatches, blocked + 1)
      assert.equal(after.print.unmatchedBatches - before.print.unmatchedBatches, blocked)
      assert.equal(after.print.reroutedBatches - before.print.reroutedBatches, 1)
      assert.equal(after.print.reroutedRows - before.print.reroutedRows, 2)
      const [[remaining]] = await pool.query(
        'SELECT COUNT(*) AS n FROM print_jobs WHERE warehouse_id=? AND status=0 AND printer_id=? AND ref_type=? AND ref_id=?',
        [warehouseId, second.id, 'warehouse_rack', rack.id],
      )
      assert.equal(Number(remaining.n), blocked)
      await pool.query('UPDATE print_jobs SET ref_id=? WHERE dispatch_batch=?', [eastRack.id, head])
      assert.equal(await dispatch.rerouteWaitingJobs(), 1)
      assert.deepEqual(await assignments(head), [first.id])
      // 完成本周期，后续子用例从队首开始。
      for (let i = 1; i < Math.ceil(blocked / 50); i++) assert.equal(await dispatch.rerouteWaitingJobs(), 0)
    })
  }

  await t.test('只有覆盖所有来源的在线机才能接单，保护待手动、已过期和部分已领取的批次', async t => {
    t.after(cleanup)
    const mixed = randomUUID(), claimed = randomUUID(), expired = randomUUID()
    const heldBatch = randomUUID(), manual = randomUUID(), unknown = randomUUID()
    await insert([
      row(eastRack.id, mixed), row(rack.id, mixed),
      row(eastRack.id, claimed), row(eastRack.id, claimed, 1),
      row(eastRack.id, expired), row(eastRack.id, expired), row(eastRack.id, heldBatch, 4),
      row(eastRack.id, manual, 0, 'manual'), row(null, unknown),
      row(eastRack.id, null, 0, 'load_balance'),
    ])
    await pool.query('UPDATE print_jobs SET dispatched_at=NOW(),claimed_client_id=? WHERE dispatch_batch=? AND status=1', [clients[1], claimed])
    await pool.query('UPDATE print_jobs SET expires_at=DATE_SUB(NOW(),INTERVAL 1 MINUTE) WHERE dispatch_batch=? ORDER BY id LIMIT 1', [expired])
    await markOnline()
    assert.equal(await dispatch.rerouteWaitingJobs(), 2)
    assert.deepEqual(await assignments(mixed), [second.id, second.id])
    assert.deepEqual(await assignments(claimed), [second.id, second.id])
    assert.deepEqual(await assignments(expired), [second.id, second.id])
    for (const batch of [heldBatch, manual]) assert.deepEqual(await assignments(batch), [second.id])
    assert.deepEqual(await assignments(unknown), [first.id])
    const [single] = await pool.query('SELECT printer_id FROM print_jobs WHERE warehouse_id=? AND dispatch_batch IS NULL AND title=?', [warehouseId, '改派测试'])
    assert.deepEqual(single, [{ printer_id: first.id }])
  })

  await t.test('异仓的同名在线机不能认领，原机恢复后保留原分配', async t => {
    const [extra] = await pool.query('INSERT INTO inventory_warehouses (name, code) VALUES (?, ?)', ['异仓测试', key + 'x'])
    const extraId = extra.insertId
    const extraClient = key + 'x'
    t.after(async () => {
      await cleanup()
      await pool.query('DELETE FROM printer_bindings WHERE warehouse_id=?', [extraId])
      await pool.query('DELETE FROM printers WHERE warehouse_id=?', [extraId])
      await pool.query('DELETE FROM print_clients WHERE client_id=?', [extraClient])
      await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [extraId])
    })
    const remote = await provisionTestPrintClient(pool, { warehouseId: extraId, clientId: extraClient })
    const remotePrinter = await printers.bindLocal({ name: '同名机', type: 1, warehouseId: extraId, uses: [{ type: jobType, areaIds: null }] }, [extraId], remote.identity)
    const batch = randomUUID()
    await insert([row(rack.id, batch)])
    await markOnline()
    assert.equal(await dispatch.rerouteWaitingJobs(), 0)
    assert.deepEqual(await assignments(batch), [second.id])
    assert.deepEqual(await claim(remote.identity), [])
    await pool.query('UPDATE print_jobs SET ref_id=? WHERE dispatch_batch=?', [eastRack.id, batch])
    let restored = false
    const hook = interceptQueries(t, async (sql, execute) => {
      if (/FROM print_clients\b/i.test(sql) && /FOR UPDATE/i.test(sql)) {
        await pool.query('UPDATE print_clients SET last_seen=NOW() WHERE client_id=?', [clients[1]])
        restored = true
      }
      return execute()
    })
    assert.equal(await dispatch.rerouteWaitingJobs(), 0)
    hook.mock.restore()
    assert.equal(restored, true)
    assert.deepEqual(await assignments(batch), [second.id])
    await cleanup()

    const both = [warehouseId, extraId]
    const take = async (identity, scopeWarehouseIds) => (await dispatch.claimClientJobs({
      identity, scopeWarehouseIds, limit: 10,
    })).map(job => job.id)
    const wrong = (batch, reason, status = 0, rackId = eastRack.id) => {
      const entry = row(rackId, batch, status, reason)
      entry[0] = remotePrinter.id
      return entry
    }
    const clear = () => pool.query('DELETE FROM print_jobs WHERE printer_id IN (?) AND title=?',
      [[first.id, second.id, remotePrinter.id], '改派测试'])
    await t.test('重试按实际打印机复核范围，限仓不能重启无仓或异仓失败任务，合法重试不受影响', async t => {
      const assign = async id => {
        await pool.query('UPDATE printers SET warehouse_id=? WHERE id=?', [id, remotePrinter.id])
        await pool.query('UPDATE print_clients SET warehouse_id=? WHERE client_id=?', [id, extraClient])
      }
      t.after(async () => { await clear(); await assign(extraId) })
      await assign(null)
      const id = await insert([wrong(null, 'explicit', 3, null)])
      await assert.rejects(jobs.retry(id, [warehouseId]), { code: 'WAREHOUSE_SCOPE_DENIED' })
      assert.equal((await jobs.findById(id)).status, 3)
      assert.equal((await jobs.retry(id, null)).status, 0)
      await clear()
      await assign(extraId)
      const mismatched = await insert([wrong(null, 'explicit', 3, null)])
      await assert.rejects(jobs.retry(mismatched, [warehouseId]), { code: 'WAREHOUSE_SCOPE_DENIED' })
      await assert.rejects(jobs.retry(mismatched, both), { code: 'PRINT_WAREHOUSE_MISMATCH' })
      assert.equal((await jobs.findById(mismatched)).status, 3)
      const local = await insert([row(null, null, 3, 'explicit')])
      const editor = await pool.getConnection()
      try {
        await editor.beginTransaction()
        await editor.query('SELECT id FROM printers WHERE id=? FOR UPDATE', [second.id])
        await assert.rejects(jobs.retry(local, [warehouseId]), { code: 'PRINT_JOB_STATE_CONFLICT' })
        assert.equal((await jobs.findById(local)).status, 3)
      } finally {
        await editor.rollback()
        editor.release()
      }
      assert.equal((await jobs.retry(local, [warehouseId])).status, 0)
    })
    for (const userScope of [both, null]) {
      await t.test(`${userScope ? '双仓' : '不限仓'}电脑只领取本仓任务，只有异仓旧任务时不开事务`, async t => {
        t.after(clear)
        await insert([wrong(randomUUID(), 'explicit')])
        const localRow = wrong(randomUUID(), 'explicit')
        localRow[1] = extraId
        const localId = await insert([localRow])
        const claimed = await take(remote.identity, userScope)
        await insert([wrong(randomUUID(), 'explicit')])
        let locked = false
        const watch = interceptQueries(t, (sql, execute) => {
          if (/FOR UPDATE/i.test(sql)) locked = true
          return execute()
        })
        const pending = await take(remote.identity, userScope)
        watch.mock.restore()
        assert.deepEqual({ claimed, pending, locked }, { claimed: [localId], pending: [], locked: false })
      })
    }
    for (const target of ['电脑', '打印机']) {
      await t.test(`轻查后${target}换仓时按锁内归属拒领，归属恢复后可领取原任务`, async t => {
        const move = id => target === '电脑'
          ? pool.query('UPDATE print_clients SET warehouse_id=? WHERE client_id=?', [id, clients[1]])
          : pool.query('UPDATE printers SET warehouse_id=? WHERE id=?', [id, second.id])
        t.after(async () => { await move(warehouseId); await clear() })
        const id = await insert([row(eastRack.id)])
        const query = pool.query.bind(pool)
        let moved = false
        const change = t.mock.method(pool, 'query', async (sql, ...args) => {
          const result = await query(sql, ...args)
          if (!moved && /FROM print_jobs j/.test(sql)) {
            moved = true
            await move(extraId)
          }
          return result
        })
        const claimed = await take(b.identity, both)
        change.mock.restore()
        assert.equal(moved, true)
        assert.deepEqual(claimed, [])
        await move(warehouseId)
        assert.deepEqual(await take(b.identity, both), [id])
      })
    }
    await t.test('在线错仓机的未领取批次按区域改派，指定、未知、部分领取和过期批次保留原记录', async t => {
      t.after(clear)
      const auto = randomUUID(), manual = randomUUID(), unknown = randomUUID(), partial = randomUUID(), expired = randomUUID()
      const single = await insert([wrong(null, 'load_balance')])
      await insert([
        wrong(auto, 'binding'), wrong(auto, 'binding'), wrong(manual, 'explicit'), wrong(unknown, null),
        wrong(partial, 'binding'), wrong(partial, 'binding', 1), wrong(expired, 'binding'),
      ])
      await pool.query('UPDATE print_jobs SET expires_at=DATE_SUB(NOW(),INTERVAL 1 MINUTE) WHERE dispatch_batch=?', [expired])
      await markOnline()
      await pool.query('UPDATE print_clients SET last_seen=NOW() WHERE client_id=?', [extraClient])
      assert.equal(await dispatch.rerouteWaitingJobs(), 3)
      assert.deepEqual(await assignments(auto), [first.id, first.id])
      assert.deepEqual(await assignments(partial), [remotePrinter.id, remotePrinter.id])
      for (const batch of [manual, unknown, expired]) assert.deepEqual(await assignments(batch), [remotePrinter.id])
      assert.deepEqual(await take(remote.identity, both), [])
      const claimed = await take(a.identity, both)
      assert.equal(claimed.length, 3)
      assert.ok(claimed.includes(single))
    })
    await t.test('无仓任务仍可由不限仓账号领取，限仓账号不得领取', async t => {
      t.after(clear)
      const unbound = wrong(randomUUID(), 'explicit', 0, null)
      unbound[1] = null
      const id = await insert([unbound])
      assert.deepEqual(await take(remote.identity, both), [])
      assert.deepEqual(await take(remote.identity, null), [id])
    })
  })

  // 仅观察本子用例借到的连接，SQL 和事务均由隔离 MySQL 执行。
  function interceptQueries(t, observe) {
    const acquire = pool.getConnection.bind(pool)
    return t.mock.method(pool, 'getConnection', async (...args) => {
      const conn = await acquire(...args)
      const query = conn.query.bind(conn)
      conn.query = (sql, ...params) => observe(sql, () => query(sql, ...params), conn.threadId, query)
      return conn
    })
  }

  await t.test('备用机在选机后改区时，不能把东区标签交给已改为西区的打印机', async t => {
    t.after(async () => { await cleanup(); await set(first.id, [east.id]) })
    const batch = randomUUID()
    await insert([row(eastRack.id, batch)])
    await markOnline()
    let changed = false
    const hook = interceptQueries(t, async (sql, execute) => {
      const result = await execute()
      if (!changed && /FROM printer_bindings b\b/i.test(sql) && !/FROM print_jobs/i.test(sql)) {
        changed = true
        // 另一连接提交已改区的夹具。只写绑定行，避免配置页空闲检查因小表全扫描等在本测试持有的任务锁上。
        const [change] = await pool.query(
          'UPDATE printer_bindings SET area_ids=JSON_ARRAY(?) WHERE printer_id=? AND warehouse_id=? AND print_type=?',
          [west.id, first.id, warehouseId, jobType],
        )
        assert.equal(change.affectedRows, 1)
      }
      return result
    })
    assert.equal(await dispatch.rerouteWaitingJobs(), 0)
    hook.mock.restore()
    assert.equal(changed, true)
    assert.deepEqual(await assignments(batch), [second.id])
    assert.deepEqual(await claim(a.identity), [])
  })

  await t.test('备用机被配置事务锁定时先跳过，释放后下一周期重新选机', async t => {
    t.after(cleanup)
    const batch = randomUUID()
    await insert([row(eastRack.id, batch)])
    await markOnline()
    const editor = await pool.getConnection()
    try {
      await editor.beginTransaction()
      await editor.query('SELECT id FROM printers WHERE id=? FOR UPDATE', [first.id])
      assert.equal(await dispatch.rerouteWaitingJobs(), 0)
      assert.deepEqual(await assignments(batch), [second.id])
    } finally {
      await editor.rollback()
      editor.release()
    }
    assert.equal(await dispatch.rerouteWaitingJobs(), 1)
    assert.deepEqual(await assignments(batch), [first.id])
  })

  await t.test('选机后有一张过期时整批回滚，后续批次提交，下一周期仅重试未改派的批次', async t => {
    t.after(cleanup)
    const broken = randomUUID(), next = randomUUID()
    await insert([row(eastRack.id, broken), row(eastRack.id, broken), row(eastRack.id, next)])
    await markOnline()
    let injected = false
    const hook = interceptQueries(t, async (sql, execute, _threadId, query) => {
      if (!injected && /UPDATE print_jobs SET printer_id=/i.test(sql)) {
        // 在同一事务中模拟选机期间跨过截止时间。该注入也应随改派回滚。
        await query('UPDATE print_jobs SET expires_at=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE dispatch_batch=? ORDER BY id LIMIT 1', [broken])
        injected = true
      }
      return execute()
    })
    await assert.rejects(dispatch.rerouteWaitingJobs(), err => {
      assert.ok(err instanceof AggregateError)
      assert.deepEqual(err.errors.map(e => e.message), ['改派批次状态已变化'])
      return true
    })
    hook.mock.restore()
    assert.deepEqual(await assignments(broken), [second.id, second.id])
    assert.deepEqual(await assignments(next), [first.id])
    assert.equal(await dispatch.rerouteWaitingJobs(), 2)
    assert.deepEqual(await assignments(broken), [first.id, first.id])
  })

  for (const claimFirst of [true, false]) {
    await t.test(`${claimFirst ? '领取' : '改派'}先取得锁时，两个连接只能成功领取一次`, async t => {
      t.after(cleanup)
      const batch = randomUUID()
      const id = await insert([row(eastRack.id, batch)])
      await markOnline()
      // 两边均执行真实 SQL。先得锁的一方等到另一方发出锁请求才继续，避免依赖 sleep。
      const locked = Promise.withResolvers()
      const competing = Promise.withResolvers()
      const connections = new Set()
      const hook = interceptQueries(t, async (sql, execute, threadId) => {
        const pending = execute()
        if (!/FROM print_clients\b/i.test(sql) || !/FOR UPDATE/i.test(sql)) return pending
        connections.add(threadId)
        if (connections.size > 1) {
          competing.resolve()
          return pending
        }
        const result = await pending
        locked.resolve()
        await competing.promise
        return result
      })
      const original = () => claim(b.identity)
      const reroute = () => dispatch.rerouteWaitingJobs()
      const [lead, follow] = claimFirst ? [original, reroute] : [reroute, original]
      const leading = lead().finally(() => { locked.resolve(); competing.resolve() })
      const following = locked.promise.then(follow).finally(competing.resolve)
      const results = await Promise.allSettled([leading, following])
      hook.mock.restore()
      for (const result of results) if (result.status === 'rejected') throw result.reason
      assert.equal(connections.size, 2)
      const [claimed, moved] = (claimFirst ? results : results.reverse()).map(result => result.value)
      assert.equal(moved, claimFirst ? 0 : 1)
      const all = [...claimed, ...await claim(a.identity), ...await claim(b.identity)]
      assert.deepEqual(all.map(job => job.id), [id])
      assert.deepEqual(await assignments(batch), [claimFirst ? second.id : first.id])
      await markOnline(claimFirst ? 0 : 1)
      assert.equal(await dispatch.rerouteWaitingJobs(), 0)
      assert.deepEqual(await claim(a.identity), [])
      assert.deepEqual(await claim(b.identity), [])
    })
  }
})
