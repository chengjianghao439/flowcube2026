'use strict'

const reportsService = require('../reports/reports.service')
const { normalizeExportDateTime } = require('../../utils/excelExport')
const { buildDateStamp, buildExportPayload } = require('./export.format')

/**
 * 行级成本来源的中文说明（2026-09-27 P2）。Excel 里渲染不了组件，故在导出时转成文案，
 * 让「销售毛利 / 商品毛利」两页都能**逐行**定位不可靠的毛利（缺失成本的订单会顶着 100% 毛利排榜首）。
 */
function costBasisText(row) {
  const miss = Number(row.missingCostLineCount || 0)
  const est = Number(row.estimatedCostAmount || 0)
  if (row.costBasis === 'mixed') return `混合：${miss} 行成本缺失、约 ${est.toFixed(2)} 按当前进价估算`
  if (row.costBasis === 'missing') return `成本缺失（${miss} 行按 0 计，毛利偏高）`
  if (row.costBasis === 'estimated') return '按当前进价估算'
  // 与页面 `costBasisNote` 保持同一未知态语义：**只有显式 snapshot 才写「出库成本快照」**。
  if (row.costBasis === 'snapshot') return '出库时记录的成本'
  return '成本来源待核实'
}

/**
 * 利润/库存分析导出：复用 reports.metrics.profitAnalysis 的查询逻辑与毛利口径
 * （扣除整单折扣、商品按明细金额比例分摊，cost_snapshot 优先）。
 */
