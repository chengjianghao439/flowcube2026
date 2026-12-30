'use strict'

// 同一个受限账号以 ERP、单仓设备和缺会话的设备读取实际 Excel。此处只使用测试库的两仓与临时商品。
module.exports = async function inventoryFilters({ code, insert, mark, own, other, pool, productId, req, session, user, verify }) {
  const read = path => req('inventory', path, 'GET', undefined, user)
  const excel = (path, token) => req('export', path, 'GET', undefined, user, undefined, token)
  const root = await insert('product_categories', { code: mark + 'P', name: mark + 'P', level: 1, path: '' })
  const child = await insert('product_categories', { code: mark + 'S', name: mark + 'S', level: 2, parent_id: root, path: String(root) })
  const leaf = await insert('product_categories', { code: mark + 'D', name: mark + 'D', level: 3, parent_id: child, path: root + '/' + child })
  const codes = [], items = []
  for (const [i, category] of [root, child, leaf].entries()) {
    const itemCode = mark + 'FX' + i
    codes.push(itemCode)
    const item = await insert('product_items', { code: itemCode, name: itemCode, category_id: category, unit: '件' })
    items.push(item)
    const wh = i === 1 ? other : own
    const key = { product_id: item, warehouse_id: wh }
    await insert('inventory_stock', { ...key, quantity: 4 + i, reserved: 0 })
    await insert('inventory_containers', {
      ...key, barcode: itemCode, initial_qty: 4 + i, remaining_qty: 4 + i, unit: '件', status: 1,
    })
  }
  const token = session.sessionToken
  for (const [query, expected] of [
    ['keyword=' + code, [code, code]],
    ['productId=' + productId, [code, code]],
    ['keyword=' + mark + 'FX', codes],
    ['categoryId=' + root, codes],
    ['categoryId=' + child, codes.slice(1)],
    ['categoryId=' + leaf, codes.slice(2)],
    ['warehouseId=' + own + '&categoryId=' + root, [codes[0], codes[2]]],
    ['categoryId=' + root + '&keyword=' + code, []],
    ['categoryId=' + child + '&keyword=' + codes[2], [codes[2]]],
  ]) {
    const overview = await read('/overview?' + query)
    const download = await excel('/stock?' + query)
    const rows = overview.data?.list || []
    verify('总览命中 ' + query, [overview.status, rows.map(r => r.productCode).sort()], [200, expected])
    verify('库存表同筛选 ' + query, [download.status, download.productCodes?.slice().sort()], [200, expected])
    const amounts = rows.map(r => [r.productCode, r.warehouseName, r.onHand]).sort()
    verify('导出与总览每个商品仓的数量一致 ' + query,
      download.productCodes?.map((c, i) => [c, download.warehouses[i], download.quantities[i]]).sort(), amounts)
  }
  const { interleave } = require('./interleaved-read')
  const selectSubtree = () => excel('/stock?categoryId=' + child)
  const moveLeaf = category => pool.query('UPDATE product_items SET category_id=? WHERE id=?', [category, items[2]])
  try {
    const snapshot = await interleave(/SELECT id, path FROM product_categories/, selectSubtree, () => moveLeaf(root))
    verify('导出读完分类后另一连接移动商品，库存仍读同一时点', snapshot.productCodes?.sort(), codes.slice(1))
    verify('下次请求看见移动后的结果', (await selectSubtree()).productCodes, [codes[1]])
  } finally {
    await moveLeaf(leaf)
  }
  for (const [date, qty] of [['2026-02-28', 2], ['2026-03-01', 7]]) {
    const filter = '?productId=' + productId + '&startDate=' + date + '&endDate=' + date + '&type=1'
    verify('流水列表北京时间单日 ' + date, (await read('/logs' + filter)).data?.list.map(r => r.quantity), [qty])
    verify('流水表北京时间单日 ' + date, (await excel('/inventory-logs' + filter)).changes, [qty])
  }
  verify('按产品导出保留两仓展示缓存', (await excel('/stock?productId=' + productId)).quantities?.sort((a, b) => a - b), [12, 17])
  verify('精确查询现货仍然取两仓容器', (await read('/stock?productIds=' + productId)).data?.list.map(r => r.quantity).sort((a, b) => a - b), [2, 7])
  for (const [name, field, quantity] of [['stock', 'quantities', 12], ['inventory-logs', 'changes', 2]]) {
    const path = '/' + name + '?productId=' + productId
    const fromDevice = await excel(path, token)
    verify('PDA 导出仅设备仓 ' + name, [fromDevice.status, fromDevice[field]], [200, [quantity]])
    verify('PDA 指定别仓无行 ' + name, (await excel(path + '&warehouseId=' + other, token)).productCodes, [])
    verify('PDA 缺会话不得导出 ' + name, (await excel(path, '')).status, 403)
  }
  await require('./inventoryAgingReads')({ insert, mark, own, other, pool, read, req, token, user, verify })
  await require('./inventoryLogReads')({ excel, insert, mark, own, other, pool, read, token, verify })
  await require('./inventoryCostCells')({ excel, insert, mark, own, pool, read, verify })
  for (const [list, report, fields] of [
    ['overview', 'stock', ['warehouseId', 'categoryId']],
    ['logs', 'inventory-logs', ['warehouseId', 'productId', 'type']],
  ]) {
    for (const field of fields) {
      for (const suffix of ['=abc', '=1e1', '=1.2', '=0', '=9007199254740992', '[]=3', '=2&' + field + '=3']) {
        const query = '?' + field + suffix
        verify('库存列表拒绝无效筛选 ' + list + query, (await read('/' + list + query)).status, 400)
        verify('导出拒绝无效筛选 ' + report + query, (await excel('/' + report + query)).status, 400)
      }
    }
  }
  for (const query of ['productId=2.2', 'productId=abc', 'productId[]=2', 'keyword=x&keyword=y', 'keyword[]=z']) {
    verify('总览不扩大范围 ' + query, (await read('/overview?' + query)).status, 400)
    verify('库存表不扩大范围 ' + query, (await excel('/stock?' + query)).status, 400)
  }
  for (const query of ['startDate=2026-02-29', 'endDate=2026-01-31bad', 'startDate=2026-02-02&endDate=2026-01-01',
    'startDate[]=2026-02-01', 'endDate=2026-01-01&endDate=2026-02-01']) {
    verify('流水列表不接受非法日期 ' + query, (await read('/logs?' + query)).status, 400)
    verify('流水表不接受非法日期 ' + query, (await excel('/inventory-logs?' + query)).status, 400)
  }
}
