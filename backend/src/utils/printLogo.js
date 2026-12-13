'use strict'

const { createCanvas, loadImage } = require('@napi-rs/canvas')
const { hasValidImageMagicBytes, parseImageDataUrl } = require('./imageUpload')

// 只接受公司设置中的图片字节。从不把模板内容、文件路径或 URL 交给图片加载器。
async function readPrintLogo(loadLogo) {
  if (!loadLogo) return null
  try {
    const value = await loadLogo()
    if (typeof value !== 'string' || value.length > 2_800_000) return null
    const parsed = parseImageDataUrl(value)
    if (!parsed || parsed.buffer.length > 2 * 1024 * 1024 || !hasValidImageMagicBytes(parsed.buffer, parsed.mime)) return null
    const image = await loadImage(parsed.buffer)
    return image.width && image.height ? image : null
  } catch {
    // 标识缺失或损坏不妨碍输出单据。
    return null
  }
}

// Excel 不能直接嵌 WebP。只存一份带透明通道的 PNG，多个工作表共用。
function workbookLogo(wb, image) {
  if (!image) return null
  const scale = Math.min(1, 960 / image.width, 320 / image.height)
  const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)))
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height)
  const id = wb.addImage({ extension: 'png', buffer: canvas.toBuffer('image/png') })
  return { id, width: image.width, height: image.height }
}

// 首行末两列预留给打印标识。用固定长宽锚点，修改列宽不会把标识拉变形。
function placeWorkbookLogo(ws, logo, endColumn) {
  const first = endColumn - 1
  const reserved = (ws.getColumn(first).width + ws.getColumn(endColumn).width) * 6
  const rowHeight = ws.getRow(1).height * 96 / 72
  const scale = Math.min(reserved / logo.width, (rowHeight - 16) / logo.height)
  const width = logo.width * scale
  const height = logo.height * scale
  // Excel 图形锚点使用 EMU，96 DPI 下一像素为 9525 EMU。
  const right = ws.getColumn(endColumn).width * 6
  const inset = width <= right ? right - width : reserved - width
  ws.addImage(logo.id, {
    tl: { nativeCol: (width <= right ? endColumn : first) - 1, nativeRow: 0,
      nativeColOff: Math.round(inset * 9525), nativeRowOff: Math.round((rowHeight - height) * 9525 / 2) },
    ext: { width, height },
    editAs: 'oneCell',
  })
}

module.exports = { readPrintLogo, workbookLogo, placeWorkbookLogo }
