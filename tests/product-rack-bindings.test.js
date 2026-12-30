'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const dbModulePath = require.resolve('../backend/src/config/db')
const rackBindingsPath = require.resolve('../backend/src/modules/racks/rack-bindings.service')
const suggestionPath = require.resolve('../backend/src/modules/inbound-tasks/inbound-tasks.suggestion')
const inventorySvcPath = require.resolve('../backend/src/modules/inventory/inventory.service')

function readOnlyPool(stubPool) {
  return {
    async getConnection() {
      return {
        async query(sql, args) {
          if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ' || sql === 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY') return []
          return stubPool.query(sql, args)
        },
        async commit() {}, async rollback() {}, release() {},
      }
    },
  }
}

function withStubbedPool(stubPool, fn) {
  const prevEntry = require.cache[dbModulePath]
  require.cache[dbModulePath] = {
    id: dbModulePath,
    filename: dbModulePath,
    loaded: true,
    exports: { pool: stubPool },
  }
  delete require.cache[rackBindingsPath]
  delete require.cache[suggestionPath]
  delete require.cache[inventorySvcPath]
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prevEntry) require.cache[dbModulePath] = prevEntry
      else delete require.cache[dbModulePath]
      delete require.cache[rackBindingsPath]
      delete require.cache[suggestionPath]
      delete require.cache[inventorySvcPath]
    })
}

