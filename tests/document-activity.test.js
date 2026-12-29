const test = require('node:test')
const assert = require('node:assert/strict')
const { resolveOperation } = require('../backend/src/modules/document-activity/document-operation')

test('订单操作按完整类型与 ID 归属，不能串单或接受查询/失败', () => {
  assert.deepEqual(resolveOperation('POST', '/api/returns/sale/12/confirm', 200, { success: true }), { type: 'sale-return', id: 12, title: '确认单据' })
  assert.equal(resolveOperation('GET', '/api/sale/12', 200, { success: true }), null)
  assert.equal(resolveOperation('POST', '/api/sale/12/cancel', 409, { success: false }), null)
  assert.equal(resolveOperation('POST', '/api/sale/12/cancel', 200, { success: false }), null)
  assert.equal(resolveOperation('POST', '/api/sale/12oops/cancel', 200, { success: true }), null)
  assert.equal(resolveOperation('POST', '/api/suppliers/12', 200, { success: true }), null)
})

test('新建单据只使用服务端返回 ID，子行修改归属订单头', () => {
  assert.deepEqual(resolveOperation('POST', '/api/picking-waves', 201, { success: true, data: { waveId: 23 } }), { type: 'wave', id: 23, title: '创建单据' })
  assert.deepEqual(resolveOperation('PUT', '/api/procurement/plans/2/items/31', 200, { success: true }), { type: 'plan', id: 2, title: '修改明细' })
  assert.equal(resolveOperation('POST', '/api/purchase', 201, { success: true }), null)
})

const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')
function load(file, dependencies) {
  const context = { module: { exports: {} }, exports: {}, require: name => {
    if (name === '../utils/httpDrain') return require('../backend/src/utils/httpDrain')
    if (name==='./document-history-scope') return require('../backend/src/modules/document-activity/document-history-scope')
    if (Object.hasOwn(dependencies, name)) return dependencies[name]
    throw Error(`Unexpected dependency ${name}`)
  }, setImmediate, console }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context, { filename: file })
  return context.module.exports
}

test('原详情拒绝访问时不读取任何活动数据', async () => {
  let queries = 0
  const denied = new Error('WAREHOUSE_SCOPE_DENIED')
  const service = load('backend/src/modules/document-activity/document-activity.service.js', {
    '../../config/db': { pool: { query: () => { queries++; throw Error('不应查询') } } },
    './document-registry': { loadDocument: async () => { throw denied } },
    './document-operation': require('../backend/src/modules/document-activity/document-operation'),
    './document-change-audit': { parsePayload: raw => { try { return typeof raw === 'string' ? JSON.parse(raw) : raw || null } catch { return null } } },
    './document-progress': { buildProgress: () => { throw Error('不应读取进度') } },
  })
  await assert.rejects(service.getActivity('purchase', 12, { warehouseIds: [1] }), e => e === denied)
  assert.equal(queries, 0)
})

test('业务创建事件存在时不重复展示通用创建记录', async () => {
  const service = load('backend/src/modules/document-activity/document-activity.service.js', {
    '../../config/db': { pool: { query: async sql => [sql.includes('document_operation_events') ? [{ id: 1, title: '创建单据', created_at: '2026-09-24 10:00:00' }] : []] } },
    './document-registry': { loadDocument: async () => ({ timeline: [{ id: 2, title: '创建订单', createdAt: '2026-09-24 10:00:00' }], tasks: [] }) },
    './document-operation': require('../backend/src/modules/document-activity/document-operation'),
    './document-change-audit': { parsePayload: raw => { try { return typeof raw === 'string' ? JSON.parse(raw) : raw || null } catch { return null } } },
    './document-progress': { buildProgress: async (_type,_id,doc) => ({ sections: [], events: [],taskIds:doc.tasks.map(task=>task.taskId) }) },
    '../fulfillment/fulfillment.service': { events: async () => [] },
  })
  const activity = await service.getActivity('sale', 1, {})
  assert.equal(activity.events.filter(e => /创建/.test(e.title)).length, 1)
  assert.equal(activity.events[0].source, '业务事件')
})

