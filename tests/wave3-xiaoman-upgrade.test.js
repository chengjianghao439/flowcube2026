'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')

test('小满 2.0 工具注册表严格按当前账号 RBAC 过滤常驻与按需工具', async () => {
  const { registry } = await import(pathToFileURL(path.join(root, 'agent/src/tools.js')).href)
  const superCore = registry.getActiveToolSpecs({ isSuper: true, roleId: 1, permissions: [] }, []).names
  for (const name of ['erp.search', 'inventory.inspect', 'orders.query', 'warehouse.ops_query', 'finance.query', 'analytics.query', 'approvals.query']) {
    assert.ok(superCore.includes(name), `超管常驻工具应包含 ${name}`)
  }

  const limitedCore = registry.getActiveToolSpecs({ isSuper: false, roleId: 2, permissions: ['sale.order.view'] }, []).names
  assert.equal(limitedCore.includes('approvals.query'), false)
  assert.equal(limitedCore.includes('inventory.inspect'), false)
  assert.equal(limitedCore.includes('knowledge.search'), false)

  const limitedWrite = registry.discover({ isSuper: false, roleId: 2, permissions: ['sale.order.create'] }, { domain: 'sale' }).map(t => t.name)
  assert.ok(limitedWrite.includes('sale.create_draft'))
  assert.equal(limitedWrite.includes('sale.reserve'), false)
})

test('小满 2.0 统一 Agent Loop 同一轮多个只读工具并行执行', async () => {
  const { createAgentRuntime } = await import(pathToFileURL(path.join(root, 'agent/src/runtime.js')).href)
  const { createMemorySessionStore } = await import(pathToFileURL(path.join(root, 'agent/src/store.js')).href)
  let inFlight = 0
  let maxInFlight = 0
  let step = 0

  const client = {
    async get(url) {
      if (url.startsWith('/api/assistant/context')) return { memoryItems: [], experienceItems: [] }
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise(resolve => setTimeout(resolve, 15))
      inFlight -= 1
      if (url.startsWith('/api/logistics/')) return { list: [{ id: 1, trackingNo: 'SF123456' }] }
      if (url.startsWith('/api/transfer/')) return { list: [{ id: 2, orderNo: 'TR2026001' }] }
      return { list: [] }
    },
  }

  const runtime = createAgentRuntime({
    store: createMemorySessionStore(),
    llmCall: async () => {
      step += 1
      if (step === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', function: { name: 'warehouse__ops_query', arguments: '{"action":"logistics","keyword":"SF"}' } },
            { id: 'c2', function: { name: 'orders__query', arguments: '{"domain":"transfer","keyword":"TR"}' } },
          ],
        }
      }
      return { content: '已核对：物流单 SF123456、调拨单 TR2026001。', toolCalls: [] }
    },
    fastLlmCall: async () => ({ content: '物流与调拨核查' }),
  })

  const out = await runtime.dispatch({
    method: 'POST',
    pathname: '/chat',
    body: { message: '查一下物流和调拨单' },
    actor: { id: 1, username: 'admin', realName: '管理员', isSuper: true, roleId: 1, permissions: [], warehouseIds: null },
    client,
  })
  assert.equal(maxInFlight, 2, `同轮两个工具应并行执行，实际并发 ${maxInFlight}`)
  assert.equal(out.traces.length, 2)
  assert.match(out.message.content, /SF123456/)
})
