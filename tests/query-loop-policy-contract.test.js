const test = require('node:test')
const assert = require('node:assert/strict')
const { CHECKS, assertCanDisableDecimals } = require('../backend/src/modules/products/products.quantity-policy')
const { ALLOWLIST, findReadOnlyLoopQueries } = require('./query-loop-contract.test')

const prefix = 'backend/src/modules/products/products.quantity-policy.js::'

test('quantity policy dependency checks have a fixed single-product query budget', async () => {
  assert.equal(CHECKS.length, 25)
  assert.deepEqual(CHECKS.map(([label]) => label), [
    '库存条码', '库存余额', '预占', '在途绑定', '待处理采购', '未完成入库', '未完成销售', '仓库任务',
    '销售退货', '采购退货', '退货任务', '调拨', '盘点', '盘点条码', '盘盈建标', '期初核实', '期初逐箱',
    '其他出库', '处置', '采购计划', '采购包装策略', '当前套件组成', '原销售剩余可退量', '原成交批次剩余可退量', '原采购剩余可退量',
  ])
  const seen = []
  await assertCanDisableDecimals({ async query(sql, params) {
    seen.push({ sql, params })
    return [[]]
  } }, 419)
  assert.equal(seen.length, 2) // 一次依赖查询及一次按仓库策略读取。
  assert.deepEqual(seen[0].params, CHECKS.flatMap(([label]) => [label, 419]))
  assert.deepEqual(seen[1].params, [419])
  assert.deepEqual(seen[0].sql.split(/\s+UNION ALL\s+/), CHECKS.map(([, sql]) => `SELECT ? AS dependency WHERE EXISTS (${sql})`))
  for (const { sql } of seen) {
    assert.match(sql, /\bproduct_id\s*=\s*\?/)
    assert.match(sql, /^SELECT\b/)
    assert.doesNotMatch(sql, /\bFOR\s+(SHARE|UPDATE)\b/)
  }
  for (const [, sql] of CHECKS) assert.match(sql, /\bLIMIT 1\s*$/)
})

test('batched dependency check no longer needs a loop exception and does not admit per-row queries', () => {
  const fixed = 'for (const [label, sql] of CHECKS) {\n  const [rows] = await conn.query(sql, [productId])\n}'
  const rowDriven = fixed.replace('of CHECKS', 'of rows')
  const fixedHit = findReadOnlyLoopQueries(fixed)
  const rowHit = findReadOnlyLoopQueries(rowDriven)
  assert.equal(fixedHit.length, 1)
  assert.equal(rowHit.length, 1)
  assert.equal(ALLOWLIST.has(prefix + fixedHit[0].loopText), false)
  assert.equal(ALLOWLIST.has(prefix + rowHit[0].loopText), false)
  assert.equal(ALLOWLIST.has('backend/src/modules/other/read.js::' + fixedHit[0].loopText), false)
})

test('the query scanner continues to detect repeated read queries', () => {
  const source = 'for (const item of items) {\n  await conn.query("SELECT quantity FROM inventory_stock WHERE product_id=?", [item.id])\n}'
  const hits = findReadOnlyLoopQueries(source)
  assert.equal(hits.length, 1)
  assert.equal(ALLOWLIST.has(prefix + hits[0].loopText), false)
})
