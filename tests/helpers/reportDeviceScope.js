'use strict'

const routes = [
  'purchase', 'sale', 'inventory', 'pda-performance', 'wave-performance', 'warehouse-ops', 'role-workbench',
  'reconciliation', 'profit-analysis', 'avg-cost-reconciliation', 'kpi', 'purchase-price-trend',
  'sale-trade', 'purchase-trade', 'customer-profile/1', 'supplier-profile/1',
]

module.exports = async function reportDeviceScope({ req, verify, user, session, own, other, productId }) {
  const read = (path, ticket) => req('reports', '/' + path, 'GET', undefined, user, undefined, ticket)
  const summary = async ticket => {
    const report = await read('avg-cost-reconciliation?scopeWarehouseIds=' + other, ticket)
    return [report.status, report.data?.list?.filter(row => row.productId === productId)
      .map(row => [row.warehouseId, row.containerQty, row.cacheQty]).sort((a, b) => a[0] - b[0])]
  }
  const byWarehouse = async ticket => {
    const report = await read('inventory?startDate=2026-02-01&endDate=2026-03-01', ticket)
    return [report.status, report.data?.byWarehouse?.map(row => row.totalQty).sort((a, b) => a - b)]
  }
  verify('成本对账 ERP 使用账号原范围', await summary(), [200, [[own, 2, 12], [other, 7, 17]].sort((a, b) => a[0] - b[0])])
  verify('成本对账 PDA 使用本仓数量', await summary(session.sessionToken), [200, [[own, 2, 12]]])
  verify('ERP 库存分析覆盖两仓', await byWarehouse(), [200, [12, 17]])
  verify('PDA 库存分析与对账保持同仓', await byWarehouse(session.sessionToken), [200, [12]])
  for (const path of routes) {
    const result = await read(path, null)
    verify('设备读取报表需要设备会话 ' + path, [result.status, result.code], [403, 'PDA_SESSION_REQUIRED'])
  }
  return async () => {
    verify('撤销本仓后 ERP 对账只读剩余仓', await summary(), [200, [[other, 7, 17]]])
    verify('撤销本仓后 PDA 不显示其他仓的对账行', await summary(session.sessionToken), [200, []])
    verify('撤销本仓后 PDA 不显示其他仓的库存总量', await byWarehouse(session.sessionToken), [200, []])
  }
}
