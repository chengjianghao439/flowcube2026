'use strict'

// 请求入口早于 Express 路由匹配。只识别已知的动态路径段，不把原请求、筛选条件或单据归属改成日志模板。
const privateSegments = new Map([
  ['request-status', ':key'], ['barcode', ':barcode'], ['product-by-barcode', ':barcode'],
  ['code', ':code'], ['operations', ':id'], ['handling-operations', ':id'],
])

function diagnosticPath(req, { operation = false } = {}) {
  const path = String(req.originalUrl || req.url || req.path || '').split(/[?#]/, 1)[0]
  if (!path.startsWith('/')) return '/'
  const parts = path.split('/')
  for (let i = 1; i < parts.length; i++) {
    const value = parts[i]
    if (!value) continue
    const placeholder = privateSegments.get(parts[i - 1].toLowerCase())
    if (placeholder) return [...parts.slice(0, i), placeholder].join('/')
    // 编码段可能同时包含路径分隔符与标识。遇到无法确定边界的内容时连同余段一起隐藏。
    if (!/^[\w.~-]+$/.test(value)) return [...parts.slice(0, i), ':value'].join('/')
    // 业务审计保留原会话和提案编号。服务器诊断只保留对应的路由动作。
    if (!operation && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)) parts[i] = ':id'
  }
  return parts.join('/')
}

module.exports = { diagnosticPath }
