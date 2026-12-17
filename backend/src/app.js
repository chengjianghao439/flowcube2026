const express = require('express')
const path = require('path')
const fs = require('fs')
const cors = require('cors')
const helmet = require('helmet')
const { buildTrustedProxy } = require('./utils/trustedProxy')
const { diagnosticPath } = require('./utils/diagnosticPath')
const { createApiLimiter, loginLimiter, createRequestConcurrencyGuard, validateBodyBudget } = require('./middleware/apiIngress')
const errorHandler    = require('./middleware/errorHandler')
const requestLogger   = require('./middleware/requestLogger')
const { env } = require('./config/env')
const { buildCorsOptions } = require('./config/cors')
const { successResponse } = require('./utils/response')
const { createReadinessHandler } = require('./utils/readiness')
const { createDrainMiddleware } = require('./utils/runtimeLifecycle')
const { httpDrain } = require('./utils/httpDrain')
const { pool } = require('./config/db')

// ─── 启动安全校验 ─────────────────────────────────────────────────────────────

const app = express()

// 统一声明 JSON 输出为 UTF-8，避免部分客户端按本地代码页误解析中文
app.set('json charset', 'utf-8')

// 位于 Nginx / 负载均衡后时开启，否则 req.protocol 多为 http，拼出的安装包下载地址会变成 http://，
// 公网若仅开放 443，Windows 客户端更新下载会失败（0.3.x 等旧版依赖接口返回的可访问 URL）。
if (env.TRUST_PROXY) {
  app.set('trust proxy', buildTrustedProxy())
}

const isProd = env.IS_PROD

// ─── 安全与解析中间件 ─────────────────────────────────────────────────────────
// 本地 http://127.0.0.1 开发时，Helmet 默认 CSP 含 upgrade-insecure-requests，浏览器会把
// http 整页导航升级为 https，本地无证书则显示「无法访问」；curl 不受 CSP 影响故仍能访问。
app.use(
  helmet(
    isProd
      ? {}
      : {
          contentSecurityPolicy: {
            directives: {
              upgradeInsecureRequests: null,
            },
          },
          strictTransportSecurity: false,
        },
  ),
)
app.use(cors(buildCorsOptions(env)))
app.use(requestLogger)

// ─── 健康检查 ─────────────────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  return successResponse(res, null, '极序 Flow API is running')
})

// /api/health — PDA 网络状态检测（无需登录，高优先级）
app.get('/api/health', (req, res) => {
  return successResponse(res, { status: 'ok', timestamp: new Date().toISOString() }, 'ok')
})

// 部署与服务监控验证应用自己的连接池；存活探针仍不依赖数据库。
app.get('/api/ready', createReadinessHandler(pool))

// 已进入的请求继续完成；退出期间拒绝新业务，避免继续借用待关闭的连接池。
app.use(createDrainMiddleware())

// ─── 全局 API 限流 ─────────────────────────────────────────────────────────────
// 防异常爆刷的基础防护。阈值默认宽松，兼容同一客户出口 IP（NAT）下多台 PDA / 桌面端并发；
// 可用环境变量 RATE_LIMIT_WINDOW_MS / RATE_LIMIT_MAX 调整。登录接口另有更严格的专用限流。
// 健康检查 /health、/api/health 已在上方注册，不经过此中间件，PDA 网络探测不受影响。
app.use('/api', createApiLimiter())
app.use('/api/auth/login', loginLimiter)
app.use('/api', createRequestConcurrencyGuard())
// 小满共用现有入口保护；其32KiB正文必须在身份与权限验证之后解析。
app.use('/api/assistant', require('./modules/assistant/assistant.routes'))
app.use('/api', express.json({ limit: '2mb' }))
app.use('/api', express.urlencoded({ extended: false, limit: '64kb', parameterLimit: 1000 }))
app.use('/api', validateBodyBudget)

// ─── 业务路由（按模块在此注册）────────────────────────────────────────────────

