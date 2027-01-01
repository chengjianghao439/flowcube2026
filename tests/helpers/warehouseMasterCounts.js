'use strict'

const { interleave } = require('./interleaved-read')
const { withReadSnapshot } = require('../../backend/src/utils/readSnapshot')
const locations = require('../../backend/src/modules/locations/locations.service')

async function readCounts(pool, params) {
  return withReadSnapshot(pool, async conn => {
    let reads = 0
    const db = { query(sql, args) { reads += 1; return conn.query(sql, args) } }
    const page = await locations.findAll(params, db)
    return [page.list.length, reads]
  })
}

module.exports = async function warehouseMasterCounts({ check, create, insert, mark, pool, product, reader, remember, req, whA, whB }) {
  const zone = mark.slice(-6)
  const fields = { warehouseId: whA.id, zone, aisle: '8', rack: '47', level: '2', capacity: 37, name: mark + 'counts' }
  const full = await create('locations', { ...fields, position: '01' })
  const empty = await create('locations', { ...fields, position: '02', capacity: 0 })
  const barcode = (suffix, change = {}) => insert('inventory_containers', {
    barcode: mark + suffix, warehouse_id: whA.id, product_id: product, location_id: full.id, status: 1, remaining_qty: '3.20', ...change,
  })
  await barcode('ONE')
  await barcode('TWO', { remaining_qty: '0.01' })
  await barcode('ZERO', { remaining_qty: 0 })
  await barcode('REMOVED', { deleted_at: new Date() })
  await barcode('WAITING', { status: 4 })
  await barcode('OTHER', { warehouse_id: whB.id })
  const filter = '?warehouseId=' + whA.id + '&keyword=' + fields.name
  const include = filter + '&includeContainerCount=1'
  const list = async (user, query = include) => (await req('locations', query, 'GET', undefined, user)).data
  const expect = (label, actual, expected) => check('locations', label, actual, expected)
  expect('统计开关不能重复传', (await req('locations', include + '&includeContainerCount=1')).status, 400)
  const base = await list()
  expect('在库数仅算同仓有效非空条码', base.list.map(r => [r.id, r.containerCount]), [[full.id, 2], [empty.id, 0]])
  expect('无库存查看权限不返回条码数', (await list(reader)).list.some(r => 'containerCount' in r), false)
  expect('只选库位时省去条码统计', (await list(undefined, filter)).list.some(r => 'containerCount' in r), false)
  const exportData = user => req('export', '/locations' + include, 'GET', undefined, user)
  const file = await exportData()
  expect('导出同页容量和在库条码数', [file.capacities, file.counts], [[37, 0], [2, 0]])
  expect('无库存查看权限的导出不含条码数列', (await exportData(reader)).counts === undefined, true)
  const addSlot = (suffix, locationZone, extra = {}) => insert('warehouse_locations', {
    code: mark + suffix, zone: locationZone, warehouse_id: whA.id, name: '库位QZ%_', ...extra,
  })
  const zoneId = await addSlot('KD', 'QZ%_')
  const codeId = await addSlot('KQZ%_', 'U')
  await addSlot('KQZ99', 'U')
  await addSlot('KN', 'QZ%_', { status: 2 })
  await addSlot('KO', 'QZ%_', { warehouse_id: whB.id })
  const selection = '?warehouseId=' + whA.id + '&status=1&codeOrZone=' + encodeURIComponent(' qz%_ ')
  const selectionPage = await list(reader, selection + '&page=2&pageSize=1')
  expect('库位搜索按编码或库区匹配字面值，并按启用状态和仓库分页', [selectionPage.pagination.total, selectionPage.list.map(l => l.id)], [2, [codeId]])
  expect('只按库区匹配也返回，名称不误匹配', (await list(reader, selection + '&zone=QZ')).list.map(l => l.id), [zoneId])
  expect('导出与盘点候选库位搜索一致', (await req('export', '/locations' + selection)).codes, [mark + 'KD', mark + 'KQZ%_'])
  expect('编码或库区筛选不能重复传', (await req('locations', selection + '&codeOrZone=QZ')).status, 400)
  expect('不能用数组条件放宽库位匹配', (await req('locations', selection + '&codeOrZone[]=QZ')).status, 400)
  const page = await interleave(/FROM warehouse_locations wl[\s\S]*LIMIT \? OFFSET/, () => list(), async () => {
    await pool.query('UPDATE warehouse_locations SET name=? WHERE id=?', ['不再匹配', empty.id])
    await barcode('THREE')
  })
  expect('分页、总数、在库条码同一时点', [page.pagination.total, page.list.length, page.list[0].containerCount], [2, 2, 2])
  const changed = await list()
  expect('下次刷新看见新总数和新条码', [changed.pagination.total, changed.list[0].containerCount], [1, 3])

  for (const mod of ['locations', 'racks']) {
    const isRack = mod === 'racks'
    const table = isRack ? 'warehouse_racks' : 'warehouse_locations'
    const name = isRack ? mark + '货架' : mark + '库位'
    const rows = Array.from({ length: 501 }, (_, i) => [whA.id, mark + 'X' + String(i).padStart(3, '0'), name])
    await pool.query('INSERT INTO ' + table + '(warehouse_id,code,name) VALUES ?', [rows])
    const [created] = await pool.query('SELECT id FROM ' + table + ' WHERE warehouse_id=? AND name=? ORDER BY code', [whA.id, name])
    for (const { id } of created) remember(table, id)
    check(mod, '导出样本跨越一页', created.length, rows.length)
    const match = isRack ? /FROM warehouse_racks r[\s\S]*LIMIT \? OFFSET/ : /FROM warehouse_locations wl[\s\S]*LIMIT \? OFFSET/
    const path = '/' + mod + '?keyword=' + mark + 'X&warehouseId=' + whA.id
    if (!isRack) {
      const options = { keyword: mark + 'X', warehouseId: whA.id, pageSize: 500, includeContainerCount: true }
      expect('500 行只用一次额外的汇总查询', await readCounts(pool, options), [500, 3])
      expect('单行末页同样是三条读取', await readCounts(pool, { ...options, page: 2 }), [1, 3])
      expect('不需要库存时不查条码', await readCounts(pool, { ...options, includeContainerCount: false }), [500, 2])
      expect('空页不查条码', await readCounts(pool, { ...options, page: 3 }), [0, 2])
    }
    const last = created[500].id
    const update = () => pool.query('UPDATE ' + table + ' SET name=? WHERE id=?', [name + '已更新', last])
    const snapshot = await interleave(match, () => req('export', path), update)
    check(mod, '导出第一页后另一个连接改名，末页仍保留原名称', [snapshot.codes?.length, snapshot.names?.[500]], [501, name])
    check(mod, '下一次读取已经是新名称', (await req(mod, '/' + last)).data.name, name + '已更新')
  }
}
