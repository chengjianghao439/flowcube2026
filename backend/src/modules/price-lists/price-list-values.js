// 增量导入与整表编辑共用值域。前者按行报错，后者不能跳掉坏行再删除旧集合。
function priceListRowId(value) {
  const text = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : ''
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null
}

function priceListSalePrice(value) {
  const price = typeof value === 'number' ? value
    : typeof value === 'string' && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()) ? Number(value) : NaN
  return Number.isFinite(price) && price >= 0 ? price : null
}

// DECIMAL(12,4) 按列精度舍入到此边界即溢出。实际写入及差异仍以数据库终值为准。
const PRICE_LIST_OVERFLOW = 99999999.99995

module.exports = { priceListRowId, priceListSalePrice, PRICE_LIST_OVERFLOW }
