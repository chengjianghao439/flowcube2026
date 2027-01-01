'use strict'

const { interleave } = require('./interleaved-read')

module.exports = async function inventoryLogReads({ excel, insert, mark, own, other, pool, read, token, verify }) {
  const code = mark + 'MOV'
  const id = await insert('product_items', { code, name: code, unit: '米', allow_decimal_qty: 1 })
  const filter = '?warehouseId=' + own + '&productId=' + id + '&startDate=2026-03-02&endDate=2026-03-02'
  const list = () => read('/logs' + filter)
  const download = () => excel('/inventory-logs' + filter)
  const movement = (type, quantity, before, after, unitPrice = null, at = '2026-03-02 02:03:05') => insert('inventory_logs', {
    warehouse_id: own, product_id: id, type, quantity, before_qty: before, after_qty: after, unit_price: unitPrice, created_at: at,
  })
  await movement(1, 4.25, 0, 4.25, 1.2345, '2026-03-02 02:03:04')
  const first = await interleave(/FROM inventory_logs l[\s\S]*ORDER BY l.created_at DESC/, list, () => movement(2, 1, 4.25, 3.25, 0))
  verify('流水明细读取之后另一连接出库，不混入本页总数',
    [first.status, first.data?.list.length, first.data?.pagination.total], [200, 1, 1])
  // 历史出库已带符号，调整也包括撤回和移位等类型。读取层保留原始记载，不能只凭类型改成净增减。
  await movement(2, -0.25, 3.25, 3)
  await movement(3, 1, 3, 2)
  await movement(3, -0.01, 2, 1.99)
  const current = await list()
  verify('后续读取含并发出库，同秒按行号倒序', [current.data?.pagination.total, current.data?.list.map(r => r.quantity)],
    [5, [-0.01, 1, -0.25, 1, 4.25]])
  verify('历史流水保留零价与缺价差异', current.data?.list.map(r => r.unitPrice), [null, null, null, 0, 1.2345])
  const report = await download()
  verify('导出调整不误写成盘点', report.logTypes, ['调整', '调整', '出库', '出库', '入库'])
  verify('导出流水保留秒', [report.times?.[0], report.times?.[4]], ['2026-03-02 02:03:05', '2026-03-02 02:03:04'])
  verify('导出流水使用基本单位', report.units, Array(5).fill('米'))
  verify('导出流水数量保留原始方向与精度', report.signedRaw, [-0.01, 1, -0.25, 1, 4.25])
  verify('导出流水变动前是数值', report.beforeQty, [2, 3, 3.25, 4.25, 0])
  verify('导出流水变动后是数值', report.afterQty, [1.99, 2, 3, 3.25, 4.25])
  verify('导出单价区别缺价和零价', [report.prices?.[2] ?? null, report.prices?.[3], report.prices?.[4]], [null, 0, 1.2345])
  await insert('inventory_logs', {
    warehouse_id: other, product_id: id, type: 1, quantity: 7.77, before_qty: 0, after_qty: 7.77,
  })
  // 模拟旧数据缺失关联主档。只移除本用例创建的商品，流水仍按原仓授权。
  const [removed] = await pool.query('DELETE FROM product_items WHERE id=? AND code=?', [id, code])
  verify('已模拟缺档历史流水', removed.affectedRows, 1)
  const orphan = await list()
  verify('缺档不丢原仓流水', [orphan.data?.list.length, orphan.data?.pagination.total, orphan.data?.list[0]?.productId], [5, 5, id])
  const missing = await download()
  verify('缺档明确标识并带出原商品编号', [missing.productCodes?.length, missing.productCodes?.[0], missing.productNames?.[0]],
    [5, '#' + id, '商品档案缺失'])
  const both = '/inventory-logs?productId=' + id
  verify('缺档时 ERP 保留原两仓', (await excel(both)).productCodes?.length, 6)
  verify('缺档时设备只见原仓', (await excel(both, token)).signedRaw, report.signedRaw)
}
