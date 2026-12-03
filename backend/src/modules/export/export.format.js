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

module.exports = {
  buildDateStamp,
  buildExportPayload,
}
