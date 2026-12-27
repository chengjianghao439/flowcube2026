/** Canonical label rendering: the PNG and ^GFA are derived from the same 1-bit pixels. */
const path = require('node:path')
const { createCanvas, GlobalFonts } = require('@napi-rs/canvas')
const JsBarcode = require('jsbarcode')
const { resolveLayout } = require('./labelGeometry')
const { productNameLayout } = require('./productNameLayout')
const { prepareLabelInput, barcodeMetrics, invalid } = require('./labelRasterValidation')
const FONT = 'Flowcube Label CJK'
let fontLoaded = false
function loadFont() {
  if (fontLoaded) return
  const font = GlobalFonts.registerFromPath(path.join(__dirname, '../../../assets/fonts/NotoSansCJKsc-Regular.otf'), FONT)
  if (!font) throw new Error('标签中文字体加载失败')
  fontLoaded = true
}

function drawText(ctx, value, x, y, w, h, size, align = 'left') {
  ctx.save()
  ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip()
  ctx.font = `${size}px "${FONT}"`
  ctx.textBaseline = 'alphabetic'
  ctx.textAlign = align
  const measure = ctx.measureText('国Ag')
  const ascent = Math.ceil(measure.actualBoundingBoxAscent)
  const lineHeight = Math.max(size, ascent + Math.ceil(measure.actualBoundingBoxDescent))
  const anchor = align === 'center' ? x + w / 2 : align === 'right' ? x + w : x
  let baseline = y + ascent
  let line = ''
  const flush = () => { ctx.fillText(line, anchor, baseline); baseline += lineHeight; line = '' }
  for (const char of value.replace(/\r\n?/g, '\n')) {
    if (baseline - ascent >= y + h) break
    if (char === '\n') { flush(); continue }
    if (line && ctx.measureText(line + char).width > w) flush()
    line += char
  }
  if (line && baseline - ascent < y + h) ctx.fillText(line, anchor, baseline)
  ctx.restore()
}

// 出厂标签文字在自己的框内居中排布。先保留完整文字，再逐级缩小；
// 超长说明在可读字号内仍放不下时显式省略。条码及码下原文不经过这里。
function drawFittedText(ctx, p, x, y, w, h, dot) {
  const badge = p.printStyle === 'badge'
  const pad = Math.round(dot * (badge ? 0.9 : 0.2))
  const available = w - 2 * pad
  if (available <= 0 || h <= 0) return
  const chars = Array.from(p.text.replace(/[\r\n\t]+/g, ' '))
  const maxSize = Math.max(1, Math.min(h, Math.round(dot * p.fontHeightMm)))
  if (p.printStyle === 'product') {
    ctx.save()
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    const block = productNameLayout(ctx, p.text, FONT, available - 2, h, maxSize, dot)
    if (block) {
      ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip()
      ctx.font = `${block.size}px "${FONT}"`
      ctx.translate(x + pad, y + Math.floor((h - block.height) / 2))
      ctx.scale(block.sx, 1)
      for (const line of block.lines) {
        const spare = (available - 1) / block.sx - line.width
        const start = line.left + (p.align === 'right' ? spare : p.align === 'center' ? spare / 2 : 0)
        ctx.fillText(line.value, start, line.baseline)
        // 多行品名保留原字重，避免热敏点阵重复描边把相邻竖画连成条纹。
        if (block.lines.length === 1 && block.size >= dot * 3.1) ctx.fillText(line.value, start + 1, line.baseline)
      }
    }
    ctx.restore()
    return
  }
  const minSize = Math.min(maxSize, Math.round(2.6 * dot))
  const lines = []
  ctx.save()
  ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip()
  if (badge) {
    ctx.fillStyle = '#000'
    ctx.fillRect(x, y, w, h)
    ctx.fillStyle = '#fff'
  }
  const anchor = p.align === 'center' ? x + w / 2 : p.align === 'right' ? x + w - pad : x + pad
  ctx.textAlign = p.align
  ctx.textBaseline = 'alphabetic'
  function fit(size) {
    ctx.font = `${size}px "${FONT}"`
    const metrics = ctx.measureText('国Ag')
    const ascent = Math.ceil(metrics.actualBoundingBoxAscent)
    const lineHeight = Math.max(size, ascent + Math.ceil(metrics.actualBoundingBoxDescent))
    const count = badge ? 1 : Math.max(1, Math.floor(h / lineHeight))
    let offset = 0
    lines.length = 0
    while (offset < chars.length && lines.length < count) {
      // 二分行尾，避免对长品名逐字符反复测量整段文本。
      let start = offset, end = chars.length
      while (start < end) {
        const mid = Math.ceil((start + end) / 2)
        if (ctx.measureText(chars.slice(offset, mid).join('')).width <= available) start = mid
        else end = mid - 1
      }
      lines.push(chars.slice(offset, start).join(''))
      if (start === offset) break
      offset = start
    }
    return { full: offset === chars.length, ascent, lineHeight }
  }
  let low = minSize, high = maxSize
  let block = fit(maxSize)
  if (!block.full) {
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (fit(mid).full) low = mid
      else high = mid - 1
    }
    block = fit(low)
    if (!block.full && lines.length) {
      const last = Array.from(lines.pop())
      while (last.length && ctx.measureText(last.join('') + '…').width > available) last.pop()
      lines.push(last.join('') + '…')
    }
  }
  const lineMetrics = lines.length === 1 ? ctx.measureText(lines[0]) : null
  const top = y + Math.floor((h - lines.length * block.lineHeight) / 2)
  for (const [index, line] of lines.entries()) {
    const baseline = lineMetrics
      ? y + Math.round((h + lineMetrics.actualBoundingBoxAscent - lineMetrics.actualBoundingBoxDescent) / 2)
      : top + block.ascent + index * block.lineHeight
    ctx.fillText(line, anchor, baseline)
    if (p.printStyle === 'headline' || badge) {
      // 使用同一随包字体加一个打印点，避免依赖工作站是否安装粗体字。
      ctx.fillText(line, anchor + 1, baseline)
    }
  }
  ctx.restore()
}