test('销售历史按同单成功请求区分配件预览和发起出库，保留原留存操作人', async () => {
  const request = (id, title, requestPath, requestStatusCode = 200) => ({
    id, title, createdByName: id === 1 ? '留存操作人' : null, createdAt: '2026-11-13 10:00:00',
    requestMethod: 'POST', requestPath, requestStatusCode,
  })
  const rows = [
    request(1, '处理单据', '/api/sale/12/commercial-preview'),
    request(2, '确认出库', '/api/sale/12/ship'),
    request(3, '处理单据', '/api/sale/123/commercial-preview'),
    request(4, '处理单据', null),
    request(5, '处理单据', '/api/sale/12/commercial-preview', 409),
  ]
  const service = load('backend/src/modules/document-activity/document-activity.service.js', {
    '../../config/db': { pool: { query: async sql => [sql.includes('FROM document_operation_events') ? rows : []] } },
    './document-operation': require('../backend/src/modules/document-activity/document-operation'),
    './document-registry': {},
    './document-change-audit': { parsePayload: () => null },
    './document-progress': {},
    '../fulfillment/fulfillment.service': { events: async () => [] },
  })
  const operations = await service.loadOperations('sale', 12)
  assert.deepEqual(Array.from(operations, event => event.title), ['预览套内配件需求', '发起出库',
    '请求操作（具体动作未记录）', '请求操作（具体动作未记录）', '请求操作（具体动作未记录）'])
  assert.equal(operations[0].createdByName, '留存操作人')
  assert.equal(operations[1].createdByName, null)
  assert.equal(Object.hasOwn(operations[0], 'requestPath'), false)
})

test('关联仓库任务活动按批读取，查询次数不随任务数增长', async () => {
  const queries = []
  const service = load('backend/src/modules/document-activity/document-activity.service.js', {
    '../../config/db': { pool: { query: async (sql, params) => { queries.push([sql, params]); return [sql.includes('FROM warehouse_tasks') ? params[0].map(id=>({id,sale_order_id:1,warehouse_id:1})) : []] } } },
    './document-registry': { loadDocument: async () => ({ timeline: [], tasks: Array.from({ length: 12 }, (_, i) => ({ taskId: i + 1 })) }) },
    './document-operation': require('../backend/src/modules/document-activity/document-operation'),
    './document-change-audit': { parsePayload: raw => { try { return typeof raw === 'string' ? JSON.parse(raw) : raw || null } catch { return null } } },
    './document-progress': { buildProgress: async (_type,_id,doc) => ({ sections: [], events: [],taskIds:doc.tasks.map(task=>task.taskId) }) },
    '../fulfillment/fulfillment.service': { events: async () => [] },
  })
  await service.getActivity('sale', 1, {})
  assert.equal(queries.length, 5)
})

test('销售详情关联仓库任务的分拣格动作取自该任务真实请求', async () => {
  const service = load('backend/src/modules/document-activity/document-activity.service.js', {
    '../../config/db': { pool: { query: async (sql, params) => {
      if (sql.includes('FROM warehouse_tasks')) return [[{ id: 7, sale_order_id: 1, warehouse_id: 1 }]]
      if (params[0] === 'warehouse-task' && sql.includes('LEFT JOIN operation_logs')) return [[{
        id: 8, document_type: 'warehouse-task', document_id: 7, title: '处理单据',
        requestMethod: 'POST', requestPath: '/api/warehouse-tasks/7/assign-sorting-bin', requestStatusCode: 200,
      }]]
      return [[]]
    } } },
    './document-registry': { loadDocument: async () => ({ timeline: [], tasks: [{ taskId: 7 }] }) },
    './document-operation': require('../backend/src/modules/document-activity/document-operation'),
    './document-change-audit': { parsePayload: () => null },
    './document-progress': { buildProgress: async () => ({ sections: [], events: [], taskIds: [7] }) },
    '../fulfillment/fulfillment.service': { events: async () => [] },
  })
  const activity = await service.getActivity('sale', 1, {})
  assert.ok(activity.events.some(event => event.title === '分配分拣格'))
})