function checkBindingContracts({ migrationSql, routesSrc, racksSvcSrc, locSvcSrc }) {
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS product_rack_bindings/, '341 迁移必须幂等建表')
  assert.match(migrationSql, /active_unique_guard[\s\S]*UNIQUE KEY uk_prb_active_guard/, '软删表必须用生成列 active_unique_guard 守卫活跃唯一性')
  assert.match(migrationSql, /primary_unique_guard[\s\S]*UNIQUE KEY uk_prb_primary_guard/, '主位必须用生成列 primary_unique_guard 守卫并发唯一性')
  assert.match(routesSrc, /router\.post\('\/bindings'[\s\S]*requireAnyPdaExecution[\s\S]*pdaOnly[\s\S]*pdaSessionRequired\(\)/, 'POST /racks/bindings 必须挂三道 PDA 执行门')
  assert.match(routesSrc, /router\.patch\('\/bindings\/:bindingId\/primary'[\s\S]*requireAnyPdaExecution[\s\S]*pdaOnly[\s\S]*pdaSessionRequired\(\)/, 'PATCH primary 必须挂三道 PDA 执行门')
  assert.match(routesSrc, /router\.delete\('\/bindings\/:bindingId'[\s\S]*requireAnyPdaExecution[\s\S]*pdaOnly[\s\S]*pdaSessionRequired\(\)/, 'DELETE binding 必须挂三道 PDA 执行门')
  assert.match(racksSvcSrc, /product_rack_bindings/, '货架删除前必须检查商品货架绑定引用')
  assert.match(locSvcSrc, /product_rack_bindings/, '库位删除前必须检查商品货架绑定引用')
}

test('静态契约与反向验证：341 迁移生成列、PDA 三道写门与删除保护完整', () => {
  const migrationSql = fs.readFileSync(path.join(ROOT, 'backend/src/database/341_product_rack_bindings.sql'), 'utf8')
  const routesSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/racks/racks.routes.js'), 'utf8')
  const racksSvcSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/racks/racks.service.js'), 'utf8')
  const locSvcSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/locations/locations.service.js'), 'utf8')

  checkBindingContracts({ migrationSql, routesSrc, racksSvcSrc, locSvcSrc })

  // 反向验证：破坏生成列唯一守卫或去掉 pdaOnly 时，契约检查必须失败
  assert.throws(() => checkBindingContracts({
    migrationSql: migrationSql.replaceAll('primary_unique_guard', 'removed_guard'),
    routesSrc,
    racksSvcSrc,
    locSvcSrc,
  }))
  assert.throws(() => checkBindingContracts({
    migrationSql,
    routesSrc: routesSrc.replaceAll('pdaOnly,', ''),
    racksSvcSrc,
    locSvcSrc,
  }))
})

test('移库查货与商品绑货架先按编码或条码解析，多个商品匹配时不写入', async () => {
  let candidates = [{ id: 5, code: 'P000002', name: '导轨', is_active: 1 }]
  const conn = {
    async beginTransaction() {}, async rollback() {}, release() {},
    async query(sql, args) {
      if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') return []
      if (sql.includes('FROM warehouse_racks')) return [[{ id: 10, warehouse_id: 1, code: 'A01', status: 1 }]]
      assert.match(sql, /FROM product_items/)
      if (sql.includes('barcode = ? OR code = ?')) {
        assert.match(sql, /LIMIT 2/)
        assert.deepEqual(args, ['P000002', 'P000002'])
        return [candidates]
      }
      assert.equal(candidates.length, 0, '仅无显式匹配时允许按旧数字编号解析')
      assert.match(sql, /WHERE id = \?/)
      assert.equal(Number(args[0]), 2)
      return [[{ id: 2, code: 'OLD', is_active: 1 }]]
    },
  }
  await withStubbedPool({ ...conn, async getConnection() { return conn } }, async () => {
    const lookup = () => require(inventorySvcPath).getProductByBarcode('P000002')
    const bind = () => require(rackBindingsPath).bindProductToRack({ rackId: 10, scanCode: 'P000002' },
      { userId: 1 }, { scopeWarehouseIds: [1], pdaWarehouseId: 1 })
    assert.equal((await lookup()).productId, 5)
    candidates[0].is_active = 0
    await assert.rejects(bind(), { code: 'PRODUCT_DISABLED' })
    candidates.push({ id: 7, barcode: 'P000002', is_active: 1 })
    for (const run of [bind, lookup]) {
      await assert.rejects(run(), { statusCode: 409, code: 'PRODUCT_BARCODE_AMBIGUOUS' })
    }
    candidates = []
    assert.equal((await lookup()).productId, 2)
  })
})

test('rack-bindings.service：首次绑定自动设主、重复扫幂等返回、解绑主位自动递补备选', async () => {
  const bindingsTable = []
  let nextId = 100

  const conn = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim()
      if (s.includes('FROM warehouse_racks WHERE id = ?')) {
        return [[{ id: 10, warehouse_id: 1, code: 'A01', name: '主货架', status: 1 }]]
      }
      if (s.includes('FROM warehouse_locations WHERE id = ?')) {
        return [[{ id: 20, warehouse_id: 1, code: 'A01-01-0101', rack: 'A01', status: 1 }]]
      }
      if (s.includes('FROM product_items WHERE id = ? AND deleted_at IS NULL')) {
        assert.match(s, /FOR UPDATE$/)
        return [[{ id: 5, code: 'SKU-5', name: '铝合金导轨', barcode: '690005', article_number: 'ART-5', spec: '2m', color: '银', unit: '根', is_active: 1 }]]
      }
      if (s.startsWith('SELECT id FROM product_items WHERE id = ? FOR UPDATE')) {
        return [[{ id: 5 }]]
      }
      if (s.includes('FROM product_rack_bindings WHERE id = ? AND deleted_at IS NULL') && !s.includes('JOIN')) {
        const row = bindingsTable.find(b => b.id === Number(params[0]) && !b.deleted_at)
        return [row ? [row] : []]
      }
      if (s.includes('FROM product_rack_bindings WHERE warehouse_id = ? AND product_id = ? AND deleted_at IS NULL')) {
        const rows = bindingsTable.filter(b => b.warehouse_id === Number(params[0]) && b.product_id === Number(params[1]) && !b.deleted_at)
        return [rows.map(r => ({ ...r }))]
      }
      if (s.startsWith('SELECT b.id FROM product_rack_bindings b')) {
        assert.match(s, /r\.warehouse_id = b\.warehouse_id/)
        assert.match(s, /l\.warehouse_id = b\.warehouse_id/)
        assert.match(s, /r\.status = 1 AND \(b\.location_id IS NULL OR l\.status = 1\)/)
        assert.match(s, /ORDER BY b\.id ASC LIMIT 1 FOR SHARE OF r, l NOWAIT/)
        const next = bindingsTable.find(b => !b.deleted_at && b.warehouse_id === params[0] && b.product_id === params[1]
          && (params[2] == null || b.id === params[2]))
        return [next ? [{ id: next.id }] : []]
      }
      if (s.startsWith('UPDATE product_rack_bindings SET is_primary = 0')) {
        for (const b of bindingsTable) {
          if (b.warehouse_id === Number(params[2]) && b.product_id === Number(params[3]) && !b.deleted_at) b.is_primary = 0
        }
        return [{ affectedRows: 1 }]
      }
      if (s.startsWith('UPDATE product_rack_bindings SET is_primary = 1')) {
        const row = bindingsTable.find(b => b.id === Number(params[2]) && !b.deleted_at)
        if (row) row.is_primary = 1
        return [{ affectedRows: row ? 1 : 0 }]
      }
      if (s.startsWith('UPDATE product_rack_bindings SET deleted_at = NOW()')) {
        const row = bindingsTable.find(b => b.id === Number(params[2]) && !b.deleted_at)
        if (row) {
          row.deleted_at = new Date()
          row.is_primary = 0
        }
        return [{ affectedRows: row ? 1 : 0 }]
      }
      if (s.startsWith('INSERT INTO product_rack_bindings')) {
        const id = ++nextId
        bindingsTable.push({
          id,
          warehouse_id: Number(params[0]),
          product_id: Number(params[1]),
          rack_id: Number(params[2]),
          location_id: params[3] == null ? null : Number(params[3]),
          is_primary: Number(params[4]),
          deleted_at: null,
        })
        return [{ insertId: id }]
      }
      if (s.includes('FROM product_rack_bindings b JOIN inventory_warehouses')) {
        assert.match(s, /b\.warehouse_id = \? AND b\.rack_id = \?/)
        const active = bindingsTable.filter(b => !b.deleted_at && b.warehouse_id === params[0] && b.rack_id === params[1]
          && (params[2] == null || b.location_id == null || b.location_id === params[2]))
        return [active.map(b => ({
          ...b,
          warehouse_name: '一仓',
          product_code: 'SKU-5',
          product_name: '铝合金导轨',
          product_barcode: '690005',
          article_number: 'ART-5',
          spec: '2m',
          color: '银',
          unit: '根',
          rack_code: 'A01',
          rack_name: '主货架',
          rack_barcode: 'H000010',
          rack_zone: 'A',
          location_code: b.location_id ? 'A01-01-0101' : null,
          location_barcode: b.location_id ? 'R000020' : null,
        }))]
      }
      throw new Error(`Unexpected conn SQL: ${s}`)
    },
  }
  const stubPool = {
    async getConnection() { return conn },
    async query() { throw new Error('绑定事务不得另借连接回读清单') },
  }

  await withStubbedPool(stubPool, async () => {
    const svc = require('../backend/src/modules/racks/rack-bindings.service')

    // 1) 首次绑定（整架）自动设为主位
    const first = await svc.bindProductToRack({ rackId: 10, productId: 5 }, { userId: 1, realName: '仓管' }, { scopeWarehouseIds: [1], pdaWarehouseId: 1 })
    assert.equal(first.alreadyBound, false)
    assert.equal(first.binding.isPrimary, true)
    assert.deepEqual(first.targetBindings, [first.binding])

    // 2) 同组合重复扫幂等返回，不新增行
    const dup = await svc.bindProductToRack({ rackId: 10, productId: 5 }, { userId: 1, realName: '仓管' }, { scopeWarehouseIds: [1], pdaWarehouseId: 1 })
    assert.equal(dup.alreadyBound, true)
    assert.equal(dup.binding.id, first.binding.id)
    assert.equal(bindingsTable.length, 1)

    // 3) 再绑细化库位（备选）
    const second = await svc.bindProductToRack({ rackId: 10, locationId: 20, productId: 5 }, { userId: 1, realName: '仓管' }, { scopeWarehouseIds: [1], pdaWarehouseId: 1 })
    assert.equal(second.alreadyBound, false)
    assert.equal(second.binding.isPrimary, false)
    assert.deepEqual(second.targetBindings.map(b => b.id), [first.binding.id, second.binding.id])
    assert.equal(bindingsTable.length, 2)

    // 4) 解绑原主位，备选自动递补为主位
    const unbindRes = await svc.unbindProduct(first.binding.id, { userId: 1, realName: '仓管' }, { scopeWarehouseIds: [1], pdaWarehouseId: 1 })
    assert.equal(unbindRes.promotedBindingId, second.binding.id)
    assert.equal(bindingsTable.find(b => b.id === second.binding.id).is_primary, 1)

    // 5) 跨仓设备被拦截
    await assert.rejects(
      () => svc.bindProductToRack({ rackId: 10, productId: 5 }, { userId: 1 }, { scopeWarehouseIds: [2], pdaWarehouseId: 2 }),
      /不属于当前 PDA 绑定仓库/,
    )
  })
})

