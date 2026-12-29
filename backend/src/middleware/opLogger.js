const { pool } = require('../config/db')
const logger = require('../utils/logger')
const { httpDrain } = require('../utils/httpDrain')
const { resolveOperation } = require('../modules/document-activity/document-operation')

// 精确键匹配集合：PDA 设备密钥/会话令牌、幂等键等均不得明文落库。
// 除精确匹配外，sanitizeBody 还会把键名做 snake_case → camelCase 归一化后再次比对，
// 防止漏网（如 device_secret 是 deviceSecret 的 snake_case 变体）。
const SENSITIVE_FIELDS = new Set([
  'password', 'newPassword', 'oldPassword', 'confirmPassword', 'currentPassword',
  'token', 'secret', 'apiKey', 'accessToken', 'refreshToken',
  'deviceSecret', 'sessionToken', 'idempotencyKey', 'credential', 'clientCredential', 'printClientCredential',
])

function isSensitiveKey(k) {
  if (SENSITIVE_FIELDS.has(k)) return true
  // snake_case / kebab-case → camelCase 归一化后再次比对（device_secret → deviceSecret、idempotency-key → idempotencyKey）
  const normalized = k.replace(/[_-]([a-z])/g, (_, c) => c.toUpperCase())
  return SENSITIVE_FIELDS.has(normalized)
}

function sanitizeBody(body) {
  if (!body || typeof body !== 'object') return body
  if (Array.isArray(body)) return body.map(sanitizeBody)
  const out = {}
  for (const [k, v] of Object.entries(body)) {
    out[k] = isSensitiveKey(k) ? '***' : (typeof v === 'object' && v !== null ? sanitizeBody(v) : v)
  }
  return out
}

const MODULE_MAP = {
  '/api/auth': 'auth', '/api/users': 'users', '/api/warehouses': 'warehouses',
  '/api/suppliers': 'suppliers', '/api/products': 'products', '/api/inventory': 'inventory',
  '/api/customers': 'customers', '/api/purchase': 'purchase', '/api/sale': 'sale',
  '/api/stockcheck': 'stockcheck', '/api/transfer': 'transfer', '/api/returns': 'returns',
  '/api/payments': 'payments', '/api/settings': 'settings',
  '/api/categories': 'categories', '/api/warehouse-tasks': 'warehouse-tasks',
  '/api/inbound-tasks': 'inbound-tasks', '/api/containers': 'containers',
  '/api/picking-waves': 'picking-waves', '/api/packages': 'packages',
  '/api/sorting-bins': 'sorting-bins', '/api/pda': 'pda',
  '/api/printer-bindings': 'printer-bindings', '/api/price-lists': 'price-lists',
  '/api/print-templates': 'print-templates', '/api/printers': 'printers',
  '/api/print-jobs': 'print-jobs', '/api/locations': 'locations',
  '/api/racks': 'racks', '/api/scan-logs': 'scan-logs',
  '/api/admin': 'admin', '/api/search': 'search',
  '/api/notifications': 'notifications', '/api/oplogs': 'oplogs',
  '/api/export': 'export', '/api/import': 'import',
  '/api/dashboard': 'dashboard', '/api/roles': 'roles',
  '/api/reports': 'reports', '/api/carriers': 'carriers',
  '/api/app-update': 'app-update',
  // 2026-08-21 审计修复：财务/会计/审批/HR 等写操作此前全记成 module='system'，
  // 审计按模块过滤失效——直接改钱的模块反而最难追溯
  '/api/finance': 'finance', '/api/refunds': 'refunds',
  '/api/accounting': 'accounting',
  '/api/hr': 'hr', '/api/approvals': 'approvals',
  '/api/credit-overrides': 'credit-overrides', '/api/disposals': 'disposal',
  '/api/departments': 'departments', '/api/customer-addresses': 'customer-addresses',
  '/api/procurement': 'procurement', '/api/logistics': 'logistics',
  '/api/plastic-boxes': 'plastic-boxes', '/api/pda-devices': 'pda-devices',
  '/api/system': 'system', '/api/assistant': 'assistant',
  '/api/kits': 'kits', '/api/stock-outbound-orders': 'stock-outbound-orders',
  '/api/supplier-refunds': 'supplier-refunds', '/api/return-tasks': 'return-tasks',
  '/api/fulfillment': 'fulfillment', '/api/price-change': 'price-change',
  '/api/knowledge': 'knowledge', '/api/portal': 'portal',
  '/api/document-activity': 'document-activity',
}

function getModule(path) {
  // 使用可信挂载前缀，按完整路径段匹配，防止 /api/pda 吞掉 /api/pda-devices。
  const prefix = /^\/api\/[^/]+/i.exec(path)?.[0].toLowerCase()
  return MODULE_MAP[prefix] || 'system'
}

function printPollKind(method, path) {
  // Express 允许大小写变化和一个尾斜杠。只识别这两个 POST 路由，审计仍使用原路径。
  if (method !== 'POST') return null
  if (/^\/api\/printers\/client-heartbeat\/?$/i.test(path)) return 'heartbeat'
  if (/^\/api\/print-jobs\/claim-client\/?$/i.test(path)) return 'claim'
  return null
}

function shouldRecordOperation(method, path, statusCode, body) {
  // 桌面端周期性轮询不是用户操作；异常和实际领取仍留痕。
  const success = statusCode >= 200 && statusCode < 300 && body?.success === true
  if (!success) return true
  const kind = printPollKind(method, path)
  return kind !== 'heartbeat' && !(kind === 'claim' && Array.isArray(body.data) && body.data.length === 0)
}

