'use strict'
// F06, F07(backend), F08, F09, F10(MySQL), F13, F14(backend), F16 后端专项回归测试
process.env.NODE_ENV = process.env.NODE_ENV || 'test'
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-unit-only-32chars'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { loader } = require('./helpers/offlineModuleLoader')

const ROOT = path.resolve(__dirname, '..')

function loadModuleInVm(relPath, stubs) {
  const absPath = path.join(ROOT, relPath)
  const code = fs.readFileSync(absPath, 'utf8')
  const mod = { exports: {} }
  const customRequire = id => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id]
    return require(require.resolve(id, { paths: [path.dirname(absPath)] }))
  }
  const fn = vm.runInNewContext(`(function(require, module, exports, __filename, __dirname){${code}\n})`, {
    console, setTimeout, clearTimeout, Buffer, process, URL, URLSearchParams, Date, Math, JSON, Set, Map, Promise, Number, String, Array, Object, Error, RegExp, Boolean, BigInt,
  }, { filename: absPath })
  fn(customRequire, mod, mod.exports, absPath, path.dirname(absPath))
  return mod.exports
}

// ─── F06: 费用报销草稿同键去重与同事务回执 ──────────────────────────────────
test('F06: 费用报销控制器透传请求键，同键同正文连续提交只创建一张草稿并落库回执', async () => {
  const opStore = new Map()
  let nextClaimId = 1
  const createdClaims = []
  const opReqMod = loadModuleInVm('backend/src/utils/operationRequest.js', {})

  const mockConn = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async query(sql, params = []) {
      if (sql.includes('INSERT INTO operation_requests')) {
        const [requestKey, action, userId, status] = params
        const k = `${requestKey}::${action}`
        if (opStore.has(k)) {
          const err = new Error('dup')
          err.code = 'ER_DUP_ENTRY'
          throw err
        }
        opStore.set(k, { id: opStore.size + 1, request_key: requestKey, action, user_id: userId, status: Number(status ?? 0), response_json: null, response_message: null, resource_type: null, resource_id: null })
        return [{ insertId: opStore.size }]
      }
      if (sql.includes('FROM operation_requests')) {
        const [requestKey, action] = params
        const row = opStore.get(`${requestKey}::${action}`)
        return [row ? [row] : []]
      }
      if (sql.includes('UPDATE operation_requests')) {
        const [status, responseJson, responseMessage, resType, resId, id] = params
        for (const row of opStore.values()) {
          if (row.id === Number(id)) {
            row.status = Number(status)
            row.response_json = responseJson
            row.response_message = responseMessage
            row.resource_type = resType
            row.resource_id = resId
          }
        }
        return [{ affectedRows: 1 }]
      }
      if (sql.includes('INSERT INTO expense_claims')) {
        const id = nextClaimId++
        createdClaims.push({ id, claimNo: params[0] })
        return [{ insertId: id }]
      }
      if (sql.includes('DELETE FROM expense_claim_items')) return [{ affectedRows: 0 }]
      if (sql.includes('FROM expense_categories')) return [[{ id: 1, name: '差旅费' }]]
      if (sql.includes('INSERT INTO expense_claim_items')) return [{ insertId: 1 }]
      if (sql.includes('SUM(amount)')) return [[{ total: '88.50' }]]
      if (sql.includes('UPDATE expense_claims SET total_amount')) return [{ affectedRows: 1 }]
      return [[]]
    },
  }

  const expenseSvc = loadModuleInVm('backend/src/modules/finance/expense-claims.service.js', {
    '../../config/db': { pool: { getConnection: async () => mockConn, query: mockConn.query } },
    '../../utils/codeGenerator': { generateDailyCode: async () => `EX2026120200${nextClaimId}`, generateMasterCode: async () => 'CAT1' },
    '../../utils/operationRequest': opReqMod,
  })
  const ctrl = loadModuleInVm('backend/src/modules/finance/finance.controller.js', {
    './expense-claims.service': expenseSvc,
    './finance-accounts.service': {},
    './finance-dashboard.service': {},
  })

  const body = { title: '出差报销', items: [{ categoryId: 1, amount: 88.5, happenedAt: '2026-12-01', description: '高铁' }] }
  const responses = []
  const callOnce = async () => {
    const req = {
      body,
      headers: { 'x-request-key': 'exp-key-001' },
      user: { userId: 9, realName: '张三', roleId: 2 },
    }
    const res = {
      status(code) { this.statusCode = code; return this },
      json(payload) { responses.push({ status: this.statusCode || 200, payload }); return this },
    }
    await ctrl.expenseCreate(req, res, e => { throw e })
  }

  await callOnce()
  await callOnce()
  assert.equal(createdClaims.length, 1, '同键同正文连续提交只能生成一张草稿')
  assert.equal(responses[0].payload.data.id, 1)
  assert.equal(responses[1].payload.data.id, 1)
  assert.equal(responses[1].payload.data.claimNo, responses[0].payload.data.claimNo)
  const storedReceipt = [...opStore.values()][0]
  assert.equal(storedReceipt.status, 1)
  assert.equal(storedReceipt.resource_type, 'expense_claim')
  assert.equal(storedReceipt.resource_id, 1)
  assert.ok(storedReceipt.action.startsWith('finance.expense.create.'))
})