test('inbound-tasks.suggestion：商品绑定主货架/库位优先于同商品聚集与空库位（含零库存场景）', async () => {
  const stubPool = {
    async query(sql) {
      const s = sql.replace(/\s+/g, ' ').trim()
      if (s.includes('FROM inbound_tasks WHERE id = ?')) {
        return [[{ id: 88, warehouse_id: 1, status: 3 }]]
      }
      if (s.includes('FROM inventory_containers WHERE id=? AND deleted_at IS NULL')) {
        return [[{ id: 901, inbound_task_id: 88, product_id: 5, warehouse_id: 1, status: 4 }]]
      }
      if (s.includes('FROM product_rack_bindings b')) {
        return [[
          { id: 1, rack_id: 10, location_id: 201, is_primary: 1, rack_code: 'A01', rack_name: '主架', rack_status: 1, location_code: 'A01-01-0101', location_status: 1 },
          { id: 2, rack_id: 11, location_id: null, is_primary: 0, rack_code: 'B02', rack_name: '备架', rack_status: 1, location_code: null, location_status: null },
        ]]
      }
      if (s.includes('FROM warehouse_locations l LEFT JOIN inventory_containers c')) {
        return [[
          { locationId: 301, locationCode: 'B02-01-0101', rackCode: 'B02', sameProductCount: 0, totalActiveCount: 0 },
        ]]
      }
      if (s.includes('SELECT location_id AS locationId, COUNT(id) AS cnt FROM inventory_containers')) {
        // 零库存：当前库位无 ACTIVE 容器，但依然优先推荐绑定主库位
        return [[]]
      }
      throw new Error(`Unexpected SQL: ${s}`)
    },
  }

  const snapshot = readOnlyPool(stubPool)
  await withStubbedPool(snapshot, async () => {
    const { getPutawaySuggestion } = require('../backend/src/modules/inbound-tasks/inbound-tasks.suggestion')
    const res = await getPutawaySuggestion(88, 901, [1])
    assert.equal(res.strategy, 'bound_location')
    assert.equal(res.suggestions.length, 2)
    assert.equal(res.suggestions[0].locationCode, 'A01-01-0101')
    assert.equal(res.suggestions[0].source, 'bound_primary_location')
    assert.equal(res.suggestions[0].rackCode, 'A01')
    assert.equal(res.suggestions[1].locationCode, 'B02-01-0101')
    assert.equal(res.suggestions[1].source, 'bound_backup_rack')
    assert.equal(res.boundRacks.length, 2)
  })
})

