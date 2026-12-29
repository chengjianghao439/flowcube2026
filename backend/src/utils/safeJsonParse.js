/**
 * 统一 JSON 解析：去 BOM、trim；诊断只记录来源、长度和可提取的错误位置。
 * 禁止依赖「拼接/追加」产生的文件内容，调用方须保证 readFile 得到单一 JSON 文档。
 */

function stripBom(s) {
  if (typeof s !== 'string') return s
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}

function normalizeJsonText(raw) {
  if (raw == null) return ''
  const s = stripBom(String(raw)).trim()
  return s
}

/**
 * @param {string} raw
 * @param {string} label 日志标识
 * @param {{ logBeforeParse?: boolean }} [opts]
 * @returns {unknown}
 */
function safeJsonParse(raw, label = 'JSON', opts = {}) {
  const { logBeforeParse = process.env.FLOWCUBE_DEBUG_JSON === '1' } = opts
  const normalized = normalizeJsonText(raw)
  if (!normalized) {
    const err = new Error(`${label}: 空内容或非 JSON`)
    console.error(err.message)
    throw err
  }
  if (logBeforeParse) console.warn('[' + label + '] 解析前 length=' + normalized.length)
  try {
    return JSON.parse(normalized)
  } catch (e) {
    // V8 的 SyntaxError.message 可能带有原文片段，不能把原异常交给全局日志或追踪服务。
    const offset = / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(e.message)?.[1]
    const location = offset ? ' position=' + offset : ''
    const err = new SyntaxError('[' + label + '] JSON.parse 失败 length=' + normalized.length + location)
    console.error(err.message)
    throw err
  }
}

module.exports = { safeJsonParse, normalizeJsonText, stripBom }