async function getProfitAnalysisExportPayload(query) {
  const data = await reportsService.profitAnalysis({
    startDate: query.startDate || null,
    endDate: query.endDate || null,
    scopeWarehouseIds: query.scopeWarehouseIds ?? null,
  })
  const round2 = (v) => (Number(v) || 0).toFixed(2)
  const saleRows = data.saleOrders.map(r => ({
    orderNo: r.orderNo,
    customerName: r.customerName,
    warehouseName: r.warehouseName,
    totalAmount: round2(r.totalAmount),
    costAmount: round2(r.costAmount),
    grossProfit: round2(r.grossProfit),
    marginRate: `${(Number(r.marginRate) || 0).toFixed(1)}%`,
    costBasis: r.costBasis,
    estimatedCostAmount: r.estimatedCostAmount,
    missingCostLineCount: r.missingCostLineCount,
  }))
  const productRows = data.products.map(r => ({
    code: r.code,
    name: r.name,
    unit: r.unit,
    totalQty: Number(r.totalQty).toFixed(2),
    revenueAmount: round2(r.revenueAmount),
    costAmount: round2(r.costAmount),
    grossProfit: round2(r.grossProfit),
    marginRate: `${(Number(r.marginRate) || 0).toFixed(1)}%`,
    costBasis: r.costBasis,
    estimatedCostAmount: r.estimatedCostAmount,
    missingCostLineCount: r.missingCostLineCount,
  }))
  const stockRows = data.stockValue.map(r => ({
    code: r.code,
    name: r.name,
    warehouseName: r.warehouseName,
    unit: r.unit,
    totalQty: Number(r.totalQty).toFixed(2),
    totalValue: round2(r.totalValue),
  }))
  const slowRows = data.slowMoving.map(r => ({
    code: r.code,
    name: r.name,
    unit: r.unit,
    currentQty: Number(r.currentQty).toFixed(2),
    stockValue: round2(r.stockValue),
    lastOutboundAt: normalizeExportDateTime(r.lastOutboundAt),
    outbound90d: Number(r.outbound90d).toFixed(2),
  }))

  return {
    filename: (() => {
      const s = data.summary || {}
      const bits = []
      if (Number(s.missingCostLineCount) > 0) bits.push(`含${s.missingCostLineCount}行无成本`)
      if (Number(s.estimatedCostAmount) > 0) bits.push('含进价估算')
      return `利润库存分析${bits.length ? `（${bits.join('·')}）` : ''}_${buildDateStamp()}`
    })(),
    sheets: [
      {
        sheetName: '销售毛利',
        summaryRows: [
          ['销售额', round2(data.summary.saleAmount)],
          ['销售成本', round2(data.summary.costAmount)],
          ['销售毛利', round2(data.summary.grossProfit)],
          ['库存金额', round2(data.summary.stockValue)],
          ['滞销库存金额', round2(data.summary.slowMovingValue)],
          ['成本口径', '经营估算：出库时记录的成本优先；缺该项时按当前进价估算，完全无成本的行按 0 计'],
          ['无成本明细行数', String(Number(data.summary?.missingCostLineCount || 0))],
          ['按当前进价估算的金额', `¥${Number(data.summary?.estimatedCostAmount || 0).toFixed(2)}`],
          ['提示', '毛利为经营估算口径，存在估算/缺失时可能偏高；与凭证侧的会计成本（按出库时记录的成本记账）口径不同，不可直接与总账对账'],
        ],
        columns: [
          { header: '销售单号', key: 'orderNo', width: 22 },
          { header: '客户', key: 'customerName', width: 20 },
          { header: '仓库', key: 'warehouseName', width: 16 },
          { header: '销售额（折后）', key: 'totalAmount', width: 18 },
          { header: '成本', key: 'costAmount', width: 14 },
          { header: '毛利', key: 'grossProfit', width: 14 },
          { header: '毛利率', key: 'marginRate', width: 10 },
          { header: '成本来源', key: 'costBasisText', width: 30 },
        ],
        rows: saleRows.map(r => ({ ...r, costBasisText: costBasisText(r) })),
      },
      {
        sheetName: '商品毛利',
        columns: [
          { header: '商品编码', key: 'code', width: 16 },
          { header: '商品名称', key: 'name', width: 24 },
          { header: '单位', key: 'unit', width: 8 },
          { header: '销售量', key: 'totalQty', width: 12 },
          { header: '分摊销售额（折后）', key: 'revenueAmount', width: 22 },
          { header: '成本', key: 'costAmount', width: 14 },
          { header: '毛利', key: 'grossProfit', width: 14 },
          { header: '毛利率', key: 'marginRate', width: 10 },
          { header: '成本来源', key: 'costBasisText', width: 30 },
        ],
        rows: productRows.map(r => ({ ...r, costBasisText: costBasisText(r) })),
      },
      {
        sheetName: '库存金额',
        columns: [
          { header: '商品编码', key: 'code', width: 16 },
          { header: '商品名称', key: 'name', width: 24 },
          { header: '仓库', key: 'warehouseName', width: 16 },
          { header: '单位', key: 'unit', width: 8 },
          { header: '库存数量', key: 'totalQty', width: 12 },
          { header: '库存金额', key: 'totalValue', width: 14 },
        ],
        rows: stockRows,
      },
      {
        sheetName: '滞销库存',
        columns: [
          { header: '商品编码', key: 'code', width: 16 },
          { header: '商品名称', key: 'name', width: 24 },
          { header: '单位', key: 'unit', width: 8 },
          { header: '现存数量', key: 'currentQty', width: 12 },
          { header: '库存金额', key: 'stockValue', width: 14 },
          { header: '最近出库', key: 'lastOutboundAt', width: 18 },
          { header: '90天出库量', key: 'outbound90d', width: 14 },
        ],
        rows: slowRows,
      },
    ],
  }
}

/** 采销明细按创建时间筛选，可仅指定起日或止日。 */
function tradeDateScope(query) {
  const start = String(query.startDate ?? '').trim()
  const end = String(query.endDate ?? '').trim()
  if (start && end) return `${start} 至 ${end}`
  if (start) return `自 ${start} 起`
  return end ? `截至 ${end}` : '全部期间'
}

