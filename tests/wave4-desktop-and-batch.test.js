'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { printBoundedBatch } = require('../desktop/lib/printBudget')
const {
  resolveMinimumWindowSize,
  clampWindowState,
  computeWorkAreaOverflow,
} = require('../desktop/lib/windowState')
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
  assert.match(
    mainJs,
    /win\.once\('ready-to-show',[\s\S]{0,240}win\.show\(\)[\s\S]{0,120}if \(savedState\.isMaximized\)[\s\S]{0,80}win\.maximize\(\)/,
    'ready-to-show 应先 show 再按需 maximize，避免 Windows 隐藏窗口最大化算错任务栏工作区',
  )
  assert.match(mainJs, /flowcube:workarea-inset/, 'desktop/main.js 应向渲染层同步 Windows 最大化工作区安全内边距')
  assert.match(mainJs, /flowcube:set-theme/, 'desktop/main.js 应接收渲染层主题偏好并同步 nativeTheme')
  assert.match(mainJs, /backgroundColor:\s*resolveWindowBackgroundColor\(\)/, 'BrowserWindow 应按当前主题设置初始背景色防白闪')
})

test('windowState：首次启动与小屏缩放均按 workArea 钳制尺寸与最小高度，不顶穿任务栏', () => {
  // 1920x1080 @ 150%（常见 Windows 笔记本）：workArea 高度约 672px，默认 800px 必须收进 workArea
  const laptop150 = {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 672 } }),
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 672 } }),
  }
  const initial = clampWindowState(null, laptop150)
  assert.equal(initial.width, 1280)
  assert.equal(initial.height, 672)
  assert.equal(initial.x, 0)
  assert.equal(initial.y, 0)
  assert.equal(initial.minHeight, 640)

  // 1366x768 @ 125% 或 1920x1080 @ 175%：workArea 高度 574px < 640px，minHeight 也必须压到 574px
  const compactScreen = {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1093, height: 574 } }),
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1093, height: 574 } }),
  }
  const compact = clampWindowState({ x: 50, y: 120, width: 1200, height: 760, isMaximized: true }, compactScreen)
  assert.equal(compact.minHeight, 574)
  assert.equal(compact.height, 574)
  assert.equal(compact.width, 1093)
  assert.equal(compact.y, 0)
  assert.equal(compact.isMaximized, true)
  assert.deepEqual(resolveMinimumWindowSize({ x: 0, y: 0, width: 800, height: 560 }), { minWidth: 800, minHeight: 560 })
})

test('windowState：computeWorkAreaOverflow 精确识别任务栏遮挡并忽略 2px 内 DPI 舍入误差', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 }
  // 正常原生最大化（客户区底部正好贴齐 1040）
  assert.deepEqual(
    computeWorkAreaOverflow({ x: 0, y: 31, width: 1920, height: 1009 }, workArea),
    { top: 0, right: 0, bottom: 0, left: 0 },
  )
  // 2px 以内的分数 DPI 误差忽略
  assert.deepEqual(
    computeWorkAreaOverflow({ x: 0, y: 31, width: 1920, height: 1011 }, workArea),
    { top: 0, right: 0, bottom: 0, left: 0 },
  )
  // 最大化后底部伸进 40px 任务栏区域
  assert.deepEqual(
    computeWorkAreaOverflow({ x: 0, y: 31, width: 1920, height: 1049 }, workArea),
    { top: 0, right: 0, bottom: 40, left: 0 },
  )
  // 任务栏停靠左侧 60px 时左侧溢出
  assert.deepEqual(
    computeWorkAreaOverflow({ x: 0, y: 31, width: 1920, height: 1049 }, { x: 60, y: 0, width: 1860, height: 1080 }),
    { top: 0, right: 0, bottom: 0, left: 60 },
  )
  // 跨屏过渡态（溢出 >= 半屏）不误缩
  assert.deepEqual(
    computeWorkAreaOverflow({ x: 0, y: 0, width: 1920, height: 1800 }, workArea),
    { top: 0, right: 0, bottom: 0, left: 0 },
  )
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
