/**
 * 图片上传内容安全校验与辅助函数（公司 Logo 与用户头像共用）。
 */

const SVG_BLACKLIST = [
  /<script/i,
  /\son[a-z]+\s*=/i,
  /\shref\s*=\s*["']?\s*(?:javascript:|https?:)/i,
  /<iframe/i,
  /<foreignObject/i,
  /<image[^>]*xlink:href/i,
]

/** PNG / JPEG / WebP magic bytes 校验：防止伪装成图片的 HTML / 脚本文件 */
function hasValidImageMagicBytes(buf, mime) {
  if (!Buffer.isBuffer(buf)) return false
  if (mime === 'image/png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  }
  if (mime === 'image/jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  }
  if (mime === 'image/webp') {
    return buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP'
  }
  if (mime === 'image/svg+xml') {
    return true
  }
  return false
}

function hasSafeSvg(content) {
  const s = content.toString('utf8', 0, Math.min(content.length, 512 * 1024))
  return !SVG_BLACKLIST.some(re => re.test(s))
}

/** 北京时间 YYYYMMDDHHMMSS（+8h 偏移 + UTC 字段，不依赖进程 TZ；用于缓存破坏参数） */
function buildBeijingTimestamp(nowMs = Date.now()) {
  const tsNow = new Date(nowMs + 8 * 3600 * 1000)
  const pad = n => String(n).padStart(2, '0')
  return `${tsNow.getUTCFullYear()}${pad(tsNow.getUTCMonth() + 1)}${pad(tsNow.getUTCDate())}${pad(tsNow.getUTCHours())}${pad(tsNow.getUTCMinutes())}${pad(tsNow.getUTCSeconds())}`
}

function parseImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null
  const m = /^data:(image\/[a-z+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
  if (!m) return null
  return {
    mime: m[1],
    buffer: Buffer.from(m[2], 'base64'),
  }
}

module.exports = {
  hasValidImageMagicBytes,
  hasSafeSvg,
  buildBeijingTimestamp,
  parseImageDataUrl,
}
