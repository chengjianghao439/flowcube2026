'use strict'

// 把型号、英文单词和角度作为一段，中文可以逐字换行。标点跟前文，左括号跟后文。
const model = /[A-Za-z0-9.+/_×°%-]/
const closing = /[，。、；：！？）」】》),;]/
const opening = /[（「【《(]/

function wordEnd(chars, from, end) {
  if (end === chars.length) return end
  let pos = end
  // 短括注（方向、饰面等）能与下行同排时，不留半个括号词组在上一行。
  const open = chars.slice(Math.max(from, end - 8), end).findLastIndex(ch => opening.test(ch))
  if (open >= 0) {
    const index = Math.max(from, end - 8) + open
    const close = chars.slice(index + 1, index + 9).findIndex(ch => /[）」】》)]/.test(ch))
    if (index > from && close >= 0 && index + close + 1 >= end) pos = index
  }
  while (pos > from && (closing.test(chars[pos]) || opening.test(chars[pos - 1])
    || (model.test(chars[pos - 1]) && model.test(chars[pos])))) pos--
  // 单个编码超过整行宽度时才拆开它，防止换行卡住。
  return pos > from ? pos : end
}

/** 只处理出厂品名，按实际打印点测量。条码、数量、编码不参加换行。 */
function productNameLayout(ctx, text, font, width, height, maxSize, dot) {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  if (!chars.length) return null
  const minimum = Math.min(maxSize, Math.round(dot * 2.5))
  const layout = (size, sx, content = chars, keepWords = true) => {
    ctx.font = `${size}px "${font}"`
    // 给热敏扩墨预留行间和上下空白，避免密集的重复笔画像条码。
    const gap = Math.max(1, Math.round(size * 0.13))
    const inset = Math.round(dot * 0.2)
    const lines = []
    let from = 0, used = 0
    while (from < content.length) {
      let lo = from, hi = content.length
      // 用实测字宽找行尾，再往回让到完整的型号边界。
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        const m = ctx.measureText(content.slice(from, mid).join(''))
        if (Math.max(m.width, m.actualBoundingBoxLeft + m.actualBoundingBoxRight) * sx <= width) lo = mid
        else hi = mid - 1
      }
      if (lo === from) return null
      const end = keepWords ? wordEnd(content, from, lo) : lo
      const value = content.slice(from, end).join('').trimEnd()
      const m = ctx.measureText(value)
      const ascent = Math.max(0, Math.ceil(m.actualBoundingBoxAscent))
      const descent = Math.max(0, Math.ceil(m.actualBoundingBoxDescent))
      const top = lines.length ? Math.max(used + gap, lines.at(-1).top + Math.round(size * 1.1)) : 0
      used = top + ascent + descent
      if (used > height - 2 * inset) return null
      lines.push({ value, top, baseline: top + ascent, left: m.actualBoundingBoxLeft,
        width: m.actualBoundingBoxLeft + m.actualBoundingBoxRight })
      from = end
      while (content[from] === ' ') from++
    }
    return { size, sx, lines, height: used }
  }
  // 常规品名保留正常字形。只有最小字号仍装不下的长品名才略收字宽。
  let best = layout(maxSize, 1)
  if (best) return best
  let low = minimum, high = maxSize - 1
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = layout(mid, 1)
    if (candidate) { best = candidate; low = mid + 1 } else high = mid - 1
  }
  if (best) return best
  // 以整点为步长收窄一个全角字，避免重复汉字在 1 位点阵上交替出现粗细不一的竖线。
  const narrowest = Math.ceil(minimum * 0.75)
  for (let cell = minimum - 1; cell >= narrowest; cell--) {
    const candidate = layout(minimum, cell / minimum)
    if (candidate) return candidate
  }
  // 接近字段上限的中英混排，先允许在连续型号中间换行，保留每一个字符。
  const dense = layout(minimum, narrowest / minimum, chars, false)
  if (dense) return dense
  // 用户把文本框缩得过小时显式省略中间，仍保留末尾的方向或尺寸。
  low = 0; high = chars.length - 1
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const end = Math.floor(mid / 2)
    const shortened = [...chars.slice(0, mid - end), '…', ...chars.slice(chars.length - end)]
    const candidate = layout(minimum, 1, shortened)
    if (candidate) { best = candidate; low = mid + 1 } else high = mid - 1
  }
  return best
}

module.exports = { productNameLayout }
