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

// 只放行一条连接，走真实的任务查询、结果格式化和获取超时逻辑。
function singleConnectionClaim(fault) {
  const { boundPoolAcquisition } = require('../backend/src/utils/boundedPool')
  const events = []
  const rows = [42, 43].map(id => ({ id, copies: 1, content: '^XA^XZ', content_bytes: 6, status: 0 }))
  let held = false
  let waiting
  const conn = {
    async beginTransaction() { events.push('begin') },
    async commit() { events.push('commit') },
    async rollback() { events.push('rollback') },
    release() {
      held = false
      if (waiting) { const resume = waiting; waiting = null; resume(conn) }
    },
    async query(sql, params) {
      if (sql.includes('SELECT client_id FROM print_clients')) return [[{ client_id: 'pc-1' }]]
      if (sql.includes('UPDATE print_clients')) return [{ affectedRows: 1 }]
      if (sql.includes('SELECT j.id') && !sql.includes('j.ack_token')) return [rows]
      if (sql.includes('UPDATE print_jobs')) {
        const row = rows.find(r => r.id === params[5])
        Object.assign(row, { status: params[0], ack_token: params[1] })
        return [{ affectedRows: 1 }]
      }
      if (sql.includes('SELECT j.*')) {
        events.push('read')
        if (fault === 'read') throw Error('content unavailable')
        if (fault === 'missing') return [rows.slice(0, 1)]
        if (fault === 'duplicate') return [[rows[0], rows[0]]]
        if (fault === 'token') return [[rows[0], { ...rows[1], ack_token: 'changed' }]]
        if (fault === 'state') return [[rows[0], { ...rows[1], status: 3 }]]
        return [rows]
      }
      assert.match(sql, /package_label_invalidated_at IS NULL/)
      assert.match(sql, /status\s*=\s*\?/)
      assert.match(sql, /claimed_client_id\s*=\s*\?/)
      assert.match(sql, /claimed_credential_hash\s*=\s*\?/)
      assert.match(sql, /pc.revoked_at IS NULL/)
      assert.equal(params[0], 1)
      assert.deepEqual(Array.from(params[2]), [42, 43])
      assert.match(sql, /expires_at > NOW\(\)/)
      events.push('verify')
      if (fault === 'verify') throw Error('verification unavailable')
      if (fault === 'revoked') return [rows.slice(1)]
      if (fault === 'reclaimed') return [[{ ...rows[0], ack_token: 'new-claim' }, rows[1]]]
      return [rows]
    },
  }
  const pool = boundPoolAcquisition({
    async getConnection() {
      if (held) return new Promise(resolve => { waiting = resolve })
      held = true
      return conn
    },
  }, { timeoutMs: 25, warnCooldownMs: Infinity })
  const deps = {
    '../../config/db': { pool },
    '../../utils/warehouseScope': { scopeFilter: () => ({ sql: '', params: [] }) },
    '../../engine/containerEngine': { CONTAINER_STATUS: { VOID: 3 } }, '../../engine/inventoryEngine': {},
    '../../utils/runtimeLifecycle': {}, '../../utils/runtimeStats': {}, '../../utils/tx': {},
    '../../utils/inboundThresholds': {}, '../../utils/pagination': {}, '../../utils/logger': {},
    '../printers/print-client-auth': { requireClientIdentity: x => x },
  }
  for (const name of ['status', 'helpers', 'query', 'dispatch']) {
    deps['./print-jobs.' + name] = loadCommonJs('backend/src/modules/print-jobs/print-jobs.' + name + '.js', deps)
  }
  const claim = () => deps['./print-jobs.dispatch'].claimClientJobs({ identity: { clientId: 'pc-1', credentialHash: 'a'.repeat(64) } })
  return { claim, events, rows, held: () => held }
}

test('打印领取只用原连接准备任务并在提交后复核，作废或换令牌的单项不再下发', async () => {
  for (const fault of [null, 'revoked', 'reclaimed']) {
    const fixture = singleConnectionClaim(fault)
    const jobs = await fixture.claim()
    assert.deepEqual(Array.from(jobs, j => j.id), fault ? [43] : [42, 43])
    for (const job of jobs) {
      assert.ok(job.ackToken)
      assert.equal(job.ackToken, fixture.rows.find(r => r.id === job.id).ack_token)
    }
    assert.deepEqual(fixture.events, ['begin', 'read', 'commit', 'verify'])
    assert.equal(fixture.held(), false)
  }
})

