'use strict'

const { assertExportLimit } = require('../../utils/exportRows')
const { beijingTodayYmd } = require('../../utils/backendTime')

function buildDateStamp() {
  return beijingTodayYmd().replace(/-/g, '')
}

// 所有导出采用明确上限，超过时拒绝并提示，不返回看似完整的截断文件。
function buildExportPayload({ filenamePrefix, sheetName, columns, rows }) {
  assertExportLimit(Array.isArray(rows) ? rows.length : 0)
  return {
    filename: `${filenamePrefix}_${buildDateStamp()}`,
    sheetName,
    columns: columns.map(column => ['customer_name', 'supplier_name', 'party_name', 'partyName', 'receiver_address'].includes(column.key)
      ? { ...column, wrapText: true } : column),
    rows,
  }
}

// type 为空时列表包含两个方向。同名客户和供应商也必须按记录类型区分。
// 单方向保留既有模板，混合导出只在末尾追加方向，避免原有列错位。
function paymentExportLayout(type, payableLabel, receivableLabel) {
  const side = Number(type)
  const single = side === 1 || side === 2
  const label = (payable, receivable, both) => side === 1 ? payable : side === 2 ? receivable : both
  return {
    label,
    partyHeader: label('供应商', '客户', '往来单位'),
    directionColumns: single ? [] : [{ header: '方向', key: 'direction', width: 12 }],
    directionFields(rowType) {
      if (single) return {}
      const value = Number(rowType)
      return { direction: value === 1 ? payableLabel : value === 2 ? receivableLabel : '待核对' }
    },
  }
}

module.exports = {
  paymentExportLayout,
  buildDateStamp,
  buildExportPayload,
}
