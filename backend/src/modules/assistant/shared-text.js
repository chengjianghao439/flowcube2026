'use strict'

// 共享提醒和纠错不是询价入口。遇到疑似含价片段时只保留能独立理解的非数字说明。
const price = /进价|进货价|进货成本|拿货价|采购(?:含税|未税|历史|基本|参考|的)?(?:单价|价|成本)|成本|供应商报价|供货价|(?:cost|purchase|buy|supplier)[ _-]?(?:price|cost)/iu
const hidden = '内部价格已隐藏'
function refersToPrice(value) {
  const normalized = String(value ?? '').normalize('NFKC').replace(/[\s\p{Cf}_*]/gu, '')
    .replaceAll('進','进').replaceAll('價','价').replaceAll('購','购').replaceAll('貨','货').replaceAll('採','采')
  return price.test(normalized) || normalized.includes(hidden)
}

function sharedText(value, context = '') {
  const text = String(value ?? '')
  if (!text.trim() || (!refersToPrice(text) && !refersToPrice(context))) return text
  const kept = text.split(/[，,。！？；;\n]/u).map(s => s.trim()).filter(s =>
    s && !refersToPrice(s) && !/[\p{N}¥￥$零一二三四五六七八九十壹贰叁肆伍陆柒捌玖拾]/u.test(s))
  return [hidden, ...kept].join('，')
}

function sharedStructure(value, context) {
  if (value == null || refersToPrice(context)) return null
  const raw = JSON.stringify(value)
  return sharedText(raw, context) === raw ? value : null
}

function sharedNote(note) {
  const content = sharedText(note.content)
  return { ...note, content, structuredValue: sharedStructure(note.structuredValue, note.content) }
}
module.exports = { sharedText, sharedNote, sharedStructure }