/** 商品/客户销售明细导出 */
async function getSaleTradeExportPayload(query = {}) {
  const data = await reportsService.querySaleTrade(query, { forExport: true })
  const summaryRows = [
    ['报表类型', Number(query.status) === 5 ? '商品销售明细与客户分布（仅含已取消）' : '商品销售明细与客户分布（不含已取消）。已出库数量含部分发货，金额仅计整单已出库。'],
    ['统计期间', tradeDateScope(query)],
    ['单据数 / 明细行', `${data.summary.orderCount} 单 / ${data.summary.lineCount} 行`],
    ['销售总数量（已出库）', `${data.summary.totalQty}（已出库 ${data.summary.completedQty}）`],
    ['销售总金额（已出库）', `${data.summary.totalAmount.toFixed(2)}（已出库 ${data.summary.completedAmount.toFixed(2)}）`],
  ]
  return {
    filename: `商品销售明细_${buildDateStamp()}`,
    sheets: [
      {
        sheetName: '销售明细',
        summaryRows,
        columns: [
          { header: '单号', key: 'order_no', width: 22 },
          { header: '客户', key: 'customer_name', width: 20, wrapText: true },
          { header: '仓库', key: 'warehouse_name', width: 16 },
          { header: '状态', key: 'status_name', width: 10 },
          { header: '商品编码', key: 'product_code', width: 16 },
          { header: '商品名称', key: 'product_name', width: 24, wrapText: true },
          { header: '型号规格', key: 'spec', width: 18 },
          { header: '单位', key: 'unit', width: 8 },
          { header: '数量', key: 'quantity', width: 12 },
          { header: '已出库数量', key: 'completed_qty', width: 12 },
          { header: '单价', key: 'unit_price', width: 12 },
          { header: '金额', key: 'amount', width: 14 },
          { header: '销售日期', key: 'sale_date', width: 14 },
          { header: '经办人', key: 'operator_name', width: 12 },
          { header: '创建时间', key: 'created_at', width: 20 },
          { header: '备注', key: 'remark', width: 24 },
        ],
        rows: data.details.map(r => ({
          order_no: r.orderNo,
          customer_name: r.partyName,
          warehouse_name: r.warehouseName,
          status_name: r.statusName,
          product_code: r.productCode,
          product_name: r.productName,
          spec: r.spec,
          unit: r.unit,
          quantity: r.quantity,
          completed_qty: r.completedQty,
          unit_price: r.unitPrice,
          amount: r.amount,
          sale_date: r.bizDate,
          operator_name: r.operatorName,
          created_at: r.createdAt,
          remark: r.remark,
        })),
      },
      {
        sheetName: '按客户汇总',
        columns: [
          { header: '客户', key: 'party_name', width: 24, wrapText: true },
          { header: '订单数', key: 'order_count', width: 12 },
          { header: '总数量', key: 'total_qty', width: 14 },
          { header: '已出库数量', key: 'completed_qty', width: 14 },
          { header: '金额合计', key: 'total_amount', width: 16 },
          { header: '最近销售日期', key: 'last_date', width: 14 },
        ],
        rows: data.byParty.map(r => ({
          party_name: r.partyName,
          order_count: r.orderCount,
          total_qty: r.totalQty,
          completed_qty: r.completedQty,
          total_amount: r.totalAmount,
          last_date: r.lastDate,
        })),
      },
      {
        sheetName: '按商品汇总',
        columns: [
          { header: '商品编码', key: 'product_code', width: 16 },
          { header: '商品名称', key: 'product_name', width: 24, wrapText: true },
          { header: '型号规格', key: 'spec', width: 18 },
          { header: '单位', key: 'unit', width: 8 },
          { header: '订单数', key: 'order_count', width: 12 },
          { header: '总数量', key: 'total_qty', width: 14 },
          { header: '已出库数量', key: 'completed_qty', width: 14 },
          { header: '金额合计', key: 'total_amount', width: 16 },
        ],
        rows: data.byProduct.map(r => ({
          product_code: r.productCode,
          product_name: r.productName,
          spec: r.spec,
          unit: r.unit,
          order_count: r.orderCount,
          total_qty: r.totalQty,
          completed_qty: r.completedQty,
          total_amount: r.totalAmount,
        })),
      },
      {
        sheetName: '按天汇总',
        columns: [
          { header: '日期', key: 'day', width: 14 },
          { header: '订单数', key: 'order_count', width: 12 },
          { header: '总数量', key: 'total_qty', width: 14 },
          { header: '已出库数量', key: 'completed_qty', width: 14 },
          { header: '金额合计', key: 'total_amount', width: 16 },
        ],
        rows: (data.byDay || []).map(r => ({
          day: r.day,
          order_count: r.orderCount,
          total_qty: r.totalQty,
          completed_qty: r.completedQty,
          total_amount: r.totalAmount,
        })),
      },
      {
        sheetName: '按月汇总',
        columns: [
          { header: '月份', key: 'month', width: 12 },
          { header: '订单数', key: 'order_count', width: 12 },
          { header: '总数量', key: 'total_qty', width: 14 },
          { header: '已出库数量', key: 'completed_qty', width: 14 },
          { header: '金额合计', key: 'total_amount', width: 16 },
        ],
        rows: (data.byMonth || []).map(r => ({
          month: r.month,
          order_count: r.orderCount,
          total_qty: r.totalQty,
          completed_qty: r.completedQty,
          total_amount: r.totalAmount,
        })),
      },
    ],
  }
}