app.use('/api/auth',       require('./modules/auth/auth.routes'))
app.use('/api/users',      require('./modules/users/users.routes'))
app.use('/api/departments', require('./modules/departments/departments.routes'))
app.use('/api/approvals',   require('./modules/approvals/approvals.routes'))
app.use('/api/warehouses', require('./modules/warehouses/warehouses.routes'))
app.use('/api/suppliers',  require('./modules/suppliers/suppliers.routes'))
app.use('/api/kits',       require('./modules/kits/kits.routes'))
app.use('/api/products',   require('./modules/products/products.routes'))
app.use('/api/inventory',  require('./modules/inventory/inventory.routes'))
app.use('/api/stock-outbound-orders', require('./modules/stock-outbound/stock-outbound.routes'))
app.use('/api/customers',  require('./modules/customers/customers.routes'))
app.use('/api/customer-addresses', require('./modules/customer-addresses/customer-addresses.routes'))
app.use('/api/carriers',   require('./modules/carriers/carriers.routes'))
app.use('/api/logistics',  require('./modules/logistics/logistics.routes'))
app.use('/api/purchase',   require('./modules/purchase/purchase.routes'))
app.use('/api/procurement', require('./modules/procurement/procurement.routes'))
app.use('/api/sale',       require('./modules/sale/sale.routes'))
app.use('/api/stockcheck', require('./modules/stockcheck/stockcheck.routes'))
app.use('/api/disposals',  require('./modules/disposal/disposal.routes'))
app.use('/api/supplier-refunds', require('./modules/refunds/supplier-refunds.routes'))
app.use('/api/refunds',    require('./modules/refunds/refund-orders.routes'))
app.use('/api/credit-overrides', require('./modules/credit-overrides/credit-overrides.routes'))
app.use('/api/dashboard',  require('./modules/dashboard/dashboard.routes'))
app.use('/api/settings',   require('./modules/settings/settings.routes'))
app.use('/api/roles',      require('./modules/roles/roles.routes'))
app.use('/api/reports',    require('./modules/reports/reports.routes'))
app.use('/api/reports',    require('./modules/reports/reports.trade.routes'))
app.use('/api/export',     require('./modules/export/export.routes'))
app.use('/api/import',     require('./modules/import/import.routes'))
app.use('/api/transfer',   require('./modules/transfer/transfer.routes'))
app.use('/api/returns',    require('./modules/returns/returns.routes'))
app.use('/api/return-tasks', require('./modules/return-tasks/return-tasks.routes'))
app.use('/api/payments',   require('./modules/payments/payments.routes'))
app.use('/api/finance',    require('./modules/finance/finance.routes'))
app.use('/api/accounting', require('./modules/accounting/accounting.routes'))
app.use('/api/hr', require('./modules/hr/hr.routes'))
app.use('/api/oplogs',         require('./modules/oplogs/oplogs.routes'))
app.use('/api/fulfillment', require('./modules/fulfillment/fulfillment.routes'))
app.use('/api/document-activity', require('./modules/document-activity/document-activity.routes'))
app.use('/api/notifications',  require('./modules/notifications/notifications.routes'))
app.use('/api/search',         require('./modules/search/search.routes'))
app.use('/api/warehouse-tasks', require('./modules/warehouse-tasks/warehouse-tasks.routes'))
app.use('/api/price-lists',    require('./modules/price-lists/price-lists.routes'))
app.use('/api/price-change',   require('./modules/price-change/price-change.routes'))
app.use('/api/categories',    require('./modules/categories/categories.routes'))
app.use('/api/knowledge',     require('./modules/knowledge/knowledge.routes'))
app.use('/api/print-templates', require('./modules/print-templates/print-templates.routes'))
app.use('/api/printers',       require('./modules/printers/printers.routes'))
app.use('/api/print-jobs',     require('./modules/print-jobs/print-jobs.routes'))
app.use('/api/locations',       require('./modules/locations/locations.routes'))
app.use('/api/racks',           require('./modules/racks/racks.routes'))
app.use('/api/scan-logs',      require('./modules/scan-logs/scan-logs.routes'))
app.use('/api/inbound-tasks',  require('./modules/inbound-tasks/inbound-tasks.routes'))
app.use('/api/admin',         require('./modules/admin/admin.routes'))
app.use('/api/containers',     require('./modules/containers/containers.routes'))
app.use('/api/plastic-boxes', require('./modules/plastic-boxes/plastic-boxes.routes'))
app.use('/api/picking-waves',  require('./modules/picking-waves/picking-waves.routes'))
app.use('/api/packages',       require('./modules/packages/packages.routes'))
app.use('/api/sorting-bins',   require('./modules/sorting-bins/sorting-bins.routes'))
app.use('/api/pda',            require('./modules/pda/pda.routes'))
app.use('/api/printer-bindings', require('./modules/printer-bindings/printer-bindings.routes'))
app.use('/api/app-update',     require('./modules/app-update/app-update.routes'))
app.use('/api/system',         require('./modules/system/system.routes'))
app.use('/api/pda-devices',    require('./modules/pda-devices/pda-devices.routes'))
app.use('/api/portal',         require('./modules/portal/portal.routes'))

