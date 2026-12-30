'use strict'

// 用实际工作簿断言单元格类型。数值不能用 Number(单元格) 转换后再比较，以免文本参与求和被忽略。
module.exports = async function inventoryCostCells({ excel, insert, mark, own, pool, read, verify }) {
  const prefix = mark + 'VAL'
  const cases = [
    // 数量、移动均价、主档进价、预期成本、精确乘积、成本来源
    [1.23, 3.4567, 8.1, 3.4567, 4.251741, 'avg_cost'],
    [10, 0, 1.2345, 1.2345, 12.345, 'cost_price'],
    [2, null, 0, 0, 0, 'zero_fallback'],
    [0.01, 0.0001, 0, 0.0001, 0.000001, 'avg_cost'],
    [1, 1.005, 4, 1.005, 1.005, 'avg_cost'],
    [-1, null, 1.005, 1.005, -1.005, 'cost_price'],
    [9999999.99, 98765432.1234, 2, 98765432.1234, '987654320246345.678766', 'avg_cost'],
  ]
  const cacheOnly = []
  const sourceNames = { avg_cost: '当前移动均价', cost_price: '当前进价估值', zero_fallback: '当前按0估值' }
  for (const [i, [quantity, avg, cost]] of cases.entries()) {
    const code = prefix + i
    const product = await insert('product_items', {
      code, name: code, unit: '米', allow_decimal_qty: 1, avg_cost: avg, cost_price: cost, sale_price: 99,
    })
    const item = { product_id: product, warehouse_id: own }
    const stockId = await insert('inventory_stock', { ...item, quantity, reserved: 0 })
    if (i >= 5) cacheOnly.push(stockId)
    if (quantity > 0 && i < 5) {
      await insert('inventory_containers', {
        ...item, barcode: code, initial_qty: quantity, remaining_qty: quantity, unit: '米', status: 1,
      })
    }
  }
  const report = await excel('/stock?keyword=' + prefix)
  verify('库存估值工作簿行数', [report.status, report.productCodes?.length], [200, cases.length])
  for (const [i, [quantity, , , cost, value, source]] of cases.entries()) {
    const row = report.productCodes?.indexOf(prefix + i)
    verify('库存数量为数字 ' + i, report.stockNumbers?.[row], quantity)
    verify('库存单价不使用售价 ' + i, report.costs?.[row], cost)
    verify('库存价值可精确复算 ' + i, report.stockValues?.[row], value)
    verify('库存成本来源 ' + i, report.costSources?.[row], sourceNames[source])
    if (typeof value === 'string') verify('超出表格数字精度明确提醒', report.valuationNotes?.[row], '库存价值以文本保留，请单独核对')
  }
  // 负库存与极大值只测历史缓存导出，按本次插入的行号移除，避免污染随后的重算用例。
  const [removed] = await pool.query('DELETE FROM inventory_stock WHERE warehouse_id=? AND id IN (?)', [own, cacheOnly])
  verify('仅清理两条估值专用历史缓存', removed.affectedRows, 2)
  const aging = await read('/aging?keyword=' + prefix)
  verify('库龄只含实际在库', [aging.status, aging.data?.list?.length], [200, 5])
  for (const [i, [, , , cost, value, source]] of cases.slice(0, 5).entries()) {
    const row = aging.data?.list?.find(r => r.productCode === prefix + i)
    verify('库龄同成本估算 ' + i, row?.totalValue, value)
    verify('库龄返回单价与来源 ' + i, [row?.unitCost, row?.unitCostSource], [cost, source])
  }
  verify('库龄分桶不混入售价', aging.data?.buckets.reduce((n, b) => n + b.totalValue, 0), 17.601742)
}
