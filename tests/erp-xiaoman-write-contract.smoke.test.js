'use strict'

// Runs only with the existing owned go-live runner. The browser-client request
// builders are covered by the Vitest HTTP contract, while this test uses the
// production Express app, Xiaoman transport and MySQL writes and readback.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { makeGoLiveRuntimeFixture, must } = require('./helpers/goLiveRuntimeFixture')
const { SALE_STATUS } = require('../backend/src/constants/saleOrderStatus')

const ctx = makeGoLiveRuntimeFixture({ assistant: true })
before(async () => { await ctx.setup() })
after(async () => { await ctx.close() })

test('销售草稿、收款登记、核销同一请求键重放返回原结果，数据库各只写一次', async () => {
  const { FlowClient } = await import('../agent/src/flow.js')
  const { getTool } = await import('../agent/src/tools.js')
  const origin = `http://127.0.0.1:${ctx.server.address().port}`
  const client = new FlowClient(origin, ctx.users.creator.token, { clientId: ctx.clientId })
  const saleTool = getTool('sale.create_draft')
  const paymentTool = getTool('payments.receipt_suggest')

  const product = await ctx.product()
  const saleBody = ctx.saleBody(product, 2, { remark: `API契约-${ctx.mark}` })
  const saleKey = randomUUID()
  const saleResponse = await ctx.post('/sale', saleBody, { key: saleKey })
  assert.equal(saleResponse.status, 201)
  const sale = must(saleResponse)
  ctx.remember('sales', sale.id)
  assert.ok(typeof sale.orderNo === 'string' && sale.orderNo.length > 0)
  const saleRetry = await saleTool.run(client, { payload: saleBody, requestKey: saleKey })
  assert.deepEqual(saleRetry.created, sale)
  assert.equal(saleRetry.verificationError, null)
  assert.equal(saleRetry.verified.id, sale.id)
  assert.equal(saleRetry.verified.status, SALE_STATUS.DRAFT)
  assert.equal((await client.requestStatus(saleKey, 'sale.create')).resourceId, sale.id)
  const sales = await ctx.rows('SELECT id,order_no FROM sale_orders WHERE customer_id=? AND remark=?', [ctx.customer.id, saleBody.remark])
  assert.deepEqual(sales.map(row => [Number(row.id), row.order_no]), [[sale.id, sale.orderNo]])

  // Seed the existing overdue balance for the finance contract. Its order
  // identity must resolve to the same synthetic customer as the receipt.
  const orderNo = sale.orderNo
  const [seeded] = await ctx.pool.query(
    `INSERT INTO payment_records (type, order_id, order_no, party_name, total_amount, balance, status, settlement_type)
     VALUES (2, ?, ?, ?, 40, 40, 1, 1)`,
    [sale.id, orderNo, ctx.customer.name],
  )
  const recordId = Number(seeded.insertId)
  const receiptBody = { type: 2, partyId: ctx.customer.id, partyName: ctx.customer.name, amount: 25.5, accountId: ctx.income.id, paymentDate: ctx.today }
  const receiptKey = randomUUID()
  const { created } = await paymentTool.run(client, { payload: receiptBody, requestKey: receiptKey })
  assert.equal(created.amount, 25.5)
  assert.equal(created.settledAmount, 0)
  assert.equal(created.balance, 25.5)
  assert.deepEqual(created.applied, [])
  assert.ok(typeof created.receiptNo === 'string' && created.receiptNo.length > 0)

  const settleKey = randomUUID(), allocations = [{ recordId, amount: 12.25 }]
  const settledResponse = await ctx.post(`/payments/receipts/${created.id}/settle`, { allocations }, { key: settleKey })
  assert.equal(settledResponse.status, 200)
  const settled = must(settledResponse)
  assert.deepEqual(settled, {
    id: created.id, receiptNo: created.receiptNo, settledAmount: 12.25, balance: 13.25,
    applied: [{ recordId, orderNo, amount: 12.25, settled: false }],
  })
  const settleReplay = await paymentTool.settle(client, { receiptId: created.id, allocations, requestKey: settleKey })
  assert.deepEqual(settleReplay.result, settled)
  const receiptReplay = await ctx.post('/payments/receipts', { ...receiptBody, allocations: [] }, { key: receiptKey })
  assert.equal(receiptReplay.status, 201)
  assert.deepEqual(must(receiptReplay), created, '登记重试回的是登记时原回执，详情反映后续核销')

  const receiptReply = await client.requestStatus(receiptKey, 'payment.receipt.create')
  const settleReply = await client.requestStatus(settleKey, `payment.receipt.settle.${created.id}`)
  for (const [reply, expected] of [[receiptReply, created], [settleReply, settled]]) {
    assert.equal(reply.resourceId, created.id)
    assert.equal(reply.resourceType, 'payment_receipt')
    assert.deepEqual(reply.data, expected)
  }
  const detail = await paymentTool.detail(client, { receiptId: created.id })
  assert.equal(detail.settledAmount, 12.25)
  assert.equal(detail.balance, 13.25)
  assert.equal(detail.settlements.length, 1)
  assert.equal(detail.settlements[0].recordId, recordId)
  assert.equal(detail.settlements[0].orderPaid, 12.25)
  assert.equal(detail.settlements[0].orderBalance, 27.75)
  const receipts = await ctx.rows('SELECT id FROM payment_receipts WHERE account_id=? AND party_id=?', [ctx.income.id, ctx.customer.id])
  assert.deepEqual(receipts.map(row => Number(row.id)), [created.id])
  const cash = await ctx.rows('SELECT biz_id,amount FROM finance_account_transactions WHERE biz_type=1 AND account_id=?', [ctx.income.id])
  assert.deepEqual(cash.map(row => [Number(row.biz_id), Number(row.amount)]), [[created.id, 25.5]])
})

