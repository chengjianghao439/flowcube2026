'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')

test('authorizedPlannerTools 暴露已有的 7 个 L1 工具及新增物流/调拨/盘点工具并严格按权限过滤', async () => {
  const { authorizedPlannerTools } = await import(pathToFileURL(path.join(root, 'agent/src/planner.js')).href)
  const superTools = authorizedPlannerTools({ isSuper: true, roleId: 1, permissions: [] }).names
  for (const name of [
    'approvals.pending', 'tasks.progress', 'print.diagnose',
    'operations.sale_handoff', 'operations.returns', 'operations.receipt_status',
    'inventory.containers', 'logistics.track', 'transfer.list', 'stockcheck.list',
  ]) {
    assert.ok(superTools.includes(name), `超管规划器应包含 ${name}`)
  }

  const limitedTools = authorizedPlannerTools({ isSuper: false, roleId: 2, permissions: ['logistics.view'] }).names
  assert.ok(limitedTools.includes('logistics.track'))
  assert.equal(limitedTools.includes('transfer.list'), false)
  assert.equal(limitedTools.includes('stockcheck.list'), false)
  assert.equal(limitedTools.includes('approvals.pending'), false)
})

test('runAgentPlanner 同一轮多个 toolCalls 并行执行且结果顺序保持一致', async () => {
  const { runAgentPlanner } = await import(pathToFileURL(path.join(root, 'agent/src/planner.js')).href)
  let inFlight = 0
  let maxInFlight = 0
  let step = 0
  const client = {
    async get(url) {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise(resolve => setTimeout(resolve, 15))
      inFlight -= 1
      if (url.startsWith('/api/logistics/')) return { list: [{ id: 1, trackingNo: 'SF123456' }] }
      if (url.startsWith('/api/transfer/')) return { list: [{ id: 2, orderNo: 'TR2026001' }] }
      return { list: [] }
    },
  }
  const out = await runAgentPlanner({
    client,
    actor: { isSuper: true, roleId: 1, permissions: [] },
    text: '查一下物流和调拨单',
    modelCall: async () => {
      step += 1
      if (step === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', function: { name: 'logistics__track', arguments: '{"keyword":"SF"}' } },
            { id: 'c2', function: { name: 'transfer__list', arguments: '{"keyword":"TR"}' } },
          ],
        }
      }
      return { content: '已核对：物流单 SF123456、调拨单 TR2026001。', toolCalls: [] }
    },
  })
  assert.equal(maxInFlight, 2, `同轮两个工具应并行执行，实际并发 ${maxInFlight}`)
  assert.equal(out?.facts?.length, 2)
  assert.equal(out.facts[0].tool, 'logistics.track')
  assert.equal(out.facts[1].tool, 'transfer.list')
})
