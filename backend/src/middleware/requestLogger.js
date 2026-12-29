/**
 * requestLogger — HTTP 请求日志中间件
 *
 * 每个请求记录：
 *  - 请求方法 + 路径
 *  - 操作人 userId（JWT 解析后才有，GET 请求也记录）
 *  - 响应状态码
 *  - 执行耗时（ms）
 *
 * 慢接口：响应时间 > SLOW_MS 时自动 warn
 * 错误响应：状态码 >= 500 时额外 error 日志
 */

const logger = require('../utils/logger')
const { randomUUID } = require('crypto')
const { runWithRequestContext } = require('../utils/requestContext')
const { recordRequest } = require('../utils/runtimeStats')
const { diagnosticPath } = require('../utils/diagnosticPath')

function requestLogger(req, res, next) {
  const requestId = String(req.headers['x-request-id'] || randomUUID())
  const method = req.method
  const path = diagnosticPath(req)
  if (method !== 'GET' && method !== 'HEAD') {
    req.operationLogPaths = { diagnostic: path, audit: diagnosticPath(req, { operation: true }) }
  }
  const ip = req.ip || req.socket?.remoteAddress || null
  const userAgent = req.headers['user-agent'] || null

  req.requestId = requestId
  res.setHeader('X-Request-Id', requestId)

  const context = { requestId, method, path, ip, userAgent }
  return runWithRequestContext(context, () => {
    const start = Date.now()

    // 连接中断与业务失败分开。事件可能从另一条异步链触发，显式恢复原请求号。
    let recorded = false
    const record = interrupted => {
      if (recorded) return
      recorded = true
      const ms = Date.now() - start
      const userId = req.user?.userId ?? '-'
      if (interrupted) {
        logger.warn('响应完成前连接中断', { ms, userId, path, method, status: null, transport: 'closed' }, 'HTTP')
        return
      }
      const status = res.statusCode

      // 复用本次请求的计时，采样故障不得打断既有日志。
      try { recordRequest(method, path, status, ms)?.catch?.(() => {}) } catch {}

      const meta = { ms, status, userId, path, method }

      if (status >= 500) {
        logger.error(`${method} ${path}`, null, meta, 'HTTP')
      } else if (status >= 400) {
        logger.warn(`${method} ${path}`, meta, 'HTTP')
      } else {
        logger.info(`${method} ${path}`, meta, 'HTTP')
      }

      // 慢接口告警（豁免 SSE 长连接流式响应，避免流式推理刷屏误报）
      const contentType = String(res.getHeader('content-type') || '').toLowerCase()
      if (!contentType.includes('text/event-stream')) {
        logger.slowApi(method, path, ms)
      }
    }
    res.on('finish', () => runWithRequestContext(context, () => record(false)))
    res.on('close', () => {
      if (!recorded) runWithRequestContext(context, () => record(!res.writableFinished))
    })

    next()
  })
}

module.exports = requestLogger
