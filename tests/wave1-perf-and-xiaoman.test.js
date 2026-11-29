'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')

function loadCommonJs(relPath, overrides = {}) {
  const fullPath = path.join(root, relPath)
  const realRequire = createRequire(fullPath)
  const mod = { exports: {} }
  const code = fs.readFileSync(fullPath, 'utf8')
  const customRequire = (id) => (Object.prototype.hasOwnProperty.call(overrides, id) ? overrides[id] : realRequire(id))
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require: customRequire, __filename: fullPath, __dirname: path.dirname(fullPath), process, console, Date, Map, Set, Promise, setTimeout, clearTimeout, setInterval, clearInterval }, { filename: fullPath })
  return mod.exports
}

test('claimClientJobs 无待打任务时无锁快返 []，不开事务也不写 print_clients', async () => {
  let getConnectionCalls = 0
  const queries = []
  const dispatch = loadCommonJs('backend/src/modules/print-jobs/print-jobs.dispatch.js', {
    '../../config/db': {
      pool: {
        async query(sql) {
          queries.push(sql)
          if (sql.includes('FROM print_clients')) return [[{ client_id: 'pc-1' }]]
          if (sql.includes('FROM print_jobs')) return [[]]
          return [[]]
        },
        async getConnection() {
          getConnectionCalls += 1
          throw new Error('不应在无任务时申请事务连接')
        },
      },
    },
    '../../utils/runtimeLifecycle': { lifecycle: { startTask() {} } },
    '../../utils/warehouseScope': { scopeFilter: () => ({ sql: '', params: [] }) },
    '../printers/print-client-auth': { requireClientIdentity: ({ clientId, credential }) => ({ clientId, credentialHash: credential }) },
    '../../utils/logger': { info() {}, warn() {}, error() {} },
    './print-jobs.query': { listJobsByIds: async () => [], findById: async () => null },
    './print-jobs.status': { STATUS: { PENDING: 0, PRINTING: 1, DONE: 2, FAILED: 3 }, EXPIRE_MESSAGE: 'expired', CLIENT_OFFLINE_MESSAGE: 'offline', CONTAINER_VOID_MESSAGE: 'void', ttlMinutes: () => 30, clientOfflineReclaimSeconds: () => 180 },
  })

  const jobs = await dispatch.claimClientJobs({
    identity: { clientId: 'pc-1', credential: 'a'.repeat(64) },
  })
  assert.equal(jobs.length, 0)
  assert.equal(getConnectionCalls, 0)
  assert.equal(queries.some(sql => sql.includes('FOR UPDATE') || sql.includes('UPDATE print_clients')), false)
})

test('pdaSession.js 对同一设备 30s 内节流 last_seen_at 写入，首次写 2 次，二次跳过', async () => {
  const queries = []
  const { pdaSessionRequired } = loadCommonJs('backend/src/middleware/pdaSession.js', {
    '../config/db': {
      pool: {
        async query(sql) {
          queries.push(sql)
          if (sql.startsWith('UPDATE')) return [{ affectedRows: 1 }]
          return [[{
            session_id: 91, device_id: 92, user_id: 5, device_code: 'PDA-01',
            session_warehouse_id: 2, device_warehouse_id: 2, device_status: 'active',
            expires_at: new Date(Date.now() + 60_000), revoked_at: null,
          }]]
        },
      },
    },
    '../utils/logger': { info() {}, warn() {}, error() {} },
    '../modules/pda/pda.sessions.service': { hashToken: t => t, normalizeScopes: () => [] },
  })

  const middleware = pdaSessionRequired()
  const run = (req) => new Promise((resolve, reject) => middleware(req, {}, err => (err ? reject(err) : resolve())))
  await run({ headers: { 'x-pda-session': 'tok-1' }, user: { userId: 5 } })
  assert.equal(queries.filter(q => q.startsWith('UPDATE')).length, 2)

  await run({ headers: { 'x-pda-session': 'tok-1' }, user: { userId: 5 } })
  assert.equal(queries.filter(q => q.startsWith('UPDATE')).length, 2, '30s 内重复请求不应再次写 last_seen_at')
})

test('loadPromptContextForActor 返回 structuredMemories 且 loadActorHabits 能正确解析默认仓与简称', async () => {
  const memService = loadCommonJs('backend/src/modules/assistant/memory-feedback.service.js', {
    '../../config/db': {
      pool: {
        async query(sql) {
          if (sql.includes('FROM ai_user_memories')) {
            return [[
              {
                id: 1, memory_key: 'dw', category: 'default_warehouse', content: '默认总仓',
                structured_value_json: JSON.stringify({ warehouseId: 2, warehouseName: '总仓' }),
                source: 'manual', is_active: 1, created_at: new Date(), updated_at: new Date(),
              },
              {
                id: 2, memory_key: 'ca', category: 'customer_alias', content: '老张 = 张三贸易',
                structured_value_json: JSON.stringify({ alias: '老张', target: '张三贸易' }),
                source: 'manual', is_active: 1, created_at: new Date(), updated_at: new Date(),
              },
            ]]
          }
          if (sql.includes('FROM ai_experience_rules')) return [[]]
          return [[]]
        },
      },
    },
  })

  const ctx = await memService.loadPromptContextForActor(7, null, '')
  assert.equal(typeof ctx.memoryItems[0], 'string')
  assert.equal(Array.isArray(ctx.structuredMemories), true)
  assert.equal(ctx.structuredMemories.length, 2)

  const { loadActorHabits } = await import(pathToFileURL(path.join(root, 'agent/src/habits-apply.js')).href)
  const habits = await loadActorHabits(
    { baseUrl: 'http://127.0.0.1:3000', async get() { return ctx } },
    { id: 7, isSuper: true, warehouseIds: null, permissions: ['assistant.use'] },
  )
  assert.deepEqual(habits.defaultWarehouse, { warehouseId: 2, warehouseName: '总仓' })
  assert.equal(habits.customerAliases.get('老张'), '张三贸易')
})