// ─── F07(backend): assistant.service 透传 X-Company-Id ──────────────────────
test('F07(backend): assistant.service 将 X-Company-Id 注入 FlowClient 与 actor.companyId', async () => {
  let seenClientOpts = null
  let seenActor = null
  const { createAssistantService } = require('../backend/src/modules/assistant/assistant.service')
  const svc = createAssistantService({
    loadRuntime: async () => ({
      FlowClient: class {
        constructor(_base, _token, opts) { seenClientOpts = opts; this.companyId = opts.companyId }
      },
      createAgentRuntime: () => ({
        dispatch: async ({ actor }) => { seenActor = actor; return { ok: true } },
      }),
    }),
    storeFactory: () => ({}),
  })
  await svc.dispatch({
    user: { userId: 5, username: 'fin', realName: '财务', roleId: 2, roleName: '财务', permissions: ['assistant.use'], warehouseIds: [1] },
    headers: { authorization: 'Bearer tok', 'x-client-id': 'cli-1', 'x-company-id': '2' },
    socket: { localPort: 3001 },
    query: {},
    body: {},
  }, { method: 'GET', pathname: '/me' })
  assert.equal(seenClientOpts.companyId, 2)
  assert.equal(seenActor.companyId, 2)
})

// ─── F08: 调拨与盘点创建回执查询复核真实单据仓库范围 ─────────────────────────
test('F08: 调拨与盘点创建回执查询在移除原仓范围后返回 403，仍在范围内时正常放行', async () => {
  const db = {
    async query(sql) {
      if (sql.includes('FROM transfer_orders')) return [[{ id: 101, from_warehouse_id: 2, to_warehouse_id: 3 }]]
      if (sql.includes('FROM inventory_checks')) return [[{ id: 202, warehouse_id: 2 }]]
      return [[]]
    },
  }
  const load = loader(new Map([[require.resolve('../backend/src/config/db'), { pool: db }]]))
  const transferReceipt = load(require.resolve('../backend/src/modules/transfer/transfer.create-receipt'))
  const stockcheckReceipt = load(require.resolve('../backend/src/modules/stockcheck/stockcheck.create-receipt'))
  const trData = { status: 'success', resourceType: 'transfer_order', resourceId: 101, data: { id: 101, orderNo: 'TR001' } }
  const scData = { status: 'success', resourceType: 'stockcheck', resourceId: 202, data: { id: 202, checkNo: 'SC001' } }

  // 仍在仓域内 → 通过
  await transferReceipt.assertTransferCreateReceipt(db, trData, [2], { matchedAction: 'transfer.create.0123456789abcdef' })
  await stockcheckReceipt.assertStockcheckCreateReceipt(db, scData, [2], { matchedAction: 'stockcheck.create.0123456789abcdef' })

  // 原仓被撤销（仅剩仓 1）→ 均拒绝 403 WAREHOUSE_SCOPE_DENIED
  await assert.rejects(
    () => transferReceipt.assertTransferCreateReceipt(db, trData, [1], { matchedAction: 'transfer.create.0123456789abcdef' }),
    err => (err.statusCode === 403 || err.status === 403) && err.code === 'WAREHOUSE_SCOPE_DENIED',
  )
  await assert.rejects(
    () => stockcheckReceipt.assertStockcheckCreateReceipt(db, scData, [1], { matchedAction: 'stockcheck.create.0123456789abcdef' }),
    err => (err.statusCode === 403 || err.status === 403) && err.code === 'WAREHOUSE_SCOPE_DENIED',
  )

  // system.controller 端到端接线验证
  const sysCtrl = loadModuleInVm('backend/src/modules/system/system.controller.js', {
    '../stockcheck/stockcheck.create-receipt': stockcheckReceipt,
    '../../utils/operationRequest': {
      getScopedOperationRequestStatus: async ({ receiptContext }) => {
        receiptContext.matchedAction = 'stockcheck.create.0123456789abcdef'
        return scData
      },
    },
    '../../config/db': { pool: db },
    '../inbound-tasks/inbound-tasks.create-receipt': { ensureInboundCreateReceiptView: async () => {}, assertInboundCreateReceipt: async () => {} },
    '../inbound-tasks/inbound-tasks.edit-receipt': { ensureInboundEditReceiptView: async () => {}, assertInboundEditReceipt: async () => {} },
    '../print-jobs/print-jobs.reprint-intent': { ensureReprintReceiptPermission: async () => {}, assertReprintReceiptScope: async () => {} },
    './system.split-device': { ensureSplitReceiptDevice: async () => {} },
    '../inventory/inventory.split-receipt': { assertSplitReceipt: async () => {} },
    '../sale/sale.commercial-receipts': { assertReceiptScope: async () => {} },
    '../packages/packages.receipt-guard': { assertPrintLabelReceiptConsistent: () => {}, assertCreatePackageReceipt: async () => {} },
  })
  let caughtErr = null
  await sysCtrl.requestStatus(
    { params: { key: 'k1' }, query: { action: 'stockcheck.create' }, user: { userId: 7, warehouseIds: [1] } },
    {},
    err => { caughtErr = err },
  )
  assert.equal(caughtErr?.statusCode, 403)
  assert.equal(caughtErr?.code, 'WAREHOUSE_SCOPE_DENIED')
})