test('销售关联变更核对实际任务后保留有效事件，隐藏找不到关联的整条记录', async () => {
  const checkedTaskIds = new Set()
  const tasks = [7, 8].map(id => ({ id, sale_order_id: 1, warehouse_id: 1 }))
  const savedChange = (id, taskId, title) => ({
    id, document_type: 'warehouse-task', document_id: 7, title, payload_version: 1,
    payload_json: {
      version: 1, kind: 'line_changes', quantityScale: 2, priceScale: 4,
      rows: [], context: { warehouseTaskId: taskId },
    },
  })
  const service = load('backend/src/modules/document-activity/document-activity.service.js', {
    '../../config/db': { pool: { query: async (sql, params) => {
      if (sql.includes('FROM warehouse_tasks')) {
        const ids = params[0]
        ids.forEach(id => checkedTaskIds.add(id))
        return [tasks.filter(task => ids.includes(task.id))]
      }
      if (params[0] === 'warehouse-task' && sql.includes('FROM document_operation_events')) {
        return [[savedChange(11, 8, '保留的作业变更'), savedChange(12, 9, '已找不到关联的旧作业变更')]]
      }
      return [[]]
    } } },
    './document-registry': { loadDocument: async () => ({ timeline: [], tasks: [{ taskId: 7 }] }) },
    './document-operation': require('../backend/src/modules/document-activity/document-operation'),
    './document-change-audit': { parsePayload: payload => payload ?? null },
    './document-progress': { buildProgress: async (_type, _id, doc) => ({
      sections: [], events: [], taskIds: doc.tasks.map(task => task.taskId),
    }) },
    '../fulfillment/fulfillment.service': { events: async () => [] },
  })
  const activity = await service.getActivity('sale', 1, { warehouseIds: [1] })

  assert.deepEqual(Array.from(activity.events, event => event.id), ['operation-11'])
  assert.deepEqual(checkedTaskIds, new Set([7, 8, 9]))
})

test('订单事件独立保存，只存动作和原因，不复制请求正文', async () => {
  const queries = []
  const conn = { beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, query: async (sql, params) => { queries.push({ sql, params }); return [{ insertId: 99 }] } }
  const middleware = load('backend/src/middleware/opLogger.js', {
    '../config/db': { pool: { query: conn.query, getConnection: async () => conn } },
    '../utils/logger': { error: () => {} },
    '../modules/document-activity/document-operation': require('../backend/src/modules/document-activity/document-operation'),
  })
  const req = { method: 'POST', originalUrl: '/api/purchase/12/reject', path: '/12/reject', body: { reason: '金额需核对', token: 'DO-NOT-STORE' }, user: { userId: 7, realName: '测试经办人' }, headers: {} }
  const res = { statusCode: 200, json: body => body }
  await new Promise(resolve => middleware(req, res, resolve))
  assert.match(queries[0].sql, /INSERT INTO operation_logs/)
  res.json({ success: true, data: null })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(queries.length, 3)
  assert.match(queries[1].sql, /UPDATE operation_logs/)
  assert.match(queries[2].sql, /document_operation_events/)
  assert.deepEqual(Array.from(queries[2].params), ['purchase', 12, 99, '驳回申请', '金额需核对', 7, '测试经办人'])
  assert.equal(JSON.stringify(queries).includes('DO-NOT-STORE'), false)
})