test('inventory.service.queryByProductKeyword：零库存商品仍返回绑定货架，有库存精确拆分可拣与锁定', async () => {
  const stubPool = {
    async query(sql) {
      const s = sql.replace(/\s+/g, ' ').trim()
      if (s.includes('FROM product_items p WHERE p.deleted_at IS NULL')) {
        return [[
          { id: 5, code: 'SKU-ZERO', name: '断货测试品', barcode: '690001', unit: '件', article_number: 'A-01', spec: null, color: null },
          { id: 6, code: 'SKU-STOCK', name: '在库测试品', barcode: '690002', unit: '箱', article_number: 'A-02', spec: null, color: null },
        ]]
      }
      if (s.includes('FROM product_rack_bindings b')) {
        return [[
          {
            id: 101, warehouse_id: 1, warehouse_name: '一仓',
            product_id: 5, product_code: 'SKU-ZERO', product_name: '断货测试品', product_barcode: '690001',
            article_number: 'A-01', spec: null, color: null, unit: '件',
            rack_id: 10, rack_code: 'A01', rack_name: '一区一号架', rack_barcode: 'H000010', rack_zone: 'A',
            location_id: 201, location_code: 'A01-01-0101', location_barcode: 'R000201',
            is_primary: 1,
          },
        ]]
      }
      if (s.includes('COUNT(*) AS container_count')) {
        assert.match(s, /GROUP BY c\.product_id/)
        return [[{ product_id: 6, container_count: 2, total_qty: '14.50', available_qty: '10.00', locked_qty: '4.50' }]]
      }
      if (s.includes('FROM inventory_containers c JOIN inventory_warehouses w')) {
        return [[
          { id: 1, barcode: 'I000001', container_type: 1, product_id: 6, warehouse_id: 1, location_id: 202, remaining_qty: 10, initial_qty: 10, unit: '箱', locked_by_task_id: null, warehouse_name: '一仓', location_code: 'B01-01-0101', locked_task_no: null },
          { id: 2, barcode: 'I000002', container_type: 1, product_id: 6, warehouse_id: 1, location_id: 203, remaining_qty: 4.5, initial_qty: 5, unit: '箱', locked_by_task_id: 99, is_locked: 1, warehouse_name: '一仓', location_code: 'B01-01-0102', locked_task_no: 'WT-0099' },
        ]]
      }
      throw new Error(`Unexpected SQL: ${s}`)
    },
  }

  await withStubbedPool(readOnlyPool(stubPool), async () => {
    const invSvc = require('../backend/src/modules/inventory/inventory.service')
    const groups = await invSvc.queryByProductKeyword({ keyword: 'SKU', scopeWarehouseIds: [1] })
    assert.equal(groups.length, 2)

    const zero = groups.find(g => g.productId === 5)
    assert.equal(zero.totalQty, 0)
    assert.equal(zero.availableQty, 0)
    assert.equal(zero.lockedQty, 0)
    assert.equal(zero.bindings.length, 1)
    assert.equal(zero.bindings[0].rackCode, 'A01')
    assert.equal(zero.bindings[0].locationCode, 'A01-01-0101')
    assert.equal(zero.bindings[0].isPrimary, true)

    const stocked = groups.find(g => g.productId === 6)
    assert.equal(stocked.totalQty, 14.5)
    assert.equal(stocked.availableQty, 10)
    assert.equal(stocked.lockedQty, 4.5)
    assert.equal(stocked.containers.length, 2)
    assert.equal(stocked.containers[1].locked, true)
    assert.deepEqual(stocked.containerPage, { page: 1, pageSize: 100, total: 2 })
  })
})