// ─── F09: appendMessage 单连接池无二次借连接 ─────────────────────────────────
test('F09: appendMessage 在单连接池下复用原连接回读，不向 pool 二次借连接且提交后不误回滚', async () => {
  const { createMysqlSessionStore } = require('../backend/src/modules/assistant/session-store.mysql')
  let checkedOut = 0
  let rollbacks = 0
  let commits = 0
  const conn = {
    async beginTransaction() {},
    async commit() { commits++ },
    async rollback() { rollbacks++ },
    release() { checkedOut-- },
    async query(sql, params) {
      if (sql.includes('FROM ai_sessions WHERE id = ?')) return [[{ id: params[0] }]]
      if (sql.includes('COALESCE(MAX(seq)')) return [[{ max_seq: 3 }]]
      if (sql.includes('INSERT INTO ai_session_messages')) return [{ insertId: 99 }]
      if (sql.includes('UPDATE ai_sessions')) return [{ affectedRows: 1 }]
      if (sql.includes('FROM ai_session_messages WHERE id = ?')) {
        return [[{
          id: 99, session_id: 's1', user_id: 1, seq: 4, role: 'user', content: '你好',
          reasoning_content: null, tool_calls_json: null, tool_call_id: null, tool_name: null, ui_blocks_json: null, metadata_json: null, created_at: '2026-12-02 00:00:00',
        }]]
      }
      return [[]]
    },
  }
  const singleConnPool = {
    async getConnection() {
      if (checkedOut >= 1) throw new Error('POOL_EXHAUSTED')
      checkedOut++
      return conn
    },
    async query() {
      throw new Error('POOL_EXHAUSTED_NO_SECOND_CONNECTION_ALLOWED')
    },
  }
  const store = createMysqlSessionStore(singleConnPool)
  const saved = await store.appendMessage('s1', 1, { role: 'user', content: '你好' })
  assert.equal(saved.id, 99)
  assert.equal(saved.seq, 4)
  assert.equal(commits, 1)
  assert.equal(rollbacks, 0)
  assert.equal(checkedOut, 0)
})