test('操作日志预写失败阻止业务执行；结束写失败保留待确认记录', async () => {
  const deps = (pool, errors) => ({
    '../config/db': { pool },
    '../utils/logger': { error: (...args) => errors.push(args) },
    '../modules/document-activity/document-operation': require('../backend/src/modules/document-activity/document-operation'),
  })
  const req = { method: 'POST', originalUrl: '/api/sale', path: '/api/sale', body: {}, user: { userId: 7, realName: '测试经办人' }, headers: {} }
  let routed = false
  const initialFailure = new Error('DB unavailable')
  const errors = []
  const middleware = load('backend/src/middleware/opLogger.js', deps({ query: async () => { throw initialFailure } }, errors))
  await new Promise(resolve => middleware(req, { json: () => {} }, error => {
    assert.equal(error, initialFailure)
    routed = true
    resolve()
  }))
  assert.equal(routed, true)

  let sent = false
  const conn = { beginTransaction: async () => {}, query: async () => { throw Error('finalize failed') }, rollback: async () => {}, release: () => {} }
  const finalMiddleware = load('backend/src/middleware/opLogger.js', deps({ query: async () => [{ insertId: 10 }], getConnection: async () => conn }, errors))
  const res = { statusCode: 200, json: () => { sent = true } }
  await new Promise(resolve => finalMiddleware({ ...req, operationLogStarted: false }, res, resolve))
  res.json({ success: true })
  assert.equal(sent, false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sent, true)
  assert.equal(errors.length, 1)
})

test('二进制 send 响应也在补全日志后发送', async () => {
  const sql = []
  const conn = { beginTransaction: async () => {}, query: async query => { sql.push(query) }, commit: async () => {}, rollback: async () => {}, release: () => {} }
  const middleware = load('backend/src/middleware/opLogger.js', {
    '../config/db': { pool: { query: async query => { sql.push(query); return [{ insertId: 3 }] }, getConnection: async () => conn } },
    '../utils/logger': { error: () => {} },
    '../modules/document-activity/document-operation': require('../backend/src/modules/document-activity/document-operation'),
  })
  const req = { method: 'POST', originalUrl: '/api/settings/logo', path: '/api/settings/logo', body: {}, user: { userId: 7, realName: '测试经办人' }, headers: {} }
  let sent = false
  const res = { statusCode: 200, json: () => {}, send: () => { sent = true } }
  await new Promise(resolve => middleware(req, res, resolve))
  res.send(Buffer.from('logo'))
  assert.equal(sent, false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sent, true)
  assert.match(sql[1], /UPDATE operation_logs/)
})

test('打印轮询只有需留痕的结果才先写日志再响应', async () => {
  let releaseLog
  const logDone = new Promise(resolve => { releaseLog = resolve })
  let inserts = 0, sent = 0
  const middleware = load('backend/src/middleware/opLogger.js', {
    '../config/db': { pool: { query: async () => { inserts++; await logDone } } },
    '../utils/logger': { error: () => {} },
    '../modules/document-activity/document-operation': require('../backend/src/modules/document-activity/document-operation'),
  })
  const req = { method: 'POST', originalUrl: '/api/print-jobs/claim-client', path: '/api/print-jobs/claim-client', body: {}, user: { userId: 7, realName: '测试经办人' }, headers: {} }
  const res = { statusCode: 200, json: () => { sent++ } }
  middleware(req, res, () => {})
  res.json({ success: true, data: [] })
  assert.equal(inserts, 0)
  assert.equal(sent, 1)
  res.json({ success: true, data: [{ id: 1 }] })
  assert.equal(inserts, 1)
  assert.equal(sent, 1)
  releaseLog()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sent, 2)
})

