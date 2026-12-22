'use strict'

/**
 * 标签载荷解析与多协议编码（纯函数，无 Electron / OS 依赖）：
 * 1. 解析后端 labelRaster 产出的 1-bit ^GFA 光栅 ZPL（支持多块 ^GFA 与历史无 ^FX 元数据任务）
 * 2. 生成标准 1-bit 无损 BMP（供 Windows GDI / CUPS 系统驱动通用打印，通吃任意已装驱动打印机）
 * 3. 生成兼容加固版 ZPL（分条带 + ZPL-II 标准 ASCII RLE 压缩 + \r\n 换行，避免单行 60KB 缓冲溢出）
 * 4. 生成标准 TSPL BITMAP 二进制流（佳博/芯烨/汉印/TSC 等 TSPL RAW 热敏机）
 */

const PRINT_MODES = Object.freeze(['driver', 'zpl_raw', 'tspl_raw'])
const DEFAULT_PRINT_MODE = 'driver'

const ZPL_STRIP_ROWS = 64

function normalizePrintMode(mode) {
  if (typeof mode !== 'string') return DEFAULT_PRINT_MODE
  const v = mode.trim().toLowerCase()
  return PRINT_MODES.includes(v) ? v : DEFAULT_PRINT_MODE
}

/**
 * 解析纯光栅 ZPL（仅包含 ^XA/^FX/^LH/^PW/^LL/^FO0,y^GFA,...^FS/^XZ）。
 * 含 ^A0/^BC/^FD 等文本/条码指令的原生 ZPL（如快递面单或手写模板）返回 null。
 */
function parseRasterZpl(content) {
  if (typeof content !== 'string') return null
  const text = content.trim()
  if (!text.startsWith('^XA') || !text.endsWith('^XZ')) return null

  const pwMatch = text.match(/\^PW(\d+)/)
  const llMatch = text.match(/\^LL(\d+)/)
  if (!pwMatch || !llMatch) return null
  const widthDots = Number(pwMatch[1])
  const heightDots = Number(llMatch[1])
  if (!Number.isInteger(widthDots) || !Number.isInteger(heightDots) || widthDots <= 0 || heightDots <= 0) {
    return null
  }
  if (widthDots > 8000 || heightDots > 16000) return null

  const stride = Math.ceil(widthDots / 8)
  const fieldRe = /\^FO0,(\d+)\^GFA,(\d+),(\d+),(\d+),([0-9A-Fa-f]+)\^FS/g
  const fields = []
  let match
  while ((match = fieldRe.exec(text)) !== null) {
    fields.push({
      y: Number(match[1]),
      b: Number(match[2]),
      c: Number(match[3]),
      d: Number(match[4]),
      hex: match[5],
    })
  }
  if (!fields.length) return null

  // 剥离已知光栅壳指令后，必须只剩空白；若含 ^A0/^BC/^FD 等其它指令则不是纯光栅 ZPL。
  const residual = text
    .replace(/\^FX[^\^]*\^FS/g, '')
    .replace(fieldRe, '')
    .replace(/\^XA/g, '')
    .replace(/\^XZ/g, '')
    .replace(/\^LH0,0/g, '')
    .replace(/\^PW\d+/g, '')
    .replace(/\^LL\d+/g, '')
    .trim()
  if (residual.length > 0) return null

  const bytes = Buffer.alloc(stride * heightDots)
  let expectedY = 0
  for (const f of fields) {
    if (f.y !== expectedY) return null
    if (f.d !== stride || f.b !== f.c) return null
    if (f.hex.length !== f.b * 2) return null
    if (f.b % stride !== 0) return null
    const rows = f.b / stride
    if (expectedY + rows > heightDots) return null
    const chunk = Buffer.from(f.hex, 'hex')
    if (chunk.length !== f.b) return null
    chunk.copy(bytes, expectedY * stride)
    expectedY += rows
  }
  if (expectedY !== heightDots) return null

  let dpi = 203
  let widthMm = Math.max(10, Math.round((widthDots * 25.4) / dpi))
  let heightMm = Math.max(10, Math.round((heightDots * 25.4) / dpi))
  const metaMatch = text.match(/\^FX\s*FC_META:(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)@(\d+)\^FS/)
  if (metaMatch) {
    const mW = Number(metaMatch[1])
    const mH = Number(metaMatch[2])
    const mDpi = Number(metaMatch[3])
    if (Number.isFinite(mW) && mW > 0 && Number.isFinite(mH) && mH > 0 && (mDpi === 203 || mDpi === 300)) {
      widthMm = mW
      heightMm = mH
      dpi = mDpi
    }
  }

  return { widthDots, heightDots, stride, widthMm, heightMm, dpi, bytes }
}