// ─── F10(MySQL) + R6: getSession / listSessions / deleteSession 共享状态 SQL 与统一锁序 ─
test('F10(MySQL) + R6: session-store.mysql.js 的计数与删会话保护覆盖旧版待核提案，且 deleteSession/withProposalLock 统一先锁 ai_sessions 再锁 ai_action_proposals', async () => {
  const { createMysqlSessionStore } = require('../backend/src/modules/assistant/session-store.mysql')
  const sqls = []
  const makeFakeConn = (sessionRow = { id: 's1', deleted_at: null }, inFlightRows = [{ id: 'legacy-unknown-1' }]) => ({
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async query(sql) {
      sqls.push(sql)
      if (sql.includes('FROM ai_sessions WHERE id = ? AND user_id = ? FOR UPDATE')) return [[sessionRow]]
      if (sql.includes('SELECT p.id FROM ai_action_proposals p')) return [inFlightRows]
      if (sql.includes('SELECT * FROM ai_action_proposals WHERE id = ? AND user_id = ? FOR UPDATE')) {
        return [[{
          id: 'p1', session_id: 's1', user_id: 1, tool_name: 'sale.create_draft', risk_tier: 'R2',
          request_key: 'k1', status: 'pending_confirm', revision: 1, args_json: '{}', preview_json: '{}',
          preflight_hash: 'h1', expires_at: '2099-01-01 00:00:00', created_at: '2026-12-02 00:00:00', updated_at: '2026-12-02 00:00:00',
        }]]
      }
      return [[]]
    },
  })
  const fakePool = {
    async query(sql) {
      sqls.push(sql)
      if (sql.includes('SELECT session_id FROM ai_action_proposals')) return [[{ session_id: 's1' }]]
      return [[]]
    },
    async getConnection() {
      return makeFakeConn()
    },
  }
  const store = createMysqlSessionStore(fakePool)
  await store.getSession('s1', 1)
  await store.listSessions(1)
  const listSql = sqls.find(q => q.includes('ORDER BY s.last_message_at DESC'))
  assert.ok(listSql && !listSql.includes('summary_text') && !listSql.includes('SELECT s.*'), 'listSessions 应仅取轻概览列，不读取 summary_text')
  await assert.rejects(() => store.deleteSession('s1', 1), err => err.code === 'SESSION_PROPOSAL_IN_FLIGHT')

  const guardedSqls = sqls.filter(q => q.includes('ai_action_proposals p'))
  assert.ok(guardedSqls.length >= 3)
  for (const q of guardedSqls) {
    assert.ok(q.includes('RECEIPT_NOT_FOUND') && q.includes('REQUEST_IN_PROGRESS') && q.includes('receipt_failure'),
      `SQL 缺少旧版待核语义判断: ${q}`)
    assert.ok(q.includes("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(p.error_json, '$.code')), '')"),
      `SQL 缺少 COALESCE 防 NULL 三值陷阱: ${q}`)
  }

  // 验证 deleteSession 锁顺序：ai_sessions FOR UPDATE 在 ai_action_proposals FOR UPDATE 之前
  const delSessionIdx = sqls.findIndex(q => q.includes('FROM ai_sessions WHERE id = ? AND user_id = ? FOR UPDATE'))
  const delPropIdx = sqls.findIndex(q => q.includes('SELECT p.id FROM ai_action_proposals p') && q.includes('FOR UPDATE'))
  assert.ok(delSessionIdx >= 0 && delPropIdx > delSessionIdx, 'deleteSession 必须先锁 ai_sessions 再锁 ai_action_proposals')

  // 验证 withProposalLock 锁顺序及 sessionDeleted 透传
  sqls.length = 0
  let seenProposal = null
  await store.withProposalLock('p1', 1, async proposal => { seenProposal = proposal })
  const lockSessionIdx = sqls.findIndex(q => q.includes('FROM ai_sessions WHERE id = ? AND user_id = ? FOR UPDATE'))
  const lockPropIdx = sqls.findIndex(q => q.includes('FROM ai_action_proposals WHERE id = ? AND user_id = ? FOR UPDATE'))
  assert.ok(lockSessionIdx >= 0 && lockPropIdx > lockSessionIdx, 'withProposalLock 必须先锁 ai_sessions 再锁 ai_action_proposals')
  assert.equal(seenProposal.sessionDeleted, false)
})

