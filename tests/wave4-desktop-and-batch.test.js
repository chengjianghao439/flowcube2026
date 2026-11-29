'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { printBoundedBatch } = require('../desktop/lib/printBudget')
const { parseBudgetedRows, ENTITIES } = require('../backend/src/modules/import/importBudget')

process.env.JWT_SECRET = process.env.JWT_SECRET || 'wave4-offline-test-secret-only-20261130'

const ROOT = path.resolve(__dirname, '..')

test('printBoundedBatch：supportsBatchCopies=true 时多份标签合并为单次调用', async () => {
  const calls = []
  const batchPrint = async (opts) => {
    calls.push({ ...opts })
  }
  batchPrint.supportsBatchCopies = true

  await printBoundedBatch({ printerName: 'Zebra', content: '^XA^XZ', copies: 12 }, batchPrint)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].copies, 12)
  assert.equal(calls[0].printerName, 'Zebra')
})

test('printBoundedBatch：默认回调保持逐份调用兼容既有单测与非 Windows 平台', async () => {
  const calls = []
  await printBoundedBatch({ printerName: 'Zebra', content: '^XA^XZ', copies: 3 }, async (opts) => {
    calls.push({ ...opts })
  })
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map((c) => c.content), ['^XA^XZ', '^XA^XZ', '^XA^XZ'])
})

test('Windows ZPL 脚本与桌面主进程契约：-Copies 批打、窗口状态持久化与定期更新检查', () => {
  const ps1 = fs.readFileSync(path.join(ROOT, 'desktop/lib/print-zpl-raw.ps1'), 'utf8')
  assert.match(ps1, /\[int\]\$Copies\s*=\s*1/, 'print-zpl-raw.ps1 必须声明 -Copies 参数')
  assert.match(ps1, /for\s*\(\$\w+\s*=\s*0;\s*\$\w+\s*-lt\s*\$Copies/, 'print-zpl-raw.ps1 应在单进程内循环发送多份')

  const mainJs = fs.readFileSync(path.join(ROOT, 'desktop/main.js'), 'utf8')
  assert.match(mainJs, /window-state\.json/, 'desktop/main.js 应持久化窗口尺寸/位置状态')
  assert.match(mainJs, /PACKAGED_UPDATE_CHECK_INTERVAL_MS/, 'desktop/main.js 应包含定期更新检查间隔')
  assert.match(mainJs, /screen\.getDisplayMatching/, 'desktop/main.js 恢复坐标前应校验屏幕可见工作区')
})

test('商品导入模板列数与 importBudget 预算严格一致（13 列）', async () => {
  assert.equal(ENTITIES.products.columns, 13)
  const importService = require('../backend/src/modules/import/import.service')
  const tpl = await importService.buildProductTemplate()
  const rows = await parseBudgetedRows(Buffer.from(tpl.buffer), { entity: 'products' })
  assert.equal(rows.length, 2)
  assert.equal(rows[0].length, 13)
  assert.deepEqual(rows[0].slice(10), ['商品分类', '供应商', '条码'])
})

test('采购、销售改单与凭证分录使用判空后的批量 VALUES ? 写入', () => {
  const purchaseSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/purchase/purchase.service.js'), 'utf8')
  const saleSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.service.js'), 'utf8')
  const voucherSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/accounting/voucher-engine.js'), 'utf8')

  assert.match(purchaseSrc, /INSERT INTO purchase_order_items \([^)]+\) VALUES \?/)
  assert.match(saleSrc, /INSERT INTO sale_order_items \([^)]+\) VALUES \?/)
  assert.match(voucherSrc, /INSERT INTO acct_voucher_entries[\s\S]*VALUES \?/)
})

test('导出路由已补齐 /products、/stockcheck 与 /warehouse-tasks 且带准确权限', () => {
  const routesSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/export/export.routes.js'), 'utf8')
  assert.match(routesSrc, /router\.get\('\/products',\s*requirePermission\(PERMISSIONS\.PRODUCT_VIEW\)/)
  assert.match(routesSrc, /router\.get\('\/stockcheck',\s*requirePermission\(PERMISSIONS\.STOCKCHECK_VIEW\)/)
  assert.match(routesSrc, /router\.get\('\/warehouse-tasks',\s*requirePermission\(PERMISSIONS\.WAREHOUSE_TASK_VIEW\)/)
})
