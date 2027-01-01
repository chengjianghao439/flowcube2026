'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')

function loadBuildDiffSnapshot(name = 'buildDiffSnapshot') {
  const filename = path.join(ROOT, 'backend/src/modules/sale/sale.adjustment-requests.js')
  const src = fs.readFileSync(filename, 'utf8')
  const mod = { exports: {} }
  const unitConversion = require('../backend/src/utils/unitConversion')
  const AppError = require('../backend/src/utils/AppError')
  const stub = () => ({})
  const mocks = {
    '../../config/db': { pool: {} },
    '../../utils/AppError': AppError,
    '../../utils/warehouseScope': { assertInScope: stub, scopeFilter: stub },
    '../../utils/saleDocumentScope': require('../backend/src/utils/saleDocumentScope'),
    '../../utils/statusTransition': { lockStatusRow: stub },
    '../../utils/codeGenerator': { generateDailyCode: stub },
    '../../utils/unitConversion': unitConversion,
    '../../utils/cashMoney': { cashNumber: Number, sumCashCents: () => 0 },
    '../../utils/operationRequest': { beginResourceOperationRequest: stub, completeOperationRequest: stub },
    '../../utils/lockOrder': { resetLockOrder: stub },
    '../../constants/documentStatusRules': { assertStatusAction: stub },
    '../../constants/warehouseTaskStatus': { WT_STATUS_ACTIVE: [1, 2, 3, 4, 5, 6] },
    '../../constants/saleOrderStatus': { SALE_STATUS: { PICKING: 3 } },
    './sale.shipping-quantity': { normalizeFixedSaleItems: stub, originalSaleItems: stub },
    './sale.reservation-ledger': require('../backend/src/modules/sale/sale.reservation-ledger'),
    './sale.contracts': { assertDiscountWithinTotal: stub },
    './sale.edit-baseline': { assertEditBaseline: stub },
    './sale.events': { appendSaleEvent: stub },
    './sale.adjust-command': { assertCreditForAdjustedOrder: stub, executeAdjustmentWithConn: stub },
    './sale.commercial-store': {},
    './sale.commercial-resolver': {},
    '../disposal/disposal.handling.target-guards': {},
    '../warehouse-tasks/warehouse-task-events.service': { WT_EVENT: {}, record: stub },
    '../warehouse-tasks/warehouse-tasks.helpers': { assertTaskScope: stub, logSideEffectFailure: stub },
    '../fulfillment/fulfillment.refresh': { commitFulfillment: stub },
  }
  vm.runInNewContext(src, {
    module: mod,
    exports: mod.exports,
    require: (id) => {
      if (!Object.hasOwn(mocks, id)) throw new Error(`Unstubbed require: ${id}`)
      return mocks[id]
    },
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Error,
    Promise,
    JSON,
  }, { filename })
  return mod.exports[name]
}

test('改单申请差异快照：准确识别增量、减量、新增、删除与改价并忽略未变行', () => {
  const buildDiffSnapshot = loadBuildDiffSnapshot()
  const oldRows = [
    { product_id: 1, product_code: 'P1', product_name: '不变商品', unit: '个', quantity: 5, unit_price: 10, warehouse_id: 1 },
    { product_id: 2, product_code: 'P2', product_name: '减量商品', unit: '个', quantity: 10, unit_price: 20, warehouse_id: 1 },
    { product_id: 3, product_code: 'P3', product_name: '删除商品', unit: '箱', quantity: 2, unit_price: 50, warehouse_id: 1 },
    { product_id: 4, product_code: 'P4', product_name: '仅改价商品', unit: '个', quantity: 3, unit_price: 10, warehouse_id: 1 },
  ]
  const newItems = [
    { productId: 1, productCode: 'P1', productName: '不变商品', unit: '个', quantity: 5, unitPrice: 10 },
    { productId: 2, productCode: 'P2', productName: '减量商品', unit: '个', quantity: 6, unitPrice: 20 },
    { productId: 4, productCode: 'P4', productName: '仅改价商品', unit: '个', quantity: 3, unitPrice: 12 },
    { productId: 5, productCode: 'P5', productName: '新增商品', unit: '件', quantity: 4, unitPrice: 15 },
  ]
  const diff = buildDiffSnapshot(oldRows, newItems, { oldTotal: 380, newTotal: 266 })
  assert.equal(diff.oldTotal, 380)
  assert.equal(diff.newTotal, 266)
  assert.deepEqual(
    Array.from(diff.items, i => ({ pid: i.productId, oldQty: i.oldQty, newQty: i.newQty, delta: i.delta, type: i.changeType })),
    [
      { pid: 2, oldQty: 10, newQty: 6, delta: -4, type: 'decrease' },
      { pid: 3, oldQty: 2, newQty: 0, delta: -2, type: 'remove' },
      { pid: 4, oldQty: 3, newQty: 3, delta: 0, type: 'price' },
      { pid: 5, oldQty: 0, newQty: 4, delta: 4, type: 'add' },
    ],
  )
})