// ─── F13: 盘点列表与任务统计按 warehouseId 与可见仓求交集 ─────────────────────
test('F13: stockcheck.list 与 warehouse-tasks.stats 按指定 warehouseId 与用户范围求交集（覆盖 A/B/两仓/空范围）', async () => {
  const recordedSqls = []
  const snapshot = []
  function assertCheckSnapshot() {
    assert.deepEqual(snapshot.splice(0), [
      'acquire', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
      'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY', 'list', 'count', 'commit', 'release',
    ])
    assert.equal(recordedSqls.length, 2)
    const [list, count] = recordedSqls
    assert.equal(list.sql.split(' WHERE ')[1].split(' ORDER BY ')[0], count.sql.split(' WHERE ')[1])
    assert.deepEqual([...list.params].slice(0, -2), [...count.params])
  }
  const fakePool = {
    async getConnection() {
      snapshot.push('acquire')
      return {
        async query(sql, params) {
          if (!sql.startsWith('SELECT')) {
            snapshot.push(sql)
            return [[]]
          }
          snapshot.push(sql.includes('COUNT(*) AS total') ? 'count' : 'list')
          return fakePool.query(sql, params)
        },
        async commit() { snapshot.push('commit') },
        async rollback() { snapshot.push('rollback') },
        release() { snapshot.push('release') },
      }
    },
    async query(sql, params = []) {
      recordedSqls.push({ sql, params })
      if (sql.includes('COUNT(*) AS total')) return [[{ total: 0 }]]
      return [[]]
    },
  }
  const load = loader(new Map([[require.resolve('../backend/src/config/db'), { pool: fakePool }]]))
  const scSvc = load(require.resolve('../backend/src/modules/stockcheck/stockcheck.service'))
  const wtQuery = load(require.resolve('../backend/src/modules/warehouse-tasks/warehouse-tasks.query'))

  // 用户有 [1, 2]，指定查仓 1 → 只查 [1]
  recordedSqls.length = 0
  await scSvc.findAll({ warehouseId: 1, scopeWarehouseIds: [1, 2] })
  assertCheckSnapshot()
  assert.ok(recordedSqls[0].sql.includes('warehouse_id IN (?)'))
  assert.deepEqual([...recordedSqls[0].params.find(p => p && typeof p.length === 'number' && typeof p !== 'string')], [1])

  // 用户有 [1, 2]，指定查无权仓 3 → 交集空 1=0
  recordedSqls.length = 0
  await scSvc.findAll({ warehouseId: 3, scopeWarehouseIds: [1, 2] })
  assertCheckSnapshot()
  assert.ok(recordedSqls[0].sql.includes('1=0'))

  // 用户有 [1, 2]，不指定 warehouseId → 保留 [1, 2]
  recordedSqls.length = 0
  await scSvc.findAll({ scopeWarehouseIds: [1, 2] })
  assertCheckSnapshot()
  assert.deepEqual([...recordedSqls[0].params.find(p => p && typeof p.length === 'number' && typeof p !== 'string')], [1, 2])

  recordedSqls.length = 0
  await scSvc.findAll({ warehouseId: 1, scopeWarehouseIds: [] })
  assertCheckSnapshot()
  assert.ok(recordedSqls[0].sql.includes('1=0'))

  // 任务统计同样覆盖：指定仓 1、越权仓 3、空范围 []、两仓无筛选
  recordedSqls.length = 0
  await wtQuery.getTaskStats([1, 2], 1)
  assert.deepEqual([...recordedSqls[0].params[0]], [1])

  recordedSqls.length = 0
  await wtQuery.getTaskStats([1, 2], 3)
  assert.ok(recordedSqls[0].sql.includes('1=0'))

  recordedSqls.length = 0
  await wtQuery.getTaskStats([], 1)
  assert.ok(recordedSqls[0].sql.includes('1=0'))

  recordedSqls.length = 0
  await wtQuery.getTaskStats([1, 2], null)
  assert.deepEqual([...recordedSqls[0].params[0]], [1, 2])
})