// ─── 桌面端安装包静态资源（必须在所有 /api 之后、404 之前）────────────────────────
// express.static 对「目录 URL」无 index 时会 next()，若无下列路由会落到全局 404 →「接口不存在」
const downloadsPath = env.APP_UPDATE_DOWNLOADS_DIR
const versionsPath = path.join(downloadsPath, 'versions')
const currentPath = path.join(downloadsPath, 'current')
console.log('[Downloads] 📦 权威静态目录绝对路径:', downloadsPath)
if (!fs.existsSync(downloadsPath)) {
  fs.mkdirSync(downloadsPath, { recursive: true })
  console.log('[Downloads] ❌→✅ 目录不存在，已自动创建')
} else {
  console.log('[Downloads] ✅ downloads 目录存在')
}
try {
  const list = fs.readdirSync(downloadsPath)
  console.log('[Downloads] 📁 文件列表:', list.length ? list.join(', ') : '(空目录)')
} catch (e) {
  console.warn('[Downloads] 无法读取目录:', e.message)
}

function logDeprecatedDownloadsAccess(req) {
  // 2026-08-22 降噪：console.warn 逐请求打日志无 requestId 且刷屏——改 logger.warn（带 requestId 上下文）
  const logger = require('./utils/logger')
  logger.warn('[Downloads] DEPRECATED /downloads alias accessed; use /versions/ or /current/ for new clients.', {
    method: req.method,
    path: diagnosticPath(req),
  }, 'Downloads')
}

function deprecatedDownloadsOnly(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.set('Allow', 'GET, HEAD')
    return res.status(405).json({
      success: false,
      message: '/downloads 已废弃，仅保留 GET/HEAD 静态兼容访问',
      data: null,
    })
  }
  logDeprecatedDownloadsAccess(req)
  res.set('Warning', '299 FlowCube "/downloads is deprecated; use /versions or /current"')
  res.set('X-FlowCube-Deprecated-Alias', '/downloads; use /versions or /current')
  next()
}

app.use('/downloads', deprecatedDownloadsOnly)

// /downloads is kept only as a deprecated GET/HEAD compatibility alias. New manifests must use /versions/ or /current/.
app.use('/downloads', express.static(downloadsPath, {
  index: false,
  setHeaders(res) {
    res.setHeader('Warning', '299 FlowCube "/downloads is deprecated; use /versions or /current"')
    res.setHeader('X-FlowCube-Deprecated-Alias', '/downloads; use /versions or /current')
  },
}))
app.use('/versions', express.static(versionsPath))
app.use('/current', express.static(currentPath))

// ─── 404 处理 ─────────────────────────────────────────────────────────────────

app.use((req, res) => {
  res.status(404).json({ success: false, message: '接口不存在', data: null })
})

// ─── 全局错误处理（必须最后注册）─────────────────────────────────────────────

app.use(errorHandler)

// Observe existing async middleware/controllers, including work after a client disconnect.
httpDrain.trackAppHandlers(app)

module.exports = app