test('小满 04、13 已确认未到货仓可见，禁止越仓，对照角色预览与实际动作', async () => {
  const { FlowClient } = await import('../agent/src/flow.js')
  const client = new FlowClient('http://127.0.0.1:' + ctx.server.address().port, ctx.users.creator.token, { clientId: ctx.clientId })
  const product = await ctx.product()
  const body = { supplierId: ctx.supplier.id, supplierName: ctx.supplier.name,
    warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name,
    items: [{ productId: product.id, productCode: product.code, productName: product.name, unit: product.unit, quantity: 12, unitPrice: 10 }] }
  const po = await ctx.ok('POST', '/purchase', body)
  ctx.remember('purchases', po.id)
  const before = await client.stockFacts(product.id)
  assert.equal(before.expectedQty, 0)
  await ctx.ok('POST', '/purchase/' + po.id + '/confirm', {})
  const snapshot = await client.stockFacts(product.id)
  assert.equal(snapshot.allowDecimalQty, true)
  assert.deepEqual(snapshot.warehouseIds, [ctx.warehouse.id])
  assert.deepEqual([snapshot.onHand,snapshot.available,snapshot.expectedQty,snapshot.atp], [0,0,12,12])
  assert.equal((await ctx.request('GET', '/assistant/stock-facts?productId=' + product.id + '&warehouseId=' + ctx.otherWarehouse.id)).status, 403)
  assert.equal((await ctx.request('GET', '/assistant/stock-facts?productId=' + product.id, undefined, { user: 'denied' })).status, 403)
  const permissions = (await ctx.rows('SELECT permission FROM sys_role_permissions WHERE role_id=?', [ctx.users.creator.roleId])).map(r => r.permission)
  const preview = await ctx.ok('POST','/roles/assistant-preview',{ permissions, isSuper: false })
  const actual = await client.get('/api/assistant/capabilities')
  assert.deepEqual(preview, actual)
  const off = await ctx.ok('POST','/roles/assistant-preview',{ permissions: ['inventory.view'], isSuper:false })
  assert.equal(off.allowedCount, 0)
  assert.equal(off.purchasePrice, false)
})

