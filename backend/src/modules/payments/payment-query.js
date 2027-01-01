'use strict'

const AppError = require('../../utils/AppError')

// HTTP 会传字符串，站内调用也可以传数字。数组、布尔值和非十进制写法不能隐式转换为单位编号。
function positiveId(value, label) {
  if ((typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value)))
      || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
    throw new AppError(`${label}无效`, 400)
  }
  return Number(value)
}

// 两侧主档独立编号。仅给单位编号会将同号客户和供应商的收付款混在一起。
function parsePartyScope(rawType, rawPartyId) {
  const type = rawType == null || rawType === '' ? null : positiveId(rawType, '账款方向')
  const partyId = rawPartyId == null ? null : positiveId(rawPartyId, '往来单位参数')
  if ((type != null && type !== 1 && type !== 2) || (partyId != null && type == null)) {
    throw new AppError('往来单位参数无效，请指定收付方向', 400)
  }
  return { type, partyId }
}

module.exports = { parsePartyScope, positiveId }