/** 商品/供应商采购明细导出 */
async function getPurchaseTradeExportPayload(query = {}) {
  const data = await reportsService.queryPurchaseTrade(query, { forExport: true })
  const summaryRows = [
    ['报表类型', Number(query.status) === 4 ? '商品采购明细与供应商分布（仅含已取消）' : '商品采购明细与供应商分布（不含已取消）。已收货数量和金额按结案订单原行汇总，含短收结案，不代表实际入库或应付。'],
    ['统计期间', tradeDateScope(query)],
    ['单据数 / 明细行', `${data.summary.orderCount} 单 / ${data.summary.lineCount} 行`],
    ['采购总数量（已收货）', `${data.summary.totalQty}（已收货 ${data.summary.completedQty}）`],
    ['采购总金额（已收货）', `${data.summary.totalAmount.toFixed(2)}（已收货 ${data.summary.completedAmount.toFixed(2)}）`],
  ]
  return {
    filename: `商品采购明细_${buildDateStamp()}`,
    sheets: [
      {
        sheetName: '采购明细',
        summaryRows,
        columns: [
          { header: '单号', key: 'order_no', width: 22 },
          { header: '供应商', key: 'supplier_name', width: 20, wrapText: true },
          { header: '仓库', key: 'warehouse_name', width: 16 },
          { header: '状态', key: 'status_name', width: 10 },
          { header: '商品编码', key: 'product_code', width: 16 },
          { header: '商品名称', key: 'product_name', width: 24, wrapText: true },
          { header: '型号规格', key: 'spec', width: 18 },
          { header: '单位', key: 'unit', width: 8 },
          { header: '数量', key: 'quantity', width: 12 },
          { header: '已收货数量', key: 'completed_qty', width: 12 },
          { header: '单价', key: 'unit_price', width: 12 },
          { header: '金额', key: 'amount', width: 14 },
          { header: '预计到货', key: 'expected_date', width: 14 },
          { header: '经办人', key: 'operator_name', width: 12 },
          { header: '创建时间', key: 'created_at', width: 20 },
          { header: '备注', key: 'remark', width: 24 },
        ],
        rows: data.details.map(r => ({
          order_no: r.orderNo,
          supplier_name: r.partyName,
          warehouse_name: r.warehouseName,
          status_name: r.statusName,
          product_code: r.productCode,
          product_name: r.productName,
          spec: r.spec,
          unit: r.unit,
          quantity: r.quantity,
          completed_qty: r.completedQty,
          unit_price: r.unitPrice,
          amount: r.amount,
          expected_date: r.bizDate,
          operator_name: r.operatorName,
          created_at: r.createdAt,
          remark: r.remark,
        })),
      },
      {
        sheetName: '按供应商汇总',
        columns: [
          { header: '供应商', key: 'party_name', width: 24, wrapText: true },
          { header: '订单数', key: 'order_count', width: 12 },
          { header: '总数量', key: 'total_qty', width: 14 },
          { header: '已收货数量', key: 'completed_qty', width: 14 },
          { header: '金额合计', key: 'total_amount', width: 16 },
          { header: '最近采购日期', key: 'last_date', width: 14 },
        ],
        rows: data.byParty.map(r => ({
          party_name: r.partyName,
          order_count: r.orderCount,
          total_qty: r.totalQty,
          completed_qty: r.completedQty,
          total_amount: r.totalAmount,
          last_date: r.lastDate,
        })),
      },
      {
        sheetName: '按商品汇总',
        columns: [
          { header: '商品编码', key: 'product_code', width: 16 },
          { header: '商品名称', key: 'product_name', width: 24, wrapText: true },
          { header: '型号规格', key: 'spec', width: 18 },
          { header: '单位', key: 'unit', width: 8 },
          { header: '订单数', key: 'order_count', width: 12 },
          { header: '总数量', key: 'total_qty', width: 14 },
          { header: '已收货数量', key: 'completed_qty', width: 14 },
          { header: '金额合计', key: 'total_amount', width: 16 },
        ],
        rows: data.byProduct.map(r => ({
          product_code: r.productCode,
          product_name: r.productName,
          spec: r.spec,
          unit: r.unit,
          order_count: r.orderCount,
          total_qty: r.totalQty,
          completed_qty: r.completedQty,
          total_amount: r.totalAmount,
        })),
      },
      {
        sheetName: '按天汇总',
        columns: [
          { header: '日期', key: 'day', width: 14 },
          { header: '订单数', key: 'order_count', width: 12 },
          { header: '总数量', key: 'total_qty', width: 14 },
          { header: '已收货数量', key: 'completed_qty', width: 14 },
          { header: '金额合计', key: 'total_amount', width: 16 },
        ],
        rows: (data.byDay || []).map(r => ({
          day: r.day,
          order_count: r.orderCount,
          total_qty: r.totalQty,
          completed_qty: r.completedQty,
          total_amount: r.totalAmount,
        })),
      },
      {
        sheetName: '按月汇总',
        columns: [
          { header: '月份', key: 'month', width: 12 },
          { header: '订单数', key: 'order_count', width: 12 },
          { header: '总数量', key: 'total_qty', width: 14 },
          { header: '已收货数量', key: 'completed_qty', width: 14 },
          { header: '金额合计', key: 'total_amount', width: 16 },
        ],
        rows: (data.byMonth || []).map(r => ({
          month: r.month,
          order_count: r.orderCount,
          total_qty: r.totalQty,
          completed_qty: r.completedQty,
          total_amount: r.totalAmount,
        })),
      },
    ],
  }
}

/** 采购进价月度趋势导出 */
async function getPurchasePriceTrendExportPayload(query = {}) {
  const rows = await reportsService.purchasePriceTrend({
    productId: query.productId || null,
    startDate: query.startDate || null,
    endDate: query.endDate || null,
    scopeWarehouseIds: query.scopeWarehouseIds ?? null,
  })
  return buildExportPayload({
    filenamePrefix: '采购进价趋势',
    sheetName: '采购进价趋势',
    columns: [
      { header: '月份', key: 'month', width: 14 },
      { header: '月均采购价', key: 'avgPrice', width: 16 },
      { header: '已收齐明细数', key: 'orderCount', width: 16 },
    ],
    rows,
  })
}

module.exports = {
  costBasisText,
  getProfitAnalysisExportPayload,
  getSaleTradeExportPayload,
  getPurchaseTradeExportPayload,
  getPurchasePriceTrendExportPayload,
}