test('货架编辑提示保留同仓容器优先，商品按精确编码或条码判断，歧义时不查错货架', async () => {
  const file = require.resolve('../backend/src/modules/racks/racks.service')
  const previous = require.cache[file]
  const matches = [{ id: 3, code: 'P000002', barcode: 'I900001', is_active: 0, name: '合成件' }]
  let ids = []
  const pool = { async query(sql, args) {
    assert.match(sql, /^\s*SELECT /)
    if (sql.includes('FROM product_items') && sql.includes('barcode = ? OR code = ?')) {
      assert.equal(args[0], args[1])
      return [matches.filter(p => [p.code, p.barcode].includes(args[0]))]
    }
    if (sql.includes('FROM product_items') && sql.includes('WHERE id = ?')) {
      return [[{ id: +args[0], name: '旧件' }]]
    }
    if (sql.includes('UPPER(c.barcode)')) {
      assert.equal(args[0], 1)
      return [args[1] === 'I900002' ? [{ barcode: args[1], rack: 'A' }] : []]
    }
    assert.match(sql, /c\.status = 1 AND c\.deleted_at IS NULL/)
    assert.equal(args[0], 1)
    assert.equal(args[2], 'A')
    ids.push(Number(args[1]))
    return [[{ c: +args[1] === 3 ? 1 : 0 }]]
  } }
  delete require.cache[file]
  try {
    await withStubbedPool(pool, async () => {
      const { scanHint } = require(file)
      const hint = (scanRaw, scope = [1]) => scanHint({ warehouseId: 1, rackCode: 'A', scanRaw }, scope)
      await assert.rejects(hint('P000002', [2]), { statusCode: 403 })
      for (const raw of ['P000002', 'I900001', 'PRD003', '3']) assert.equal((await hint(raw)).kind, 'binding')
      assert.equal((await hint('P0002')).kind, 'ok')
      assert.deepEqual(ids, [3, 3, 3, 3, 2])
      ids = []
      matches.push({ id: 2, barcode: 'P000002' }, { id: 7, barcode: 'I900002' })
      await assert.rejects(hint('P000002'), { statusCode: 409, code: 'PRODUCT_BARCODE_AMBIGUOUS' })
      assert.equal((await hint('I900002')).kind, 'binding')
      assert.deepEqual(ids, [])
    })
  } finally {
    if (previous) require.cache[file] = previous
    else delete require.cache[file]
  }
})