/**
 * ZPL-II 标准 ASCII RLE 压缩计数编码：
 * - 1..19  -> G..Y（65 + 6 = 71 = 'G'）
 * - 20..400 (步长 20) -> g..z（103 = 'g' .. 122 = 'z'）
 */
function encodeZplRepeatCount(count) {
  let rem = count
  let out = ''
  while (rem >= 400) {
    out += 'z'
    rem -= 400
  }
  if (rem >= 20) {
    const twenties = Math.floor(rem / 20)
    out += String.fromCharCode(102 + twenties) // 1 -> 103 ('g')
    rem -= twenties * 20
  }
  if (rem >= 1) {
    out += String.fromCharCode(70 + rem) // 1 -> 71 ('G')
  }
  return out
}

function encodeZplAsciiRow(rowHex) {
  if (/^0+$/.test(rowHex)) return ','
  if (/^F+$/.test(rowHex)) return '!'

  let trimmed = rowHex
  let suffix = ''
  if (trimmed.endsWith('0')) {
    trimmed = trimmed.replace(/0+$/, '')
    suffix = ','
  } else if (trimmed.endsWith('F')) {
    trimmed = trimmed.replace(/F+$/, '')
    suffix = '!'
  }

  let out = ''
  let i = 0
  while (i < trimmed.length) {
    const ch = trimmed[i]
    let run = 1
    while (i + run < trimmed.length && trimmed[i + run] === ch) run += 1
    if (run >= 3) {
      out += encodeZplRepeatCount(run) + ch
    } else if (run === 2) {
      out += ch + ch
    } else {
      out += ch
    }
    i += run
  }
  return out + suffix
}

/**
 * 将一段连续行（1-bit bytes，MSB first，1=黑）压缩为 ZPL-II ASCII RLE 字符串。
 * 不含内部换行符，避免部分 ZPL 仿真器对 ^GFA 字节计数产生歧义。
 */
function compressZplAsciiBlock(bytes, stride, rowCount) {
  let prevHex = ''
  const parts = []
  for (let r = 0; r < rowCount; r += 1) {
    const rowHex = bytes.subarray(r * stride, (r + 1) * stride).toString('hex').toUpperCase()
    if (r > 0 && rowHex === prevHex) {
      parts.push(':')
    } else {
      parts.push(encodeZplAsciiRow(rowHex))
      prevHex = rowHex
    }
  }
  return parts.join('')
}

/**
 * 构建高兼容 ZPL：
 * - 按 ZPL_STRIP_ROWS（64 行）切分小条带，全白条带直接跳过
 * - 每条带使用 ZPL-II 官方标准 ASCII RLE 压缩（体积通常缩小 80%–93%）
 * - 指令之间和末尾均带标准 \r\n 换行符，消除 60KB 单行无换行导致的缓冲溢出
 */
function buildOptimizedZpl(raster) {
  const { widthDots, heightDots, stride, bytes } = raster
  const lines = [
    '^XA',
    '^LH0,0',
    `^PW${widthDots}`,
    `^LL${heightDots}`,
  ]
  for (let y = 0; y < heightDots; y += ZPL_STRIP_ROWS) {
    const rows = Math.min(ZPL_STRIP_ROWS, heightDots - y)
    const slice = bytes.subarray(y * stride, (y + rows) * stride)
    let hasInk = false
    for (let i = 0; i < slice.length; i += 1) {
      if (slice[i] !== 0) { hasInk = true; break }
    }
    if (!hasInk) continue
    const compressed = compressZplAsciiBlock(slice, stride, rows)
    const uncompressedBytes = slice.length
    lines.push(`^FO0,${y}^GFA,${compressed.length},${uncompressedBytes},${stride},${compressed}^FS`)
  }
  lines.push('^XZ')
  return lines.join('\r\n') + '\r\n'
}