function opLogger(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || !((req.operationActor || req.user)?.userId) || req.operationLogStarted) return next()
  req.operationLogStarted = true

  const requestPath = (req.originalUrl || req.path).split('?')[0]
  const moduleName = getModule(req.baseUrl || requestPath)
  const logPath = req.operationLogPaths?.audit || requestPath
  const diagnostic = req.operationLogPaths?.diagnostic || requestPath
  // 登录和退出由认证控制器在验证后设置 operationActor；其他路由使用认证中间件身份。
  const actor = () => req.operationActor || req.user
  const userId = () => actor()?.userId ?? null
  const userName = () => actor()?.username || actor()?.realName || null
  // 资金表单包含银行资料，入库前排除整个正文，同时覆盖平铺格式、版本封装和校验失败。
  const fundForm = (req.method === 'POST' && /^\/api\/finance\/(accounts|transfers|other-transactions)\/?$/i.test(requestPath))
    || (req.method === 'PUT' && /^\/api\/finance\/accounts\/[^/]+\/?$/i.test(requestPath))
  // 旧客户端上报可能包含完整地址和渲染堆栈。操作审计只留身份、动作及结果。
  const errorReport = req.method === 'POST' && /^\/api\/system\/error-report\/?$/i.test(requestPath)
  const safe = fundForm || errorReport ? null : sanitizeBody(req.body)
  const bodyStr = safe && Object.keys(safe).length
    ? JSON.stringify(safe).substring(0, 500)
    : null
  const ip = req.ip || req.socket?.remoteAddress || null
  const originalJson = res.json.bind(res)
  const originalSend = res.send?.bind(res)
  const deliver = send => {
    try { send() } catch (error) {
      res.json = originalJson
      if (originalSend) res.send = originalSend
      next(error)
    }
  }
  // 高频打印客户端轮询保持原有免记录语义；实际领取结果由打印任务自身留痕。
  if (printPollKind(req.method, requestPath)) {
    res.json = function (body) {
      if (!shouldRecordOperation(req.method, requestPath, res.statusCode, body)) return originalJson(body)
      httpDrain.trackWork(pool.query(
        `INSERT INTO operation_logs (user_id,user_name,action,method,path,module,request_body,status_code,ip) VALUES (?,?,?,?,?,?,?,?,?)`,
        [userId(), userName(), `${req.method} ${logPath}`, req.method, logPath, moduleName, bodyStr, res.statusCode, ip],
      ).catch(error => logger.error('写入打印轮询日志失败', error, { path: diagnostic }, 'OPLOG'))
        .finally(() => deliver(() => originalJson(body))))
      return res
    }
    return next()
  }

  // 请求进入业务路由前先持久化意图。业务提交后即使进程退出，待确认记录仍可追查。
  void httpDrain.trackWork(pool.query(
    `INSERT INTO operation_logs (user_id,user_name,action,method,path,module,request_body,status_code,ip) VALUES (?,?,?,?,?,?,?,?,?)`,
    [userId(), userName(), `${req.method} ${logPath}`, req.method, logPath, moduleName, bodyStr, null, ip],
  ).then(([logged]) => {
  req.operationLogId = Number(logged.insertId)
  let jsonDispatch = false
  const complete = (statusCode, body) => {
    const operation = resolveOperation(req.method, requestPath, statusCode, body)
    const needsEventInsert = Boolean(operation && req.documentChangeHandled !== true)
    return (async () => {
      const conn = await pool.getConnection()
      try {
        if (!needsEventInsert) {
          // 无需写入 document_operation_events 时省去 BEGIN/COMMIT 两次事务往返
          await conn.query(
            'UPDATE operation_logs SET user_id=?,user_name=?,status_code=?,document_change_handled=? WHERE id=?',
            [userId(), userName(), statusCode, req.documentChangeHandled === true ? 1 : null, logged.insertId],
          )
          return
        }
        await conn.beginTransaction()
        await conn.query('UPDATE operation_logs SET user_id=?,user_name=?,status_code=?,document_change_handled=? WHERE id=?',
          [userId(), userName(), statusCode, req.documentChangeHandled === true ? 1 : null, logged.insertId])
        // 仅保存明确的操作说明，不复制请求体或认证、付款等字段。
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : null
        await conn.query(
          `INSERT INTO document_operation_events
           (document_type,document_id,operation_log_id,title,description,created_by,created_by_name)
           VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE operation_log_id=VALUES(operation_log_id)`,
          [operation.type, operation.id, logged.insertId, operation.title, reason, userId(), actor()?.realName || userName()],
        )
        await conn.commit()
      } catch (error) {
        if (needsEventInsert) await conn.rollback()
        throw error
      } finally {
        conn.release()
      }
    })().catch(error => {
      logger.error('完成操作日志失败，保留待确认记录', error, { path: diagnostic, method: req.method }, 'OPLOG')
    })
  }
  // 流响应由控制器在明确的终态事件后补记，不拦截通用 end，也不将中断当作确认成功。
  req.completeStreamLog = statusCode => complete(statusCode, null)
  const finalize = (body, send) => {
    httpDrain.trackWork(complete(res.statusCode, body).finally(() => deliver(send)))
    return res
  }
  res.json = function (body) {
    return finalize(body, () => {
      jsonDispatch = true
      try { return originalJson(body) } finally { jsonDispatch = false }
    })
  }
  if (originalSend) {
    res.send = function (body) {
      if (jsonDispatch) return originalSend(body)
      return finalize(null, () => originalSend(body))
    }
  }
  next()
  }).catch(next))
}

module.exports = opLogger
module.exports.sanitizeBody = sanitizeBody
module.exports.isSensitiveKey = isSensitiveKey
module.exports.SENSITIVE_FIELDS = SENSITIVE_FIELDS
module.exports.shouldRecordOperation = shouldRecordOperation
