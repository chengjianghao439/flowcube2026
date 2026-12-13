'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { loader } = require('./helpers/offlineModuleLoader')
const load = loader(new Map([[require.resolve('../backend/src/config/db'), { pool: {} }]]))
const { isStockcheckWorkAction, assertStockcheckWorkReceipt } = load(require.resolve('../backend/src/modules/stockcheck/stockcheck.work-receipt'))
const receipt = { status: 'success', resourceType: 'stockcheck', resourceId: 42, data: { checkId: 42 } }
const db = { async query(sql, args) {
  assert.match(sql, /FROM inventory_checks WHERE id = \? AND deleted_at IS NULL/)
  assert.deepEqual(args, [42])
  return [[{ warehouse_id: 8 }]]
} }

for (const action of ['stockcheck.scan', 'stockcheck.loc-scan', 'stockcheck.surplus', 'stockcheck.submit', 'stockcheck.refresh', 'stockcheck.approve', 'stockcheck.reject', 'stockcheck.cancel', 'stockcheck.cancel-draft']) {
  test(action + ' 本人原回执兼容固定动作和单据动作，按当前原单仓库及设备仓鉴权', async () => {
    for (const matchedAction of [action, action + '.42', action + ':42']) {
      assert.equal(isStockcheckWorkAction(matchedAction), true)
      await assertStockcheckWorkReceipt(db, receipt, [8], { matchedAction, pdaWarehouseId: 8 })
      await assert.rejects(assertStockcheckWorkReceipt(db, receipt, [], { matchedAction }), { code: 'WAREHOUSE_SCOPE_DENIED' })
      await assert.rejects(assertStockcheckWorkReceipt(db, receipt, null, { matchedAction, pdaWarehouseId: 9 }), { code: 'PDA_WAREHOUSE_MISMATCH' })
    }
    const failed = { status: 'failed' }
    const matchedAction = action + '.42'
    await assertStockcheckWorkReceipt(db, failed, [8], { matchedAction })
    await assert.rejects(assertStockcheckWorkReceipt(db, failed, [9], { matchedAction }), { code: 'WAREHOUSE_SCOPE_DENIED' })
  })
}

test('盘点回执缺单据或单据号与动作不一致拒绝，不影响其他领域的回执', async () => {
  const invalid = { code: 'STOCKCHECK_RECEIPT_INVALID' }
  await assert.rejects(assertStockcheckWorkReceipt(db, { ...receipt, data: { checkId: 7 } }, null, { matchedAction: 'stockcheck.surplus.42' }), invalid)
  const context = { matchedAction: 'stockcheck.scan.42' }
  for (const row of [{ ...receipt, resourceId: 7 }, { ...receipt, resourceType: 'sale' }, { status: 'success' }]) {
    await assert.rejects(assertStockcheckWorkReceipt(db, row, null, context), invalid)
  }
  for (const rows of [[], [{ warehouse_id: null }]]) {
    await assert.rejects(assertStockcheckWorkReceipt({ query: async () => [rows] }, receipt, null, context), invalid)
  }
  for (const matchedAction of ['stockcheck.create', 'stockcheck', 'sale.submit.42']) {
    assert.equal(isStockcheckWorkAction(matchedAction), false)
    await assertStockcheckWorkReceipt(null, receipt, [], { matchedAction })
  }
})