function drawBarcode(ctx, p, x, y, w, h, dot) {
  const encoded = {}
  try { JsBarcode(encoded, p.value, { format: p.symbology === 'ean13' ? 'EAN13' : 'CODE128', displayValue: true, margin: 0 }) } catch {
    invalid('条码内容不符合所选码制，请检查内容或切换码制')
  }
  const bits = encoded.encodings.map(e => e.data).join('')
  // EAN-13 requires at least 11 modules left / 7 right; use 11 both sides.
  const quiet = p.symbology === 'ean13' ? 11 : 10
  const moduleWidth = Math.floor(w / (bits.length + quiet * 2))
  if (moduleWidth < 1) invalid('条码宽度不足，请加宽条码元素或缩短内容')
  const { size, textHeight, barHeight } = barcodeMetrics(h, dot, p.hri)
  const left = x + Math.floor((w - bits.length * moduleWidth) / 2)
  ctx.fillStyle = '#fff'; ctx.fillRect(x, y, w, h); ctx.fillStyle = '#000'
  for (let i = 0; i < bits.length; i++) if (bits[i] === '1') ctx.fillRect(left + i * moduleWidth, y, moduleWidth, barHeight)
  if (p.hri) {
    const hri = p.symbology === 'ean13' ? encoded.encodings.map(e => e.text).join('') : p.value
    ctx.font = `${size}px "${FONT}"`
    if (ctx.measureText(hri).width > w) invalid('条码可读文字超出宽度，请加宽条码元素或关闭可读文字')
    drawText(ctx, hri, x, y + barHeight + Math.round(0.5 * dot), w, textHeight, size, 'center')
  }
}

function renderLabel(input) {
  input = prepareLabelInput(input)
  loadFont()
  const { layout, data = {}, paperSize = 'thermal75', preview = true } = input
  const dpi = layout.dpi ?? 203, dot = dpi / 25.4
  const { widthMm, heightMm, primitives } = resolveLayout(layout, data, paperSize)
  const widthDots = Math.round(widthMm * dot), heightDots = Math.round(heightMm * dot)
  const canvas = createCanvas(widthDots, heightDots), ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, widthDots, heightDots); ctx.fillStyle = '#000'
  for (const p of primitives) {
    const x = Math.round(p.xMm * dot), y = Math.round(p.yMm * dot)
    // 毫米边界在 prepareLabelInput 已检查。分别四舍五入的原点与宽高相加可能多出一个打印点。
    const w = Math.min(Math.round(p.widthMm * dot), widthDots - x)
    const h = Math.min(Math.round(p.heightMm * dot), heightDots - y)
    if (p.kind === 'barcode') {
      if (x < 0 || y < 0 || x + w > widthDots || y + h > heightDots) invalid('条码超出纸张边界，请调整位置或尺寸')
      drawBarcode(ctx, p, x, y, w, h, dot)
    } else if (p.printStyle) {
      drawFittedText(ctx, p, x, y, w, h, dot)
    } else {
      drawText(ctx, p.text, x, y, w, h, Math.max(1, Math.round(p.fontHeightMm * dot)), p.align)
    }
  }
  const pixels = ctx.getImageData(0, 0, widthDots, heightDots)
  const stride = Math.ceil(widthDots / 8), bytes = Buffer.alloc(stride * heightDots)
  for (let y = 0; y < heightDots; y++) for (let x = 0; x < widthDots; x++) {
    const i = (y * widthDots + x) * 4
    const black = pixels.data[i] < 128
    if (black) bytes[y * stride + (x >> 3)] |= 128 >> (x % 8)
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = black ? 0 : 255
    pixels.data[i + 3] = 255
  }
  // Plain ASCII ^GF works with existing RAW consumers, no resident font or downloaded objects.
  const rowsPerField = Math.floor(99999 / stride)
  const fields = []
  for (let y = 0; y < heightDots; y += rowsPerField) {
    const chunk = bytes.subarray(y * stride, Math.min(y + rowsPerField, heightDots) * stride)
    fields.push(`^FO0,${y}^GFA,${chunk.length},${chunk.length},${stride},${chunk.toString('hex').toUpperCase()}^FS`)
  }
  const zpl = `^XA^FX FC_META:${widthMm}x${heightMm}@${dpi}^FS^LH0,0^PW${widthDots}^LL${heightDots}${fields.join('')}^XZ`
  let imageDataUrl
  if (preview) { ctx.putImageData(pixels, 0, 0); imageDataUrl = canvas.toDataURL('image/png') }
  return { widthMm, heightMm, widthDots, heightDots, dpi, zpl, imageDataUrl }
}
module.exports = { renderLabel }