test('打印领取读取不完整时整批回滚，提交后复核异常不伪造回滚', async () => {
  for (const fault of ['read', 'missing', 'duplicate', 'token', 'state', 'verify']) {
    const fixture = singleConnectionClaim(fault)
    const error = { read: /content unavailable/, verify: /verification unavailable/ }[fault]
    await assert.rejects(fixture.claim(), error || { code: 'PRINT_JOB_STATE_CONFLICT' })
    assert.deepEqual(fixture.events, fault === 'verify' ? ['begin', 'read', 'commit', 'verify'] : ['begin', 'read', 'rollback'])
    assert.equal(fixture.held(), false)
  }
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

function orderPriceAlerts(orderType, unitPrice, { last = 10, average = 10, cost = 0, allowCostAlert = false } = {}) {
  const { evaluateOrderHabits } = require('../backend/src/modules/assistant/order-habit-rules')
  const { alerts } = evaluateOrderHabits({
    orderType,
    profile: {
      customer: { name: '合成客户' },
      supplier: { name: '合成供应商' },
      topProducts: [{ productId: 1, orderCount: 2, lastUnitPrice: last, avgUnitPrice: average }],
      notes: [{ id: 2, content: '满 90 元包邮', structuredValue: { minFreeShippingAmount: 90 } }],
    },
    items: [{ productId: 1, qty: 3, unitPrice, unit: '件' }],
    comparableById: new Map([[1, { unit: '件', orderCount: 2, lastUnitPrice: last, avgUnitPrice: average }]]),
    productsMeta: new Map([[1, { name: '合成商品', unit: '件', avgCost: cost }]]),
    allowCostAlert,
  })
  return Object.fromEntries(alerts.map(alert => [alert.code, alert]))
}

test('采购和销售巡检保留本次单价、历史价和均价精度，包邮金额仍按分', () => {
  for (const type of ['purchase', 'sale']) {
    const alerts = orderPriceAlerts(type, 20.8125)
    assert.match(alerts.PRICE_DEVIATION.detail, /本次录入 ¥20\.8125，/)
    assert.match(alerts.PRICE_DEVIATION.title, /108%/)
    assert.match(alerts.FREE_SHIPPING_GAP.title, /¥27\.56$/)
    assert.match(alerts.FREE_SHIPPING_GAP.detail, /¥62\.44。/)
    const prior = orderPriceAlerts(type, 0.0049, { last: 0.0179, average: 0.01234567 })
    assert.match(prior.PRICE_DEVIATION.detail, /¥0\.0179.*¥0\.01234567.*¥0\.0049，/)
    assert.equal(prior.ZERO_QTY_OR_PRICE, undefined)
  }
})

test('无上次单价时明确均价来源，维持历史偏差触发边界', () => {
  const alerts = orderPriceAlerts('purchase', 11.5, { last: null })
  assert.match(alerts.PRICE_DEVIATION.title, /15%/)
  assert.match(alerts.PRICE_DEVIATION.detail, /均价.*¥10\.00/)
  assert.doesNotMatch(alerts.PRICE_DEVIATION.detail, /上次采购价/)
  assert.equal(orderPriceAlerts('sale', 11.4999).PRICE_DEVIATION, undefined)
  assert.equal(orderPriceAlerts('sale', 10, { last: null, average: null }).PRICE_DEVIATION, undefined)
  assert.ok(orderPriceAlerts('sale', 0).ZERO_QTY_OR_PRICE)
})

test('成本提醒只对有权销售展示，万分之一的差价仍可辨认', () => {
  const options = { last: 20.81, average: 20.81, cost: 20.8126 }
  const denied = orderPriceAlerts('sale', 20.8125, options)
  assert.equal(denied.BELOW_COST, undefined)
  assert.doesNotMatch(JSON.stringify(denied), /20\.8126/)
  const allowed = { ...options, allowCostAlert: true }
  assert.equal(orderPriceAlerts('purchase', 20.8125, allowed).BELOW_COST, undefined)
  assert.match(orderPriceAlerts('sale', 20.8125, allowed).BELOW_COST.detail, /¥20\.8125.*¥20\.8126/)
})

test('loadPromptContextForActor 返回记忆与经验且小满 2.0 context.js 以不可信数据标签安全注入', async () => {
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

  const { buildSystemPrompt } = await import(pathToFileURL(path.join(root, 'agent/src/context.js')).href)
  const prompt = buildSystemPrompt({
    actor: { id: 7, username: 'u7', realName: '员工7', roleName: '销售', isSuper: true, warehouseIds: null },
    memoryItems: ctx.memoryItems,
    experienceItems: ctx.experienceItems,
  })
  assert.ok(prompt.includes('<untrusted_data source="user_memories">'))
  assert.ok(prompt.includes('默认总仓'))
})

test('巡检原价按十进制包含正负 15% 边界，未进位的原价不能先收至分', () => {
  for (const type of ['sale', 'purchase']) {
    const check = (base, current) => orderPriceAlerts(type, current, { last: base }).PRICE_DEVIATION
    assert.equal(check('1.23450000', 1.415), undefined)
    assert.match(check('1.23450000', 1.0482).title, /偏低 15%/)
    assert.match(check('0.00490000', 0.0088).detail, /0\.0049/)
    assert.match(check('1.00000000', 1.15).title, /偏高 15%/)
    assert.match(check('1.00000000', 0.85).title, /偏低 15%/)
    assert.equal(check(1, 1.14999999), undefined)
    assert.equal(check(1, 0.85000001), undefined)
  }
})

test('仅用可比普通成交，按基本单位合并数量并检查成本，缺依据不猜测', () => {
  const { evaluateOrderHabits } = require('../backend/src/modules/assistant/order-habit-rules')
  const box = { productId: 9, quantity: 1, unitPrice: 120, unit: '件', entryUnit: '箱', conversionRate: 12 }
  const each = { productId: 9, quantity: 12, unitPrice: 10, unit: '件' }
  const valid = { orderCount: 2, lastUnitPrice: '10.00000000', avgUnitPrice: 10, avgQtyPerOrder: 12, unit: '件' }
  const check = (items, reference = valid, allowCostAlert = true, orderType = 'sale') => {
    const { alerts } = evaluateOrderHabits({
      orderType, items, allowCostAlert,
      profile: { summary: { orderCount: 3 }, topProducts: [{ ...valid, productId: 9, lastUnitPrice: 99 }] },
      comparableById: new Map(reference ? [[9, reference]] : []),
      productsMeta: new Map([[9, { unit: '件', avgCost: '9.50000000', units: [
        { name: '件', rate: 1, base: true, active: true },
        { name: '箱', rate: 12, base: false, active: true },
      ] }]]),
    })
    return Object.fromEntries(alerts.map(a => [a.code, a]))
  }
  for (const kind of ['sale', 'purchase']) {
    assert.deepEqual(check([box], valid, true, kind), {})
    assert.match(check([box, box, each], valid, true, kind).QTY_DEVIATION.detail, /36件/)
    assert.match(check([{ ...box, unitPrice: 138 }], valid, true, kind).PRICE_DEVIATION.title, /偏高 15%/)
    assert.equal(check([{ ...box, unitPrice: 137.9999 }], valid, true, kind).PRICE_DEVIATION, undefined)
    assert.match(check([{ ...box, unitPrice: 102 }], valid, true, kind).PRICE_DEVIATION.title, /偏低 15%/)
  }
  assert.match(check([{ ...box, unitPrice: 113 }]).BELOW_COST.detail, /9\.41666667.*9\.50/)
  assert.equal(check([{ ...box, unitPrice: 114 }]).BELOW_COST, undefined)
  assert.equal(check([{ ...box, unitPrice: 113 }], valid, false).BELOW_COST, undefined)
  assert.equal(check([{ ...box, unitPrice: 113 }], valid, true, 'purchase').BELOW_COST, undefined)
  for (const item of [{ ...box, unit: '包' }, { ...box, conversionRate: 24 }, { ...box, entryUnit: '托' },
    { ...box, entryUnit: undefined, unit: undefined }, { ...box, entryUnit: ' 箱' }]) {
    assert.deepEqual(Object.keys(check([item])), ['UNIT_UNVERIFIED'])
  }
  assert.deepEqual(Object.keys(check([each], null)), ['NO_COMPARABLE_PRICE'])
  assert.deepEqual(Object.keys(check([{ ...box, kind: 'kit', unitPrice: 1 }])), ['KIT_PRICE_EXCLUDED'])
  assert.ok(check([{ ...each, unitPrice: 0 }]).ZERO_QTY_OR_PRICE)
})

test('桌面小满主动提醒保留风险但不报进价、采购均价和偏差百分比，销售历史成交价仍可核对', async () => {
  const profile = async () => ({ topProducts: [{ productId: 1, orderCount: 4 }], summary: { orderCount: 4 } })
  const { checkOrderAgainstHabits } = loadCommonJs('backend/src/modules/assistant/order-check.service.js', {
    '../../config/db': { pool: { query: async () => [[{ id: 1, name: '合成滑轨', unit: '件', avg_cost: 31.4276 }]] } },
    '../reports/reports.profile': { getSupplierProfile: profile, getCustomerProfile: profile },
    './order-check-history': { loadComparableHistory: async () => new Map([[1, {
      unit: '件', orderCount: 4, lastUnitPrice: 33.4521, avgUnitPrice: 32.4321,
    }]]) },
  })
  const check = async (orderType, actor = { isSuper: true }) => {
    const result = await checkOrderAgainstHabits({
      orderType, partyId: 9, warehouseId: 3, items: [{ productId: 1, qty: 2, unit: '件', unitPrice: 15 }],
    }, actor)
    return Object.fromEntries(result.alerts.map(a => [a.code, a]))
  }
  const sale = await check('sale')
  const purchase = await check('purchase')
  assert.match(sale.BELOW_COST.title, /参考成本/)
  assert.doesNotMatch(JSON.stringify(sale.BELOW_COST), /31\.4276/)
  assert.match(sale.PRICE_DEVIATION.detail, /33\.4521/)
  assert.match(purchase.PRICE_DEVIATION.title, /单价/)
  assert.doesNotMatch(JSON.stringify(purchase.PRICE_DEVIATION), /33\.4521|32\.4321|%/)
  const ordinary = await check('sale', { permissions: ['customer.view', 'sale.order.view'] })
  assert.equal(ordinary.BELOW_COST, undefined)
})

test('小满 02 共享提醒和旧纠错不向复盘人转述内部价格', async () => {
  const { checkOrderAgainstHabits } = loadCommonJs('backend/src/modules/assistant/order-check.service.js', {
    '../../config/db': { pool: {} },
    '../reports/reports.profile': { getCustomerProfile: async () => ({ notes: [{id:1,content:'进价是 31.4276 元，客户要求单独包装。'}] }) },
  })
  const data = await checkOrderAgainstHabits({orderType:'sale',partyId:7},{permissions:['sale.order.view','customer.view']})
  assert.doesNotMatch(JSON.stringify(data), /31\.4276/)
  assert.match(data.alerts[0].detail,/单独包装/)
  const mem = loadCommonJs('backend/src/modules/assistant/memory-feedback.service.js',{
    '../../config/db': {pool:{query:async()=>[[{id:1,user_id:18,user_query:'这款进价多少',assistant_reply_excerpt:'31.4276',correction_note:'进价31.4276元'}]]}},
  })
  assert.doesNotMatch(JSON.stringify(await mem.listFeedbackQueue()),/31\.4276/)
})

test('小满 03 月结候选以归属编号和方向隔离改名、重名与无归属旧账',async()=>{
  const {DatabaseSync}=require('node:sqlite')
  const db=new DatabaseSync(':memory:')
  try {
    db.exec("CREATE TABLE payment_records(id INT,type INT,party_name TEXT,party_id INT,order_id INT,settlement_type INT,status INT,balance INT,order_no TEXT,total_amount INT,paid_amount INT,due_date TEXT,created_at TEXT); CREATE TABLE reconciliation_statement_items(id INT,record_id INT); CREATE TABLE sale_orders(id INT,customer_id INT); CREATE TABLE purchase_orders(id INT,supplier_id INT); INSERT INTO sale_orders VALUES(1,7)")
    const monthly=require('../backend/src/constants/settlementType').SETTLEMENT_TYPE.MONTHLY
    for(const [id,name,owner,oid,side] of [[1,'旧名',null,1,2],[2,'新名',7,2,2],[3,'新名',8,3,2],[4,'新名',7,4,1],[5,'新名',null,5,2]]){
      db.prepare('INSERT INTO payment_records VALUES(?,?,?,?,?,?,1,10,?,10,0,null,?)').run(id,side,name,owner,oid,monthly,'合成'+id,'2026-09-01')
    }
    const svc=loadCommonJs('backend/src/modules/payments/reconciliation-statements.service.js',{'../../config/db':{pool:{query:async(sql,p)=>[db.prepare(sql).all(...p)]}}})
    for(const [type,ids] of [[2,[1,2]],[1,[4]]]){
      const list=await svc.listCandidates({type,partyId:7,partyName:'新名'})
      assert.deepEqual(Array.from(list,r=>r.id).sort(),ids)
    }
    await assert.rejects(svc.listCandidates({type:2,partyId:0,partyName:'新名'}))
  } finally { db.close() }
})

test('小满 12 个人习惯、本人纠错与审核后的公司经验分开召回，语序变化、重复、无权与过期项不能污染当前事实', async () => {
  const global = { scope:'global', status:'active', approved_by:9, owner_user_id:null, trigger_keywords:'往来对账', lesson_content:'对账先核实往来单位和收付方向' }
  const personal = { ...global, scope:'personal', approved_by:null, owner_user_id:7, lesson_content:'往来对账后把结果列成清单' }
  const examples = [
    { ...global, approved_by:null, lesson_content:'往来对账未审核规则' },
    { ...personal, owner_user_id:88, lesson_content:'往来对账其他员工' },
    { ...global, status:'disabled', lesson_content:'往来对账停用建议' },
    { ...global, lesson_content:'往来对账进价 31.4276 元' },
    { ...global, lesson_content:'往来对账当前余额为 712.93 元' },
    { ...global, deleted_at:new Date(), lesson_content:'往来对账删除经验' },
    { ...global, trigger_keywords:'往来往来 对账 对账', lesson_content:'对账先核实往来单位和收付方向。' },
    { ...global, lesson_content:'电话联络', trigger_keywords:'联系电话' },
    global, personal,
  ]
  const service = loadCommonJs('backend/src/modules/assistant/memory-feedback.service.js', {
    '../../config/db': { pool: { async query(sql, args) {
      assert.equal(args[0],7)
      if (sql.includes('FROM ai_user_memories')) return [[
        { category:'output_style',content:'短句',is_active:1 },
        { category:'default_warehouse',content:'不可见仓',structured_value_json:'{"warehouseId":3}',is_active:1 },
      ]]
      assert.match(sql,/approved_by/)
      return [examples.map((row,idx)=>({...row,id:idx+1}))]
    } } },
  })
  const ctx = await service.loadPromptContextForActor(7, [1], '这次对账，怎么确认往来单位的方向？')
  assert.deepEqual(Array.from(ctx.memoryItems),['[output_style] 短句'])
  assert.equal(ctx.experienceGroups.company.length,1)
  assert.equal(ctx.experienceGroups.personal.length,1)
  assert.equal(ctx.experienceItems.length,2)
  assert.doesNotMatch(JSON.stringify(ctx),/未审核|其他员工|停用|删除|712\.93|31\.4276|不可见仓|电话联络/)
  assert.equal((await service.loadPromptContextForActor(7,[1],'毫无关联')).experienceItems.length,0)
  const { buildSystemPrompt } = await import(pathToFileURL(path.join(root,'agent/src/context.js')).href)
  const prompt = buildSystemPrompt({ ...ctx, actor:{id:7,permissions:[],warehouseIds:[1]} })
  assert.match(prompt,/source="company_guidance"/)
  assert.match(prompt,/source="personal_lessons"/)
  assert.equal(prompt.match(/先核实往来单位/g)?.length,1)
  assert.ok(!prompt.includes('712.93'))
})

test('小满导出在文件生成后复核权限与版本，失败时不发送文件名或二进制', async () => {
  for (const format of ['xlsx', 'pdf']) {
    for (const changed of ['same', 'denied', 'revision', 'state', 'detail']) {
      const events = []
      const original = { taskId: 'demo', revision: 2, orderType: 'sale', state: 'pending_confirm', detail: 'initial' }
      const denied = Object.assign(new Error('权限已变化'), { status: 403 })
      const build = () => { events.push('built'); return Buffer.from('synthetic') }
      const { createAssistantController } = loadCommonJs('backend/src/modules/assistant/assistant.controller.js', {
        './assistant.service': {}, './draft-export': {
          buildDraftXlsxBuffer: build, buildDraftPdfBuffer: build, buildExportFilename: () => 'synthetic',
        },
      })
      const controller = createAssistantController({
        dispatch: async (_req, { method, pathname }) => {
          assert.equal(method, 'GET')
          assert.equal(pathname, '/proposals/demo/export-data')
          events.push('read')
          if (events.length === 1) return original
          if (changed === 'denied') throw denied
          return changed === 'same' ? { ...original } : { ...original, [changed]: 'changed' }
        },
      }, { loadTemplate: async () => ({}) })
      const res = { setHeader: () => events.push('header'), send: () => events.push('sent') }
      const error = await controller.exportProposalDraft({ query: { format }, params: { id: 'demo' } }, res, e => e)
      assert.deepEqual(events.slice(0, 3), ['read', 'built', 'read'])
      if (changed === 'same') assert.equal(events.at(-1), 'sent')
      else {
        assert.equal(events.length, 3)
        assert.equal(error.status ?? error.statusCode, changed === 'denied' ? 403 : 409)
      }
    }
  }
})

test('小满 12 个人纠错和公司规则独立取候选，大量新增单侧记录不能挤掉另一侧', async () => {
  const { DatabaseSync } = require('node:sqlite')
  for (const many of ['global','personal']) {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec('CREATE TABLE ai_experience_rules (id INTEGER PRIMARY KEY, scope TEXT, owner_user_id INTEGER, scenario_tag TEXT, trigger_keywords TEXT, lesson_content TEXT, status TEXT, approved_by INTEGER, deleted_at TEXT)')
      const insert = db.prepare("INSERT INTO ai_experience_rules (scope, owner_user_id, trigger_keywords, lesson_content, status, approved_by) VALUES (?,?,?,?, 'active',?)")
      const save = (scope, text) => insert.run(scope, scope === 'personal' ? 5 : null,'核对口径',text,scope === 'global' ? 6 : null)
      const other = many === 'personal' ? 'global' : 'personal'
      save(other, '核对口径时说明期间')
      for (let i = 0; i < 128; i++) save(many, '核对口径时逐条列出')
      const service = loadCommonJs('backend/src/modules/assistant/memory-feedback.service.js', {
        '../../config/db': { pool: { async query(sql, args) {
          if (sql.includes('FROM ai_user_memories')) return [[]]
          return [db.prepare(sql).all(...args)]
        } } },
      })
      const ctx = await service.loadPromptContextForActor(5, [1], '核对口径')
      assert.equal(ctx.experienceGroups.company.length, 1)
      assert.equal(ctx.experienceGroups.personal.length, 1)
      assert.equal(ctx.experienceItems.length, 2)
    } finally {
      db.close()
    }
  }
})

test('小满共享反馈按同一规则规范化上下文与明细，不把隐去的数字从结构字段或个人规则重新带出', async () => {
  const { sharedNote,sharedText } = require('../backend/src/modules/assistant/shared-text')
  for (const context of ['進 價','进\u200b价','ｐｕｒｃｈａｓｅ＿Ｐｒｉｃｅ','进**价']) {
    const note=sharedNote({ content:context+'参考 57.49 元，外箱防潮', structuredValue:{value:57.49} })
    assert.doesNotMatch(JSON.stringify(note),/57\.49/)
    assert.equal(note.structuredValue,null)
    assert.match(note.content,/外箱防潮/)
    assert.doesNotMatch(sharedText('57.49',context),/57\.49/)
    assert.equal(sharedText('',context),'')
  }
  const input=[]
  const mem=loadCommonJs('backend/src/modules/assistant/memory-feedback.service.js',{
    '../../config/db':{pool:{query:async (sql,params)=>{input.push(params);return [{insertId:7}]}}},
  })
  await mem.submitFeedback({id:7},{rating:'down',userQuery:'请核对進價 57.49 元',assistantReplyExcerpt:'57.49',createPersonalRule:true})
  assert.equal(input.length,1)
  assert.doesNotMatch(JSON.stringify(input),/57\.49/)
  assert.equal(sharedText('公开销售价 66.25 元'),'公开销售价 66.25 元')
})