// ─── F14(backend): assistant.routes 注册 POST /sessions/:id/turns ────────────
test('F14(backend): assistant.routes.js 已注册等效授权的 JSON 续聊路由 POST /sessions/:id/turns', () => {
  const router = require('../backend/src/modules/assistant/assistant.routes')
  const postPaths = router.stack
    .filter(layer => layer.route && layer.route.methods.post)
    .map(layer => layer.route.path)
  assert.ok(postPaths.includes('/sessions/:id/turns'), `缺少 JSON 续聊路由，当前 POST 路由: ${postPaths.join(', ')}`)
  assert.ok(postPaths.includes('/sessions/:id/turns/stream'))
  const turnLayer = router.stack.find(layer => layer.route?.path === '/sessions/:id/turns' && layer.route.methods.post)
  assert.ok(turnLayer.route.stack.length >= 2, 'POST /sessions/:id/turns 必须挂权限校验与控制器')
})

// ─── F16: 软删会话多批清理（201 条提案无孤儿，且保护待核提案）──────────────────
test('F16: cleanupStaleDeletedAiSessions 对 201 条提案多批删空后才删父会话，并保护待核提案', async () => {
  const { cleanupStaleDeletedAiSessions } = require('../backend/src/scheduler')

  // 构造模拟库：会话 S1 有 201 条可清理提案；会话 S2 有 200 条可清理 + 1 条 result_unknown；会话 S3 有 1 条旧版误记 RECEIPT_NOT_FOUND
  const sessions = new Map([
    ['S1', { id: 'S1', deleted_at: '2026-01-01' }],
    ['S2', { id: 'S2', deleted_at: '2026-01-01' }],
    ['S3', { id: 'S3', deleted_at: '2026-01-01' }],
  ])
  const messages = []
  const proposals = []
  for (let i = 1; i <= 201; i++) proposals.push({ id: `s1-${i}`, session_id: 'S1', status: 'succeeded', error_json: null })
  for (let i = 1; i <= 200; i++) proposals.push({ id: `s2-${i}`, session_id: 'S2', status: 'rejected', error_json: null })
  proposals.push({ id: 's2-pending', session_id: 'S2', status: 'result_unknown', error_json: null })
  proposals.push({ id: 's3-legacy', session_id: 'S3', status: 'failed', error_json: JSON.stringify({ code: 'RECEIPT_NOT_FOUND' }) })

  const isProtected = p => {
    if (['confirmed', 'executing', 'verifying', 'result_unknown'].includes(p.status)) return true
    if (p.status === 'failed' && p.error_json) {
      const err = JSON.parse(p.error_json)
      if (err.kind !== 'receipt_failure' && ['RECEIPT_NOT_FOUND', 'REQUEST_IN_PROGRESS', 'OPERATION_REQUEST_PENDING'].includes(err.code)) return true
    }
    return false
  }

  const fakePool = {
    async query(sql, params = []) {
      if (sql.includes('FROM ai_sessions s') && sql.includes('s.deleted_at IS NOT NULL')) {
        assert.ok(sql.includes('NOT EXISTS') && sql.includes('OR EXISTS'), 'R7: 清理扫描 SQL 必须跳过已无可删提案的受保护会话')
        const limit = params[1] || 50
        const eligible = [...sessions.values()].filter(s => {
          const sProps = proposals.filter(p => p.session_id === s.id)
          const hasProtected = sProps.some(isProtected)
          const hasCleanable = sProps.some(p => !isProtected(p))
          return !hasProtected || hasCleanable
        })
        return [eligible.slice(0, limit).map(s => ({ id: s.id }))]
      }
      if (sql.includes('SELECT COUNT(*) AS cnt FROM ai_action_proposals WHERE session_id = ? AND (')) {
        const sid = params[0]
        return [[{ cnt: proposals.filter(p => p.session_id === sid && isProtected(p)).length }]]
      }
      if (sql.includes('DELETE FROM ai_session_messages WHERE session_id = ?')) {
        return [{ affectedRows: 0 }]
      }
      if (sql.includes('SELECT COUNT(*) AS cnt FROM ai_session_messages')) {
        const sid = params[0]
        return [[{ cnt: messages.filter(m => m.session_id === sid).length }]]
      }
      if (sql.includes('DELETE FROM ai_action_proposals WHERE session_id = ? AND NOT')) {
        const [sid, limit] = params
        let removed = 0
        for (let i = proposals.length - 1; i >= 0 && removed < limit; i--) {
          if (proposals[i].session_id === sid && !isProtected(proposals[i])) {
            proposals.splice(i, 1)
            removed++
          }
        }
        return [{ affectedRows: removed }]
      }
      if (sql.includes('SELECT COUNT(*) AS cnt FROM ai_action_proposals WHERE session_id = ?')) {
        const sid = params[0]
        return [[{ cnt: proposals.filter(p => p.session_id === sid).length }]]
      }
      if (sql.includes('DELETE FROM ai_sessions')) {
        const sid = params[0]
        const hasChild = proposals.some(p => p.session_id === sid) || messages.some(m => m.session_id === sid)
        if (!hasChild && sessions.has(sid)) {
          sessions.delete(sid)
          return [{ affectedRows: 1 }]
        }
        return [{ affectedRows: 0 }]
      }
      throw new Error(`Unexpected SQL: ${sql}`)
    },
  }

  // 第 1 批：S1 删掉 200 条剩 1 条 → 绝不能删 S1；S2 删掉 200 条保留 1 条待核；S3 保留旧版待核
  const run1 = await cleanupStaleDeletedAiSessions(fakePool, { ttlDays: 30, proposalBatchSize: 200 })
  assert.equal(run1.deletedSessions, 0, 'S1 尚余 1 条提案时不得删除父会话')
  assert.ok(sessions.has('S1'))
  assert.equal(proposals.filter(p => p.session_id === 'S1').length, 1)
  assert.ok(sessions.has('S2'))
  assert.deepEqual(proposals.filter(p => p.session_id === 'S2').map(p => p.id), ['s2-pending'])
  assert.ok(sessions.has('S3'))
  assert.deepEqual(proposals.filter(p => p.session_id === 'S3').map(p => p.id), ['s3-legacy'])

  // 第 2 批：S1 删掉最后 1 条后才删除父会话 S1（零孤儿）；S2 与 S3 依然受保护
  const run2 = await cleanupStaleDeletedAiSessions(fakePool, { ttlDays: 30, proposalBatchSize: 200 })
  assert.equal(run2.deletedSessions, 1)
  assert.ok(!sessions.has('S1'))
  assert.equal(proposals.filter(p => p.session_id === 'S1').length, 0)
  assert.ok(sessions.has('S2'))
  assert.ok(sessions.has('S3'))
})

