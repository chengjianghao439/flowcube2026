'use strict'

const routes = [
  'purchase', 'sale', 'sale/1/packing-list', 'sale-trade', 'purchase-trade', 'reconciliation',
  'inbound-tasks', 'transfer', 'purchase-returns', 'sale-returns', 'waybills', 'disposals', 'abc',
  'credit-overrides', 'picking-waves', 'plastic-boxes', 'sorting-bins', 'profit-analysis',
  'purchase-price-trend', 'stockcheck', 'warehouse-tasks',
]

// 比对真实工作簿、页面明细及汇总，跨仓明细不能只凭销售单头放行。
module.exports = async function exportDeviceScope({ req, verify, user, session, own, other, productId, insert, mark }) {
  const customer = await insert('sale_customers', { code: mark, name: mark })
  const supplier = await insert('supply_suppliers', { code: mark, name: mark })
  const add = async (type, suffix, warehouse, balance, lineWarehouse) => {
    const no = mark + suffix
    const order = { order_no: no, warehouse_id: warehouse, warehouse_name: mark, total_amount: balance,
      operator_id: user, operator_name: mark }
    let id = null
    if (warehouse && type === 1) id = await insert('purchase_orders', { ...order, supplier_id: supplier, supplier_name: mark })
    if (warehouse && type === 2) {
      id = await insert('sale_orders', { ...order, customer_id: customer, customer_name: mark })
      if (lineWarehouse) await insert('sale_order_items', {
        order_id: id, product_id: productId, product_code: mark, product_name: mark, unit: '件', quantity: 1,
        warehouse_id: lineWarehouse,
      })
    }
    await insert('payment_records', { type, order_id: id, order_no: no, party_name: mark, total_amount: balance,
      paid_amount: 0, balance, status: 1, settlement_type: 2 })
    return [no, balance]
  }
  const p1 = await add(1, 'P1', own, 11.19)
  const p2 = await add(1, 'P2', other, 22.29)
  const s1 = await add(2, 'S1', own, 10.01, own)
  const s2 = await add(2, 'S2', other, 20.02, other)
  const mixed = await add(2, 'S3', own, 30.03, other)
  await add(1, 'P4', null, 41.04)
  await add(2, 'S4', null, 40.04)
  const read = (mod, path, ticket) => req(mod, '/' + path, 'GET', undefined, user, undefined, ticket)
  const compare = async (label, ticket, purchases, sales) => {
    for (const [type, expected] of [[1, purchases], [2, sales]]) {
      const title = label + (type === 1 ? '应付' : '应收')
      const path = 'reconciliation?type=' + type + '&partyName=' + mark + '&scopeWarehouseIds=' + other
      const report = await read('reports', path, ticket)
      const totals = report.data?.summary
      const sum = expected.reduce((n, [, balance]) => n + Math.round(balance * 100), 0) / 100
      verify(title + '汇总', [report.status, totals?.totalRecords, totals?.balance], [200, expected.length, sum])
      verify(title + '明细', report.data?.list.map(row => [row.orderNo, row.balance]).sort(), expected)
      const book = await read('export', path, ticket)
      const rows = book.statementOrders?.map((no, i) => [no, book.statementBalances[i]]).sort()
      verify(title + ' Excel 单号与余额', [book.status, rows], [200, expected])
    }
  }
  await compare('ERP 两仓', undefined, [p1, p2], [s1, s2, mixed])
  await compare('PDA 本仓', session.sessionToken, [p1], [s1])
  for (const route of routes) {
    const result = await read('export', route, null)
    verify('设备导出必须携带会话 ' + route, [result.status, result.code], [403, 'PDA_SESSION_REQUIRED'])
  }
  return async () => {
    await compare('撤权后 ERP 剩余仓', undefined, [p2], [s2])
    await compare('撤权后 PDA 空范围', session.sessionToken, [], [])
  }
}