test('日志补全后 JSON 序列化失败仍进入 Express 错误处理', async () => {
  const conn = { beginTransaction: async () => {}, query: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} }
  const middleware = load('backend/src/middleware/opLogger.js', {
    '../config/db': { pool: { query: async () => [{ insertId: 5 }], getConnection: async () => conn } },
    '../utils/logger': { error: () => {} },
    '../modules/document-activity/document-operation': require('../backend/src/modules/document-activity/document-operation'),
  })
  const failure = Error('JSON serialize')
  const res = { statusCode: 200, json: () => { throw failure } }
  const errors = []
  await new Promise(resolve => middleware({ method: 'POST', originalUrl: '/api/products', path: '/api/products', body: {}, user: { userId: 7, realName: '测试经办人' }, headers: {} }, res, error => {
    if (error) errors.push(error)
    else resolve()
  }))
  res.json({ success: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(errors, [failure])
})

test('记录接口沿用报销本人范围与物流仓库范围', async () => {
  const calls = []
  const P = require('../backend/src/constants/permissions').PERMISSIONS
  const registry = load('backend/src/modules/document-activity/document-registry.js', {
    '../../constants/permissions': { PERMISSIONS: P },
    '../../utils/AppError': Error,
    '../finance/expense-claims.service': { findById: async (...args) => calls.push(args) },
    '../logistics/logistics.service': { getWaybillById: async (...args) => calls.push(args) },
  })
  await registry.loadDocument('expense', 12, { userId: 7, roleId: 2, warehouseIds: [3], permissions: [] })
  assert.equal(calls[0][1].applicantId, 7)
  assert.equal(calls[0][1].allowAll, false)
  await registry.loadDocument('logistics', 12, { userId: 7, roleId: 2, warehouseIds: [3] })
  assert.deepEqual(Array.from(calls[1][1].warehouseIds), [3])
  assert.equal(registry.getDefinition('constructor'), null)
})

test('数量差额保留四位小数，不出现浮点尾数或混合单位合计', () => {
  const progress = load('backend/src/modules/document-activity/document-progress.js', {
    '../../config/db': { pool: {} },
    '../print-jobs/print-jobs.status': {},
    '../inbound-tasks/inbound-tasks.status': {},
    '../../utils/inboundThresholds': {},
    '../../engine/inventoryEngine': { MOVE_TYPE: {} },
    '../../utils/warehouseScope': {},
  })
  assert.equal(progress.difference(0.3, 0.2), 0.1)
  // 数量精度已统一为两位（0.01），差值也按两位计
  assert.equal(progress.difference('1.01', '1.00'), 0.01)
  assert.equal(progress.difference(1, 2), -1)
})

test('限定仓库且没有可见明细的采购计划不返回历史', async () => {
  const registry = load('backend/src/modules/document-activity/document-registry.js', {
    '../../constants/permissions': require('../backend/src/constants/permissions'),
    '../../utils/AppError': Error,
    '../procurement/procurement.service': { getPlan: async () => ({ id: 1, items: [] }) },
  })
  await assert.rejects(registry.loadDocument('plan', 1, { warehouseIds: [3] }), /无权查看/)
})

function progressReader(pool) {
  return load('backend/src/modules/document-activity/document-progress.js', {
    '../../config/db': { pool },
    '../print-jobs/print-jobs.status': {
      deriveInboundBarcodeStatus: () => ({ printStateLabel: '已打印' }),
      deriveGenericBarcodeStatus: () => ({ printStateLabel: '已打印' }),
    },
    '../warehouse-tasks/warehouse-tasks.handoff': { readTaskHandoffs: async () => ({ rows: [], confirmations: [] }) },
    '../inbound-tasks/inbound-tasks.status': {},
    '../../utils/inboundThresholds': { getInboundClosureThresholds: async () => ({}) },
    '../../engine/inventoryEngine': { MOVE_TYPE: {} },
    '../../utils/warehouseScope': require('../backend/src/utils/warehouseScope'),
  })
}

test('调拨进度按实际核销、短发收齐和旧版损耗分别展示，未发计划不计为运输损耗', async () => {
  const { buildProgress } = progressReader({ query: async () => [[]] })
  async function progress(closedReason, receivedQty) {
    const { sections } = await buildProgress('transfer', 9, {
      status: closedReason ? 4 : 3, closedReason, items: [{ quantity: 10, deductedQty: 6, receivedQty }],
    }, {})
    return sections[0]
  }
  const short = await progress('force_close', 6)
  assert.match(short.description, /短发/)
  assert.doesNotMatch(short.description, /运输损耗核销/)
  assert.equal(short.rows[0].transportLossQty, 0)
  assert.equal(short.columns.some(c => c.key === 'transportLossQty'), false)
  for (const reason of ['discrepancy_closed', 'force_close']) {
    const loss = await progress(reason, 1)
    assert.equal(loss.rows[0].transportLossQty, 5)
    assert.equal(loss.rows[0].inTransitQty, 0)
    assert.ok(loss.columns.some(c => c.key === 'transportLossQty'))
    assert.match(loss.description, /损耗/)
  }
  const open = await progress(null, 1)
  assert.equal(open.rows[0].transportLossQty, 0)
  assert.equal(open.rows[0].inTransitQty, 5)
})

test('销退活动只读一次可见任务，关联记录、历史路径和收货明细使用相同任务号', async () => {
  const calls = []
  const pool = { async query(sql, params) {
    if (sql.includes('FROM return_tasks WHERE')) {
      calls.push([sql, params])
      assert.match(sql, /deleted_at IS NULL/)
      assert.match(sql, /warehouse_id IN \(\?\)/)
      assert.deepEqual(Array.from(params[1]), [8])
      return [[{ id: 11, task_no: 'RT11', status: 5 }]]
    }
    if (sql.includes('FROM return_task_items')) assert.deepEqual(Array.from(params[0]), [11])
    if (sql.includes('FROM return_order_events')) return [[
      { id: 1, title: '原始历史' },
      { id: 2, title: '本仓收货', payload_json: { taskId: '11', taskNo: 'RT11' } },
      { id: 3, title: '他仓收货', payload_json: { taskId: 12 } },
      { id: 4, title: '错任务号', payload_json: { taskId: 11, taskNo: 'RT12' } },
      { id: 5, title: '错任务类型', event_type: 'RETURN_REVERSE_REQUESTED', payload_json: { taskId: 11, inventoryDirection: 'out' } },
      { id: 6, title: '本仓返货', event_type: 'RETURN_REVERSE_REQUESTED', payload_json: { taskId: 15, taskNo: 'OUT15', inventoryDirection: 'out' } },
      { id: 7, title: '错出入方向', event_type: 'RETURN_RECEIVE_RECORDED', payload_json: { taskId: 15, inventoryDirection: 'out' } },
      { id: 8, title: '损坏任务号', payload_json: { taskId: [11] } },
      { id: 9, title: '旧单据事件', payload_json: { source: 'legacy' } },
      { id: 10, title: '只有错任务号', payload_json: { taskNo: 'RT12' } },
    ]]
    if (sql.includes('FROM warehouse_tasks')) {
      assert.match(sql, /sale_return_out/)
      assert.match(sql, /return_id\s*=\s*\?/)
      assert.match(sql, /deleted_at IS NULL/)
      assert.match(sql, /warehouse_id IN \(\?\)/)
      return [[{ id: 15, task_no: 'OUT15' }]]
    }
    if (sql.includes('e.document_id IN')) {
      assert.equal(params[0], 'return-task')
      assert.deepEqual(Array.from(params[1]), [11])
      return [[{ id: 44, document_type: 'return-task', document_id: 11, title: '可见的退货操作' }]]
    }
    if (sql.includes('FROM operation_logs') && params[0].startsWith('/api/return-tasks/')) {
      assert.deepEqual(Array.from(params), ['/api/return-tasks/11', '/api/return-tasks/11/%'])
    }
    return [[]]
  } }
  const activity = load('backend/src/modules/document-activity/document-activity.service.js', {
    '../../config/db': { pool },
    './document-registry': { loadDocument: async () => ({ id: 1, warehouseId: 8 }) },
    '../../utils/warehouseScope': require('../backend/src/utils/warehouseScope'),
    './document-operation': require('../backend/src/modules/document-activity/document-operation'),
    './document-change-audit': { parsePayload: value => value ?? null },
    './document-progress': progressReader(pool),
    '../fulfillment/fulfillment.service': { events: async () => [] },
  })
  const result = await activity.getActivity('sale-return', 1, { warehouseIds: [8] })
  assert.equal(calls.length, 1)
  assert.deepEqual(Array.from(result.events, e => e.title).sort(), ['可见的退货操作','本仓收货','原始历史','旧单据事件','本仓返货'].sort())
  assert.deepEqual(Array.from(result.events.filter(e => e.source === '操作记录'), e => e.title), ['可见的退货操作'])
})

test('采退业务事件沿用进度已核仓库任务，不回流跨仓任务摘要或人员', async () => {
  const pool = { async query(sql) {
    if (sql.includes('FROM return_order_events')) return [[
      { id: 1, title: '采退原始单据' },
      { id: 2, title: '采退本仓作业', payload_json: { taskId: 21, taskNo: 'W21', inventoryDirection: 'out' } },
      { id: 3, title: '他仓作业', created_by_name: '他仓人员', payload_json: { taskId: 22, taskNo: 'W22' } },
      { id: 4, title: '错误方向', payload_json: { taskId: 21, inventoryDirection: 'in' } },
    ]]
    if (sql.includes('FROM warehouse_tasks')) {
      return [sql.includes('warehouse_id IN') ? [{ id: 21, task_no: 'W21' }] : [{ id: 21, task_no: 'W21' }, { id: 22, task_no: 'W22' }]]
    }
    return [[]]
  } }
  const service = load('backend/src/modules/document-activity/document-activity.service.js', {
    '../../config/db': { pool },
    './document-registry': { loadDocument: async () => ({ id: 1, warehouseId: 8 }) },
    './document-operation': require('../backend/src/modules/document-activity/document-operation'),
    './document-change-audit': { parsePayload: value => value ?? null },
    './document-progress': progressReader(pool),
    '../fulfillment/fulfillment.service': { events: async () => [] },
  })
  const result = await service.getActivity('purchase-return', 1, { warehouseIds: [8] })
  assert.deepEqual(Array.from(result.events, e => e.title).sort(), ['采退原始单据','采退本仓作业'].sort())
  assert.doesNotMatch(JSON.stringify(result), /他仓|错误方向/)
})

test('收货进度只传展示列，不能通过活动读取采购单价、原单行或内部备注', async () => {
  const { buildProgress } = progressReader({ query: async () => [[]] })
  const product = { productCode: 'P', articleNumber: 'A', spec: 'S', productName: '商品', color: '白', unit: '件' }
  const item = { ...product, orderedQty: 4, receivedQty: 3.1, putawayQty: 1.2, purchaseItemId: 9, unitPrice: 32, remark: '采购备注', unexpected: '未来字段' }
  const { sections } = await buildProgress('inbound', 11, { status: 3, items: [item] }, { warehouseIds: [8] })
  const progress = sections.find(s => s.group === 'progress')
  assert.deepEqual({ ...progress.rows[0] }, { ...product, orderedQty: 4, receivedQty: 3.1, putawayQty: 1.2, waitingQty: 1.9 })
  assert.deepEqual(Object.keys(progress.rows[0]).sort(), Array.from(progress.columns, c => c.key).sort())
})

for (const [type, id] of [['inbound', 11], ['sale-return', 13]]) {
  test(`${type} 原办理记录、现存实物和打印历史分别核仓，往返调拨不能带出他仓记录`, async t => {
    const { db, pool } = require('./helpers/changeRecordsActivityScope').activityPrintFixture(t)
    const { buildProgress } = progressReader(pool)
    async function activity(warehouseIds) {
      const { sections } = await buildProgress(type, id, { status: 4 }, { warehouseIds })
      const box = sections.find(s => s.group === 'containers').rows[0]
      const jobs = sections.find(s => s.group === 'print').rows
      return { box, jobs }
    }
    function checkMasked({ box, jobs }) {
      assert.equal(box.initialQty, 10)
      assert.equal(box.remainingQty, null)
      assert.equal(box.status, null)
      assert.equal(box.state, '历史记录')
      assert.equal(box.locationCode, null)
      assert.ok(jobs.some(j => j.printerName === '机-A'))
      assert.deepEqual(Array.from(jobs, j => j.id), type === 'inbound' ? [42,41,40] : [45])
      assert.doesNotMatch(JSON.stringify(jobs), /机-B|ERR-|39/)
    }
    checkMasked(await activity([8]))
    for (const all of [[8,9], null]) {
      const { box, jobs } = await activity(all)
      assert.equal(box.remainingQty, 7)
      assert.equal(box.locationCode, 'LOC-B')
      assert.ok(jobs.some(j => j.printerName === '机-B' && j.error_message === 'ERR-OTHER'))
    }
    db.exec('UPDATE inventory_containers SET location_id=NULL, status=4, transfer_order_id=98')
    checkMasked(await activity([8]))
    const outgoing = (await activity([8,9])).box
    assert.equal(outgoing.state, '调拨在途')
    assert.equal(outgoing.status, 4)
    assert.equal(outgoing.locationCode, null)
    assert.equal(outgoing.remainingQty, 7)
    db.exec('UPDATE inventory_containers SET warehouse_id=8, location_id=NULL, status=4, transfer_order_id=99')
    assert.equal((await activity([8])).box.state, '调拨在途')
    db.exec('UPDATE inventory_containers SET location_id=28, status=1, transfer_order_id=NULL')
    const returned = await activity([8])
    assert.equal(returned.box.remainingQty, 7)
    assert.equal(returned.box.locationCode, 'LOC-A')
    assert.doesNotMatch(JSON.stringify(returned.jobs), /机-B|ERR-|39/)
    db.exec('UPDATE inventory_containers SET location_id=29')
    assert.equal((await activity([8])).box.locationCode, null)
    db.exec('UPDATE inventory_containers SET deleted_at=1')
    checkMasked(await activity([8]))
  })
}

test('装箱活动保留本仓包裹及标签记录，打印机改仓后隐藏其标识及错误详情', async t => {
  const { pool } = require('./helpers/changeRecordsActivityScope').activityPrintFixture(t)
  const { buildProgress } = progressReader(pool)
  async function labels(warehouseIds) {
    const doc = { tasks: [{ taskId: 14 }], activityTaskAccessChecked: true }
    const { sections } = await buildProgress('sale', 1, doc, { warehouseIds })
    return sections.find(s => s.title === '装箱与箱贴打印').rows
  }
  const rows = await labels([8])
  assert.deepEqual(Array.from(rows, r => r.jobId), [47])
  assert.equal(rows[0].barcode, 'PK')
  assert.equal(rows[0].printer_id, null)
  assert.equal(rows[0].printerName, null)
  assert.equal(rows[0].error_message, null)
  const all = await labels(null)
  assert.deepEqual(Array.from(all, r => r.jobId), [48,47])
  assert.equal(all[1].error_message, 'ERR-B')
})

test('采购活动逐行补数只汇总可见仓有效收货，软删和已取消任务不计入', async t => {
  const { pool } = require('./helpers/changeRecordsActivityScope').activityPurchaseFixture(t)
  const { buildProgress } = progressReader(pool)
  async function line(warehouseIds) {
    const doc = { items: [{ id: 32, quantity: 15 }] }
    return (await buildProgress('purchase', 31, doc, { warehouseIds })).sections[0].rows[0]
  }
  const a = await line([8])
  assert.equal(a.receivedQty, 4)
  assert.equal(a.putawayQty, 4)
  assert.equal(a.remainingQty, 11)
  const all = await line(null)
  assert.equal(all.receivedQty, 7)
  assert.equal(all.putawayQty, 5)
})