test('小满统一调度在真实会话库回放已核实依据，生成期间收回合成账号权限会阻止交付和历史重放', async () => {
  const { createAssistantService } = require('../backend/src/modules/assistant/assistant.service')
  const { authMiddleware } = require('../backend/src/middleware/auth')
  const { loadRolePermissions } = require('../backend/src/middleware/loadRolePermissions')
  const module = await import('../agent/src/runtime.js')
  const creator = ctx.users.creator
  const product = await ctx.product()
  const frames = []
  let revoke = false
  let removed = false
  const service = createAssistantService({ loadRuntime: async () => ({
    ...module, createAgentRuntime: opts => module.createAgentRuntime({
      ...opts, fastLlmCall: async () => null, llmCall: async ({ messages, onTextDelta }) => {
        if (messages.at(-1).role === 'user') return { toolCalls: [{
          id: randomUUID(), type: 'function',
          function: { name:'inventory__inspect', arguments: JSON.stringify({ action:'product_stock', productId: product.id }) },
        }] }
        const data = JSON.parse(messages.at(-1).content)
        assert.equal(data.ok, true)
        assert.equal(data.data.onHand, 0)
        if (revoke) {
          const [result] = await ctx.pool.query('DELETE FROM sys_role_permissions WHERE role_id = ? AND permission = ?', [creator.roleId, 'inventory.view'])
          removed = result.affectedRows === 1
          assert.equal(removed, true)
        }
        const content = '实存 0。'
        onTextDelta(content)
        return { content }
      },
    }),
  }) })
  const send = async (pathname, method = 'POST') => {
    const req = { method, path:'/api/assistant' + pathname, headers: { authorization: 'Bearer ' + creator.token, 'x-client-id':ctx.clientId },
      socket: { localPort: ctx.server.address().port }, body: { message:'核对库存' } }
    const res = { json: body => body }
    for (const middleware of [authMiddleware, loadRolePermissions]) {
      await new Promise((resolve,reject) => middleware(req, res, err => err ? reject(err) : resolve()))
    }
    return service.dispatch(req, { method, pathname, emit: name => frames.push(name) })
  }
  const result = await send('/chat')
  const route = '/sessions/' + result.session.id
  assert.equal(result.message.content,'实存 0。')
  assert.equal(result.message.metadata.taskState.items[0].status,'checked')
  assert.equal((await send(route, 'GET')).messages.at(-1).metadata.taskState.items[0].role,'inventory')
  try {
    frames.length = 0
    revoke = true
    await assert.rejects(send('/chat'), { code:'PERMISSION_DENIED' })
    assert.ok(removed)
    assert.ok(!frames.some(name => ['text_delta','ui_block','tool_result','done'].includes(name)))
    const history = await send(route, 'GET')
    assert.ok(!history.messages.at(-1).metadata?.taskState)
    assert.ok(!JSON.stringify(history.messages).includes('实存 0。'))
  } finally {
    if (removed) await ctx.pool.query('INSERT INTO sys_role_permissions(role_id,permission) VALUES (?,?)', [creator.roleId,'inventory.view'])
  }
})

test('小满经验分层经真实权限与 MySQL 验证，个人反馈不会自动进入公司经验，未授权的采纳被拒绝', async () => {
  const query = '/assistant/context?q=' + encodeURIComponent('合成往来对账')
  const feedback = await ctx.ok('POST','/assistant/feedback',{
    rating:'down', issueType:'wrong_rule', userQuery:'合成往来对账',
    correctionNote:'合成往来对账时先按单位列出明细', createPersonalRule:true,
  })
  assert.ok(feedback.personalRuleId)
  const result = await ctx.ok('GET',query)
  assert.equal(result.experienceGroups.company.length,0)
  assert.deepEqual(result.experienceGroups.personal,['合成往来对账时先按单位列出明细'])
  assert.equal((await ctx.request('POST','/assistant/feedback/' + feedback.id + '/review',{
    action:'adopt_global', lessonContent:'合成往来对账核对方向',
  }, {user:'denied'})).status,403)
  assert.equal((await ctx.one("SELECT COUNT(*) AS num FROM ai_experience_rules WHERE source_feedback_id=? AND scope='global'",[feedback.id])).num,0)
  assert.equal((await ctx.request('GET',query,undefined,{user:'denied'})).status,403)
  await ctx.ok('PATCH','/assistant/experiences/' + feedback.personalRuleId + '/status',{status:'disabled'})
  assert.equal((await ctx.ok('GET',query)).experienceGroups.personal.length,0)
})
