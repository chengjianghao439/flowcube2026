/**
 * 全局「ERP 不得直改库存 / PDA 专属物理执行」边界静态契约守卫
 *
 * 目标：从源码级锁死全部 11 项物理库存变动入口：
 * 1. 所有物理容器/库存变动路由必须同时挂载 `pdaOnly` 与 `pdaSessionRequired()`；
 * 2. 已封堵的 ERP 直改库存入口必须显式返回 410，且不再直接写入容器或库存表；
 * 3. 两段式流程（收货撤回、盘点强制 PDA 审批、期初导入暂存、调拨在途差异审批、退货逐箱核对）
 *    的后端关键闸门不被意外删改。
 *
 * 运行：npm run test:inventory-pda-boundary
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loader } = require('./helpers/offlineModuleLoader')

const ROOT = path.resolve(__dirname, '..')

test('已迁移的八类库存动作在读写连接前拒绝，并指向实际存在的作业入口', async () => {
  let touched = 0
  const forbidden = new Proxy({}, { get() { touched += 1; throw new Error('不应读写数据库') } })
  const load = loader(new Map([
    [path.join(ROOT, 'backend/src/config/db.js'), { pool: forbidden }],
  ]))
  const { MOVE_TYPE, moveStock } = load(path.join(ROOT, 'backend/src/engine/inventoryEngine.js'))
  const cases = [
    ['PURCHASE_IN', 'inbound-tasks', 'receive', /PDA.*收货.*上架/],
    ['TRANSFER_OUT', 'transfer', 'scanOut', /源仓.*PDA.*扫出/],
    ['TRANSFER_IN', 'transfer', 'scanIn', /目标仓.*PDA.*扫入/],
    ['STOCKCHECK', 'stockcheck', 'submit', /盘点/],
    ['PURCHASE_RET', 'warehouse-tasks', 'ship', /出库/],
    ['SALE_RET', 'return-tasks', 'receive', /收货.*质检.*上架/],
    ['MANUAL_IN', 'inbound-tasks', 'putaway', /手动入库已关闭.*PDA.*收货.*上架/],
    ['MANUAL_OUT', 'stock-outbound', 'executeByPda', /其他出库.*PDA/],
  ]
  for (const [name, target, action, hint] of cases) {
    const service = load(path.join(ROOT, 'backend/src/modules', target, target + '.service.js'))
    assert.equal(typeof service[action], 'function', target + '.' + action)
    await assert.rejects(moveStock(forbidden, { moveType: MOVE_TYPE[name], qty: 1 }), error => {
      assert.equal(error.statusCode, 500)
      assert.ok(error.message.includes(target + '.service.' + action + '()'), error.message)
      assert.match(error.message, hint)
      assert.match(error.message, /禁止直接调用 moveStock\(\)/)
      return true
    })
    assert.equal(touched, 0)
  }
})

test('已停用手动入库和调整在连接池繁忙时仍然拒绝，内部出库继续经过事务入口', async () => {
  let acquired = 0
  const saturated = new Error('busy')
  const pool = { async getConnection() { acquired += 1; throw saturated } }
  const load = loader(new Map([
    [path.join(ROOT, 'backend/src/config/db.js'), { pool }],
  ]))
  const { changeStock } = load(path.join(ROOT, 'backend/src/modules/inventory/inventory.service.js'))
  for (const [type, message] of [
    [1, '手动入库已关闭：请通过入库任务收货上架'],
    [3, '库存调整已关闭：请通过盘点单处理'],
  ]) {
    await assert.rejects(changeStock({ type }), { statusCode: 403, message })
    assert.equal(acquired, 0)
  }
  await assert.rejects(changeStock({ type: 2 }), error => error === saturated)
  assert.equal(acquired, 1)
})

function readCodeNoLineComments(relPath) {
  const fullPath = path.join(ROOT, relPath)
  const raw = fs.readFileSync(fullPath, 'utf8')
  // 按 AGENTS.md §0.1 约定：只剔整行注释与块注释，避免破坏行内 URL/正则字面量
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter(line => !/^\s*\/\//.test(line))
    .join('\n')
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractRouteCalls(code) {
  const calls = []
  const re = /router\.(get|post|put|patch|delete)\s*\(/g
  let match
  while ((match = re.exec(code)) !== null) {
    const method = match[1].toUpperCase()
    let idx = match.index + match[0].length
    let depth = 1
    let quote = null
    while (idx < code.length && depth > 0) {
      const ch = code[idx]
      const prev = code[idx - 1]
      if (quote) {
        if (ch === quote && prev !== '\\') quote = null
      } else if (ch === '\'' || ch === '"' || ch === '`') {
        quote = ch
      } else if (ch === '(') {
        depth++
      } else if (ch === ')') {
        depth--
      }
      idx++
    }
    const body = code.slice(match.index + match[0].length, idx - 1)
    const pathMatch = body.match(/^\s*(['"`])([^'"`]+)\1/)
    if (pathMatch) {
      calls.push({ method, routePath: pathMatch[2], body })
    }
  }
  return calls
}

function assertPdaRouteGuarded(relFile, requiredRoutes) {
  const code = readCodeNoLineComments(relFile)
  const calls = extractRouteCalls(code)
  for (const { method, routePath } of requiredRoutes) {
    const matched = calls.filter(c => c.method === method && c.routePath === routePath)
    assert.ok(
      matched.length >= 1,
      `[${relFile}] 缺少预期路由 ${method} ${routePath}`,
    )
    for (const call of matched) {
      assert.match(
        call.body,
        /\bpdaOnly\b/,
        `[${relFile}] 物理库存写路由 ${method} ${routePath} 必须挂载 pdaOnly 中间件`,
      )
      assert.match(
        call.body,
        /\bpdaSessionRequired\s*\(/,
        `[${relFile}] 物理库存写路由 ${method} ${routePath} 必须挂载 pdaSessionRequired() 中间件`,
      )
      assert.match(
        call.body,
        /\brequire(?:Any)?PdaExecution\s*\(/,
        `[${relFile}] 物理库存写路由 ${method} ${routePath} 必须挂载 requirePdaExecution / requireAnyPdaExecution（禁超级管理员旁路）`,
      )
    }
  }
}

test('全部物理库存/容器变动路由必须同时挂载 pdaOnly、pdaSessionRequired() 与 requirePdaExecution()', () => {
  const routeMatrix = [
    ['backend/src/modules/inventory/inventory.routes.js', [
      { method: 'PUT', routePath: '/containers/:containerId/location' },
      { method: 'POST', routePath: '/containers/batch-move' },
      { method: 'POST', routePath: '/containers/:id/split' },
      { method: 'POST', routePath: '/containers/:id/split-cases' },
      { method: 'POST', routePath: '/containers/merge-cases' },
      { method: 'POST', routePath: '/containers/confirm-barcode' },
    ]],
    ['backend/src/modules/plastic-boxes/plastic-boxes.routes.js', [
      { method: 'POST', routePath: '/:id/fill' },
      { method: 'POST', routePath: '/:id/repack' },
    ]],
    ['backend/src/modules/disposal/disposal.routes.js', [
      { method: 'POST', routePath: '/:id/dispose' },
    ]],
    ['backend/src/modules/stock-outbound/stock-outbound.routes.js', [
      { method: 'POST', routePath: '/:id/execute' },
    ]],
    ['backend/src/modules/inbound-tasks/inbound-tasks.routes.js', [
      { method: 'POST', routePath: '/:id/receive' },
      { method: 'POST', routePath: '/:id/putaway' },
      { method: 'POST', routePath: '/:id/void-verify-container' },
      { method: 'POST', routePath: '/:id/void-receipt' },
    ]],
    ['backend/src/modules/stockcheck/stockcheck.routes.js', [
      { method: 'POST', routePath: '/:id/request-approval' },
      { method: 'POST', routePath: '/:id/items/:itemId/scan' },
      { method: 'POST', routePath: '/:id/items/:itemId/refresh' },
      { method: 'POST', routePath: '/:id/cancel' },
      { method: 'POST', routePath: '/:id/items/:itemId/surplus' },
      { method: 'POST', routePath: '/:id/surplus/:surplusId/confirm-barcode' },
      { method: 'POST', routePath: '/:id/locations/:locationId/scan' },
      { method: 'POST', routePath: '/:id/submit' },
    ]],
    ['backend/src/modules/import/import.routes.js', [
      { method: 'POST', routePath: '/stock-batches/:id/items/:itemId/verify' },
      { method: 'POST', routePath: '/stock-batches/:id/scans/:scanId/confirm-barcode' },
      { method: 'POST', routePath: '/stock-batches/:id/request-approval' },
      { method: 'POST', routePath: '/stock-batches/:id/complete' },
    ]],
    ['backend/src/modules/transfer/transfer.routes.js', [
      { method: 'POST', routePath: '/:id/scan-out' },
      { method: 'POST', routePath: '/:id/scan-in' },
      { method: 'POST', routePath: '/:id/discrepancy/report' },
      { method: 'POST', routePath: '/:id/discrepancy/execute' },
    ]],
    ['backend/src/modules/warehouse-tasks/warehouse-tasks.routes.js', [
      { method: 'PUT', routePath: '/:id/start-picking' },
      { method: 'PUT', routePath: '/:id/ready' },
      { method: 'PUT', routePath: '/:id/sort-done' },
      { method: 'PUT', routePath: '/:id/check-done' },
      { method: 'PUT', routePath: '/:id/pack-done' },
      { method: 'POST', routePath: '/:id/verify-return-barcode' },
      { method: 'PUT', routePath: '/:id/ship' },
      { method: 'POST', routePath: '/:id/ship-photos' },
      { method: 'DELETE', routePath: '/:id/ship-photos/:photoId' },
      { method: 'POST', routePath: '/adjustment-requests/:requestId/report-intercept' },
      { method: 'POST', routePath: '/adjustments/package-voids/:voidId/confirm' },
      { method: 'POST', routePath: '/adjustments/container-returns/:returnId/confirm' },
    ]],
    ['backend/src/modules/packages/packages.routes.js', [
      { method: 'POST', routePath: '/' },
      { method: 'POST', routePath: '/:id/add-item' },
      { method: 'POST', routePath: '/:id/remove-item' },
      { method: 'POST', routePath: '/:id/void' },
      { method: 'PUT', routePath: '/:id/finish' },
      { method: 'POST', routePath: '/:id/verify-ship' },
    ]],
    ['backend/src/modules/scan-logs/scan-logs.routes.js', [
      { method: 'POST', routePath: '/' },
      { method: 'POST', routePath: '/check' },
      { method: 'POST', routePath: '/cancel-return' },
      { method: 'POST', routePath: '/cancel-return/box' },
    ]],
    ['backend/src/modules/return-tasks/return-tasks.routes.js', [
      { method: 'POST', routePath: '/:id/receive' },
      { method: 'POST', routePath: '/:id/check' },
      { method: 'POST', routePath: '/:id/putaway' },
    ]],
  ]

  for (const [relFile, routes] of routeMatrix) {
    assertPdaRouteGuarded(relFile, routes)
  }
})

test('已废止的 ERP 直改库存入口必须返回 410 且不再修改容器或库存', () => {
  const adminCtrl = readCodeNoLineComments('backend/src/modules/admin/admin.controller.js')
  assert.match(adminCtrl, /410/)
  assert.match(adminCtrl, /ADMIN_PUTAWAY_DEPRECATED/)
  assert.doesNotMatch(adminCtrl, /putawayAll\(/)
  for (const file of fs.readdirSync(path.join(ROOT, 'backend/src/modules/admin')).filter(file => file.endsWith('.js'))) {
    const code = readCodeNoLineComments('backend/src/modules/admin/' + file)
    assert.doesNotMatch(code, /\bexecutePutaway\b|require\(['"]\.\.\/inbound-tasks\//, file)
  }

  const invCtrl = readCodeNoLineComments('backend/src/modules/inventory/inventory.controller.js')
  assert.match(invCtrl, /410/)
  assert.match(invCtrl, /MANUAL_OUTBOUND_MOVED/)
  assert.doesNotMatch(invCtrl, /svc\.manualOutbound\(/)

  const scCtrl = readCodeNoLineComments('backend/src/modules/stockcheck/stockcheck.controller.js')
  assert.match(scCtrl, /410/)
  assert.match(scCtrl, /STOCKCHECK_MANUAL_QTY_DISABLED/)
  assert.doesNotMatch(scCtrl, /svc\.updateItems\(/)
})

test('期初库存导入（import.service.js）只能落暂存核实批，禁止直接建容器或同步库存缓存', () => {
  const importSvc = readCodeNoLineComments('backend/src/modules/import/import.service.js')
  assert.match(importSvc, /stageStockImportRow/)
  assert.doesNotMatch(importSvc, /INSERT\s+INTO\s+inventory_containers/i)
  assert.doesNotMatch(importSvc, /syncStockFromContainers\s*\(/)
})

test('调拨异常了结（forceCloseInTransit）有在途容器时禁止直接作废容器，须走差异审批', () => {
  const transferSvc = readCodeNoLineComments('backend/src/modules/transfer/transfer.service.js')
  const startIdx = transferSvc.indexOf('async function forceCloseInTransit(')
  assert.ok(startIdx >= 0, '未找到 forceCloseInTransit 定义')
  const tail = transferSvc.slice(startIdx)
  const nextFn = tail.slice(30).search(/\nasync function |\nfunction |\nmodule\.exports/)
  const body = nextFn > 0 ? tail.slice(0, nextFn + 30) : tail
  assert.match(body, /TRANSFER_IN_TRANSIT_DISCREPANCY_REQUIRED/)
  assert.doesNotMatch(body, /UPDATE\s+inventory_containers/i)
})

test('收货撤回必须两段式（ERP 发起待撤回 + PDA 全容器逐箱核实）', () => {
  const voidSvc = readCodeNoLineComments('backend/src/modules/inbound-tasks/inbound-tasks.void.js')
  assert.match(voidSvc, /INBOUND_VOID_REQUEST_REQUIRED/)
  assert.match(voidSvc, /INBOUND_VOID_BOXES_UNVERIFIED/)
  assert.match(voidSvc, /inbound_task_void_verifications/)
  // 确保 requestVoidReceipt 不改容器或库存表
  const reqStart = voidSvc.indexOf('async function requestVoidReceipt(')
  assert.ok(reqStart >= 0, '未找到 requestVoidReceipt 定义')
  const tail = voidSvc.slice(reqStart)
  const nextFn = tail.slice(30).search(/\nasync function |\nfunction |\nmodule\.exports/)
  const reqBody = nextFn > 0 ? tail.slice(0, nextFn + 30) : tail
  assert.doesNotMatch(reqBody, /UPDATE\s+inventory_containers/i)
  assert.doesNotMatch(reqBody, /syncStockFromContainers/)
})

test('盘点强制经有审批权的人员在 PDA 确认（无零差异豁免），且落账仅限状态 5', () => {
  const { DOCUMENT_STATUS_RULES } = require('../backend/src/constants/documentStatusRules')
  const actions = DOCUMENT_STATUS_RULES.stockcheck.actions
  assert.deepEqual(actions.requestApproval.from, [1])
  assert.equal(actions.requestApproval.to, 4)
  assert.deepEqual(actions.approveDiff.from, [4])
  assert.equal(actions.approveDiff.to, 5)
  assert.deepEqual(actions.submit.from, [5])
  assert.equal(actions.submit.to, 2)

  const scSvc = readCodeNoLineComments('backend/src/modules/stockcheck/stockcheck.service.js')
  // 审批和驳回不改容器或库存缓存
  const appStart = scSvc.indexOf('async function reviewCount(')
  assert.ok(appStart >= 0, '未找到盘点审批事务')
  const tail = scSvc.slice(appStart)
  const nextFn = tail.slice(30).search(/\nasync function |\nfunction |\nmodule\.exports/)
  const appBody = nextFn > 0 ? tail.slice(0, nextFn + 30) : tail
  assert.doesNotMatch(appBody, /inventory_containers/i)
  assert.doesNotMatch(appBody, /syncStockFromContainers/)
})

test('退货出库发货事务内必须强制校验多箱逐箱核对闭环', () => {
  const shipSvc = readCodeNoLineComments('backend/src/modules/warehouse-tasks/warehouse-tasks.ship.js')
  assert.match(shipSvc, /assertTaskReturnBoxVerificationClosure/)
  const helpers = readCodeNoLineComments('backend/src/modules/warehouse-tasks/warehouse-tasks.helpers.js')
  assert.match(helpers, new RegExp(escapeRegExp('RETURN_BOXES_UNVERIFIED')))
})

test('岗位职责隔离 2B：系统管理员开放最大权限、非库房岗位须显式授予库房资格，强制 PDA 会话选仓，下架 ERP 仓库发货页面', () => {
  const authMw = readCodeNoLineComments('backend/src/middleware/auth.js')
  const pdaExecStart = authMw.indexOf('function requirePdaExecution(')
  assert.ok(pdaExecStart >= 0, '未找到 requirePdaExecution 定义')
  const pdaExecBody = authMw.slice(pdaExecStart)
  assert.match(pdaExecBody, /if\s*\(\s*isSuperAdmin\s*\(\s*req\s*\)\s*\)\s*return\s+next\s*\(\s*\)/)
  assert.match(pdaExecBody, /perms\.includes\(PERMISSIONS\.PDA_WAREHOUSE_EXECUTE\)/)
  assert.match(pdaExecBody, /WAREHOUSE_OPERATOR_REQUIRED/)

  const pdaSessionMw = readCodeNoLineComments('backend/src/middleware/pdaSession.js')
  assert.match(pdaSessionMw, /PDA_DEVICE_WAREHOUSE_REQUIRED/)

  const sessions = readCodeNoLineComments('backend/src/modules/pda/pda.sessions.service.js')
  assert.match(sessions, /PDA_WAREHOUSE_SELECTION_REQUIRED/)
  assert.match(pdaSessionMw, /warehouseId: Number\(row\.session_warehouse_id\)/)

  const routeDefs = readCodeNoLineComments('frontend/src/router/routeDefinitions.ts')
  assert.doesNotMatch(routeDefs, /\/warehouse-shipping\b/)
  assert.doesNotMatch(routeDefs, /WarehouseShippingPage/)

  const routeReg = readCodeNoLineComments('frontend/src/router/routeRegistry.ts')
  assert.doesNotMatch(routeReg, /warehouse-shipping/)
  assert.doesNotMatch(routeReg, /WarehouseShippingPage/)
})

test('改单 1A 与期初核实闭环：PDA 仅回报可否截停、ERP 确认改单生效；期初强制防漏扫且经 ERP 审批后落账', () => {
  const adjSvc = readCodeNoLineComments('backend/src/modules/sale/sale.adjustment-requests.js')
  assert.match(adjSvc, /ADJUSTMENT_PDA_DECISION_MOVED/)
  assert.match(adjSvc, /async function reportAdjustmentIntercept\s*\(/)
  assert.match(adjSvc, /async function confirmAdjustmentRequestByErp\s*\(/)

  const reportStart = adjSvc.indexOf('async function reportAdjustmentIntercept(')
  const reportTail = adjSvc.slice(reportStart)
  const reportEnd = reportTail.slice(30).search(/\nasync function |\nfunction |\nmodule\.exports/)
  const reportBody = reportEnd > 0 ? reportTail.slice(0, reportEnd + 30) : reportTail
  assert.doesNotMatch(reportBody, /UPDATE\s+sale_orders/i, 'PDA 回报截停状态不得修改销售订单')
  assert.doesNotMatch(reportBody, /executeAdjustmentWithConn/, 'PDA 回报截停状态不得直接执行改单')

  const initSvc = readCodeNoLineComments('backend/src/modules/import/import.stock-init.js')
  assert.match(initSvc, /STOCK_INIT_UNSCANNED_BOXES_REMAINING/)
  assert.match(initSvc, /STOCK_INIT_APPROVAL_REQUIRED/)
  assert.match(initSvc, /async function requestInitBatchApproval\s*\(/)
  assert.match(initSvc, /async function approveInitBatch\s*\(/)
  assert.match(initSvc, /async function revokeInitBatchApproval\s*\(/)
  assert.match(initSvc, /changedBoxes/)
  assert.match(initSvc, /driftedBoxes/)
})

test('ERP 审批端闸门（erpOnly + JWT clientType）、期初漂移闸门、盘点正式版本锁与打包只读防自动建箱', () => {
  const erpOnlyMw = readCodeNoLineComments('backend/src/middleware/erpOnly.js')
  assert.match(erpOnlyMw, /ERP_ONLY_ACTION/)
  assert.match(erpOnlyMw, /x-client/)
  assert.match(erpOnlyMw, /x-pda-session/)
  assert.match(erpOnlyMw, /clientType/, 'erpOnly 必须同时校验 JWT 内的 clientType 声明，防止剥离请求头绕过')

  const authSvc = readCodeNoLineComments('backend/src/modules/auth/auth.service.js')
  assert.match(authSvc, /clientType/, 'auth.service.js 必须在签发与刷新 JWT 时写入并延续 clientType')

  const scRoutes = readCodeNoLineComments('backend/src/modules/stockcheck/stockcheck.routes.js')
  const scCalls = extractRouteCalls(scRoutes)
  const draftCancel = scCalls.find(x => x.routePath === '/:id/cancel-draft')
  assert.ok(draftCancel, '电脑需要独立的草稿取消入口')
  assert.match(draftCancel.body, /\berpOnly\b/)
  assert.match(draftCancel.body, /PERMISSIONS\.STOCKCHECK_CANCEL/)
  for (const pathLit of ['/:id/approve-diff', '/:id/reject-diff']) {
    const c = scCalls.find(x => x.routePath === pathLit)
    assert.ok(c, `缺少盘点审批路由 ${pathLit}`)
    assert.match(c.body, /\bpdaOnly\b/)
    assert.match(c.body, /\bpdaSessionRequired\(\)/)
    assert.match(c.body, /requirePermission\(PERMISSIONS\.STOCKCHECK_APPROVE\)/)
    assert.doesNotMatch(c.body, /\berpOnly\b/)
  }

  const impRoutes = readCodeNoLineComments('backend/src/modules/import/import.routes.js')
  const impCalls = extractRouteCalls(impRoutes)
  for (const pathLit of ['/stock-batches/:id/approve', '/stock-batches/:id/reject', '/stock-batches/:id/revoke-approval']) {
    const c = impCalls.find(x => x.routePath === pathLit)
    assert.ok(c, `缺少期初审批路由 ${pathLit}`)
    assert.match(c.body, /\berpOnly\b/, `期初审批路由 ${pathLit} 必须挂载 erpOnly`)
    assert.match(c.body, /PERMISSIONS\.STOCK_INIT_APPROVE/, `期初审批路由 ${pathLit} 必须校验 STOCK_INIT_APPROVE`)
  }

  const transferRoutes = readCodeNoLineComments('backend/src/modules/transfer/transfer.routes.js')
  const transferCalls = extractRouteCalls(transferRoutes)
  for (const pathLit of ['/:id/discrepancy/approve', '/:id/discrepancy/reject']) {
    const c = transferCalls.find(x => x.routePath === pathLit)
    assert.ok(c, `缺少调拨差异审批路由 ${pathLit}`)
    assert.match(c.body, /\berpOnly\b/, `调拨差异审批路由 ${pathLit} 必须挂载 erpOnly`)
  }

  const saleRoutes = readCodeNoLineComments('backend/src/modules/sale/sale.routes.js')
  const saleCalls = extractRouteCalls(saleRoutes)
  const saleConfirm = saleCalls.find(x => x.routePath === '/:id/adjustment-requests/:requestId/confirm')
  assert.ok(saleConfirm, '缺少改单生效确认路由')
  assert.match(saleConfirm.body, /\berpOnly\b/, '销售改单生效确认路由必须挂载 erpOnly')

  const scan = readCodeNoLineComments('backend/src/modules/stockcheck/stockcheck.scan.js')
  assert.match(scan, /assertFormalVersion\(itemVersion\(/)
  assert.match(scan, /assertFormalVersion\(locationVersion\(/)
  assert.match(readCodeNoLineComments('backend/src/modules/stockcheck/stockcheck.versions.js'), /409,\s*'FORMAL_SCANS_CHANGED'/, '盘点正式提交必须校验 expectedFormalVersion 并在正式明细变更时返回 409 FORMAL_SCANS_CHANGED')

  const initSvc = readCodeNoLineComments('backend/src/modules/import/import.stock-init.js')
  assert.match(initSvc, /STOCK_INIT_REVERIFY_REQUIRED/, '期初提交审批与 ERP 批准必须拦截已漂移明细')
  assert.match(initSvc, /STOCK_INIT_DRIFTED_BOX_REVERIFY_REQUIRED/, '期初退回重核必须要求漂移原箱显式重核（reverified），禁止沿用旧实盘数')

  const packPage = readCodeNoLineComments('frontend/src/pages/pda/pack.tsx')
  const autoIdx = packPage.indexOf('const autoCreateKey =')
  assert.ok(autoIdx >= 0, '未找到 pack.tsx 自动建箱逻辑')
  const autoBlock = packPage.slice(autoIdx, autoIdx + 400)
  assert.match(autoBlock, /if\s*\(\s*!canPack\s*\)\s*return/, 'pack.tsx 自动建箱 useEffect 必须先校验 canPack 防止只读查看误建箱')
})

test('反向自检：去掉 pdaOnly、pdaSessionRequired 或 requirePdaExecution 时路由守卫必须报错', () => {
  const brokenNoPdaOnly = "router.post('/:id/dispose', requirePdaExecution('x'), pdaSessionRequired(), ctrl.dispose)"
  const calls1 = extractRouteCalls(brokenNoPdaOnly)
  assert.equal(calls1.length, 1)
  assert.throws(
    () => assert.match(calls1[0].body, /\bpdaOnly\b/),
    /AssertionError|ERR_ASSERTION/,
  )

  const brokenNoSession = "router.post('/:id/dispose', requirePdaExecution('x'), pdaOnly, ctrl.dispose)"
  const calls2 = extractRouteCalls(brokenNoSession)
  assert.equal(calls2.length, 1)
  assert.throws(
    () => assert.match(calls2[0].body, /\bpdaSessionRequired\s*\(/),
    /AssertionError|ERR_ASSERTION/,
  )

  const brokenNoPdaExec = "router.post('/:id/dispose', requirePermission('x'), pdaOnly, pdaSessionRequired(), ctrl.dispose)"
  const calls3 = extractRouteCalls(brokenNoPdaExec)
  assert.equal(calls3.length, 1)
  assert.throws(
    () => assert.match(calls3[0].body, /\brequire(?:Any)?PdaExecution\s*\(/),
    /AssertionError|ERR_ASSERTION/,
  )
})