test('单任务确认拒绝旧的反向数量、差额或整单金额，商品显示名变化不影响真实差异', () => {
  const build = loadBuildDiffSnapshot()
  const verify = loadBuildDiffSnapshot('assertApprovedTaskChange')
  const rows = [{ product_id: 1, product_name: '原名', quantity: 4, unit_price: 10 }]
  const items = [{ productId: 1, productName: '新名', quantity: 5, unitPrice: 10 }]
  const totals = { oldTotal: 100, newTotal: 110 }
  const snapshot = build(rows, items, totals)
  const line = snapshot.items[0]
  verify({ ...snapshot, items: [{ ...line, productName: '旧名' }] }, rows, items, totals)
  for (const old of [null, {}, { ...snapshot, newTotal: 50 }, { ...snapshot, items: [] },
    ...[{ oldQty: 10, delta: -5, changeType: 'decrease' }, { newQty: 6 }, { delta: -1 },
      { changeType: 'decrease' }, { newPrice: 12 }, { productId: 2 }].map(patch => ({ ...snapshot, items: [{ ...line, ...patch }] }))]) {
    assert.throws(() => verify(old, rows, items, totals), { statusCode: 409, code: 'SALE_ADJUSTMENT_SNAPSHOT_CHANGED' })
  }
})

test('契约守卫：执行期改单严禁绕过 PDA 现场回报与 ERP 确认，且路由具备完整权限与 PDA 会话门禁', () => {
  const adjustCmdSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.adjust-command.js'), 'utf8')
  assert.ok(adjustCmdSrc.includes('SALE_ADJUSTMENT_APPROVAL_REQUIRED'), '执行期直调改单必须抛出 SALE_ADJUSTMENT_APPROVAL_REQUIRED')
  assert.ok(adjustCmdSrc.includes('approvedByPdaRequest !== true'), '必须严格校验内部 approvedByPdaRequest === true')

  const saleCtrlSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.controller.js'), 'utf8')
  assert.ok(saleCtrlSrc.includes('approvedByPdaRequest:false'), '外部 PUT /sale/:id/adjust 必须强制写死 approvedByPdaRequest:false 防伪造')

  const saleRoutesSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.routes.js'), 'utf8')
  assert.ok(saleRoutesSrc.includes("'/:id/adjustment-requests'"), 'sale.routes.js 应注册改单申请查询与提交路由')
  assert.ok(saleRoutesSrc.includes("'/:id/adjustment-requests/:requestId/confirm'"), 'sale.routes.js 应注册 ERP 确认改单生效路由')
  assert.ok(saleRoutesSrc.includes("'/:id/adjustment-requests/:requestId/cancel'"), 'sale.routes.js 应注册撤回/终止改单申请路由')

  const wtRoutesSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.routes.js'), 'utf8')
  assert.ok(wtRoutesSrc.includes("'/adjustment-requests/pending'"), 'warehouse-tasks.routes.js 应注册待核查改单申请列表路由')
  assert.ok(
    wtRoutesSrc.includes("'/adjustment-requests/:requestId/report-intercept'")
    && wtRoutesSrc.includes('requirePdaExecution')
    && wtRoutesSrc.includes('pdaOnly')
    && wtRoutesSrc.includes('pdaSessionRequired()'),
    'PDA 回报截停路由必须挂 requirePdaExecution、pdaOnly 与 pdaSessionRequired',
  )

  const adjReqSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.adjustment-requests.js'), 'utf8')
  assert.ok(adjReqSrc.includes('ADJUSTMENT_PDA_DECISION_MOVED'), '旧 PDA 批准/拒绝接口必须返回 410 ADJUSTMENT_PDA_DECISION_MOVED')
})