/** 确保原生 ZPL 以标准 \r\n 结尾，避免部分打印机等待行尾刷新。 */
function normalizeRawZplText(content) {
  const body = String(content ?? '').trim()
  return body.replace(/\r?\n/g, '\r\n') + '\r\n'
}

/**
 * 构建标准 1-bit 无损 Windows BMP（bottom-up，4 字节行对齐，含物理 DPI）。
 * 调色板：索引 0 = 白（RGB 255,255,255），索引 1 = 黑（RGB 0,0,0），与 ZPL 极性一致。
 */
function build1BppBmp(raster) {
  const { widthDots, heightDots, stride, dpi, bytes } = raster
  const bmpStride = Math.ceil(stride / 4) * 4
  const pixelDataSize = bmpStride * heightDots
  const pixelOffset = 14 + 40 + 8
  const fileSize = pixelOffset + pixelDataSize
  const pelsPerMeter = Math.round(dpi / 0.0254)

  const buf = Buffer.alloc(fileSize)
  // BITMAPFILEHEADER (14 bytes)
  buf.write('BM', 0, 'ascii')
  buf.writeUInt32LE(fileSize, 2)
  buf.writeUInt32LE(pixelOffset, 10)
  // BITMAPINFOHEADER (40 bytes)
  buf.writeUInt32LE(40, 14)
  buf.writeInt32LE(widthDots, 18)
  buf.writeInt32LE(heightDots, 22) // positive = standard bottom-up
  buf.writeUInt16LE(1, 26) // planes
  buf.writeUInt16LE(1, 28) // bits per pixel
  buf.writeUInt32LE(0, 30) // BI_RGB
  buf.writeUInt32LE(pixelDataSize, 34)
  buf.writeInt32LE(pelsPerMeter, 38)
  buf.writeInt32LE(pelsPerMeter, 42)
  buf.writeUInt32LE(2, 46) // colors used
  buf.writeUInt32LE(2, 50) // important colors
  // Color table (BGRA): index 0 = white, index 1 = black
  buf[54] = 255; buf[55] = 255; buf[56] = 255; buf[57] = 0
  buf[58] = 0; buf[59] = 0; buf[60] = 0; buf[61] = 0

  for (let y = 0; y < heightDots; y += 1) {
    const srcStart = (heightDots - 1 - y) * stride
    const dstStart = pixelOffset + y * bmpStride
    bytes.copy(buf, dstStart, srcStart, srcStart + stride)
  }
  return buf
}

/**
 * 构建标准 TSPL BITMAP 二进制指令流：
 * TSPL BITMAP 极性为 0 = 黑点、1 = 白点，因此对 ZPL（1=黑、0=白）逐字节按位取反。
 */
function buildTsplBuffer(raster, { copies = 1 } = {}) {
  const { widthMm, heightMm, heightDots, stride, bytes } = raster
  const count = Math.max(1, Math.min(100, Math.trunc(Number(copies) || 1)))
  const wStr = Number.isInteger(widthMm) ? String(widthMm) : widthMm.toFixed(1)
  const hStr = Number.isInteger(heightMm) ? String(heightMm) : heightMm.toFixed(1)
  const header = Buffer.from(
    `SIZE ${wStr} mm,${hStr} mm\r\nGAP 2 mm,0 mm\r\nDIRECTION 1\r\nREFERENCE 0,0\r\nCLS\r\nBITMAP 0,0,${stride},${heightDots},0,`,
    'ascii',
  )
  const inverted = Buffer.allocUnsafe(bytes.length)
  for (let i = 0; i < bytes.length; i += 1) {
    inverted[i] = bytes[i] ^ 0xff
  }
  const footer = Buffer.from(`\r\nPRINT ${count},1\r\n`, 'ascii')
  return Buffer.concat([header, inverted, footer])
}

module.exports = {
  PRINT_MODES,
  DEFAULT_PRINT_MODE,
  ZPL_STRIP_ROWS,
  normalizePrintMode,
  parseRasterZpl,
  encodeZplRepeatCount,
  compressZplAsciiBlock,
  buildOptimizedZpl,
  normalizeRawZplText,
  build1BppBmp,
  buildTsplBuffer,
}