// ─── R5(Backend): loadSaleSourceOrderByNo 回传每行发货仓 warehouseId / warehouseName ─
test('R5(Backend): 普通销售单退货来源查询回传明细行级 warehouseId 与 warehouseName', async () => {
  const returnsSaleSvc = loadModuleInVm('backend/src/modules/returns/returns-sale.service.js', {
    '../../config/db': {
      pool: {
        async getConnection() {
          return { query: this.query, commit: async () => {}, rollback: async () => {}, release() {} }
        },
        async query(sql) {
          if (sql.includes('FROM sale_orders WHERE order_no=?')) {
            return [[{
              id: 77,
              order_no: 'SO-R5-77',
              customer_id: 9,
              customer_name: '客户R5',
              warehouse_id: 1,
              warehouse_name: '华东主仓',
              commercial_model: null,
              cash_policy: null,
            }]]
          }
          if (sql.includes('FROM sale_order_items soi')) {
            assert.ok(sql.includes('LEFT JOIN inventory_warehouses w'), '应回退关联 inventory_warehouses 获取真实仓名')
            return [[
              {
                id: 701, product_id: 12, product_code: 'P12', product_name: '同款商品', unit: '个',
                quantity: 5, shipped_qty: 5, returned_qty: 0, unit_price: 20, amount: 100,
                allow_decimal_qty: 0, warehouse_id: 1, warehouse_name: '华东主仓',
                resolved_warehouse_id: 1, resolved_warehouse_name: '华东主仓',
              },
              {
                id: 702, product_id: 12, product_code: 'P12', product_name: '同款商品', unit: '个',
                quantity: 3, shipped_qty: 3, returned_qty: 0, unit_price: 20, amount: 60,
                allow_decimal_qty: 0, warehouse_id: 2, warehouse_name: null,
                resolved_warehouse_id: 2, resolved_warehouse_name: '华南分仓',
              },
            ]]
          }
          return [[]]
        },
      },
    },
    '../sale/sale.ordinary-return-money': { CASH_POLICY: 'cash-cents-v1', sourceMetadata: async () => ({}) },
  })

  const src = await returnsSaleSvc.loadSaleSourceOrderByNo('SO-R5-77', [1, 2])
  const candidateWh = new Map((src.candidateWarehouses || []).map(w => [Number(w.warehouseId), w.warehouseName]))
  assert.equal(src.items.length, 2)
  assert.equal(src.items[0].warehouseId, 1)
  assert.equal(Object.hasOwn(src.items[0], 'warehouseName'), false)
  assert.equal(candidateWh.get(1), '华东主仓')
  assert.equal(src.items[1].warehouseId, 2)
  assert.equal(Object.hasOwn(src.items[1], 'warehouseName'), false)
  assert.equal(candidateWh.get(2), '华南分仓')
})

// ─── R7(SQL): proposal-status-sql.js 使用 COALESCE 消除 NULL 三值逻辑 ─────────
test('R7(SQL): proposal-status-sql 独立零库加载且对 $.code 与 $.kind 均使用 COALESCE 避免 NULL 阻断清理', () => {
  const sqlMod = require('../backend/src/modules/assistant/proposal-status-sql')
  for (const fragment of [sqlMod.LEGACY_OR_RESULT_UNKNOWN_SQL, sqlMod.UNALIASED_LEGACY_OR_RESULT_UNKNOWN_SQL, sqlMod.PROTECTED_PROPOSAL_SQL, sqlMod.ALIASED_PROTECTED_PROPOSAL_SQL]) {
    assert.ok(fragment.includes("COALESCE(JSON_UNQUOTE(JSON_EXTRACT("), `SQL 缺少 COALESCE 包裹 JSON_EXTRACT: ${fragment}`)
    assert.ok(!/AND\s+JSON_UNQUOTE\(/.test(fragment), `不允许裸 JSON_UNQUOTE 参与 IN 判定: ${fragment}`)
  }
})
