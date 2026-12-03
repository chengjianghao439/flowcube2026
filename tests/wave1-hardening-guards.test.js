'use strict'
// Wave 1 系统体检止血与速赢专项契约与行为回归测试
process.env.NODE_ENV = process.env.NODE_ENV || 'test'
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-wave1-hardening-32c'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')

function loadModuleInVm(relPath, stubs = {}) {
  const absPath = path.join(ROOT, relPath)
  const code = fs.readFileSync(absPath, 'utf8')
  const mod = { exports: {} }
  const customRequire = id => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id]
    return require(require.resolve(id, { paths: [path.dirname(absPath)] }))
  }
  const fn = vm.runInNewContext(
    `(function(require, module, exports, __filename, __dirname){${code}\n})`,
    {
      console, setTimeout, clearTimeout, Buffer, process, URL, URLSearchParams,
      Date, Math, JSON, Set, Map, Promise, Number, String, Array, Object, Error, RegExp, Boolean, BigInt,
    },
    { filename: absPath },
  )
  fn(customRequire, mod, mod.exports, absPath, path.dirname(absPath))
  return mod.exports
}

test('Wave1 P0-1: Logo 上传禁用 SVG（防存储型 XSS），且 getLogoImage 强制返回 sandbox CSP 与 nosniff', async () => {
  const routesSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/settings/settings.routes.js'), 'utf8')
  assert.doesNotMatch(routesSrc, /image\/svg\+xml/, 'settings.routes.js 禁止允许 image/svg+xml 上传')

  const headers = {}
  let sentBody = null
  const ctrl = loadModuleInVm('backend/src/modules/settings/settings.controller.js', {
    './settings.service': {
      async getLogoImage() {
        return `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')}`
      },
      async updateLogo() { throw new Error('should not update invalid svg') },
      async getLogo() { return { url: '/api/settings/logo/image?v=1', updatedAt: '1' } },
    },
  })

  // 1) 直接伪造 image/svg+xml 到 uploadLogo 也必须被 magic bytes 校验拦截
  let uploadErr = null
  await ctrl.uploadLogo(
    { file: { mimetype: 'image/svg+xml', buffer: Buffer.from('<svg/onload=alert(1)>') } },
    {},
    err => { uploadErr = err },
  )
  assert.ok(uploadErr, 'SVG 上传必须被拒绝')
  assert.equal(uploadErr.code, 'LOGO_MAGIC_BYTES_MISMATCH')

  // 2) getLogoImage 响应头必须带 sandbox CSP 和 nosniff（兜底历史存量）
  await ctrl.getLogoImage(
    {},
    {
      set(k, v) { headers[k.toLowerCase()] = v },
      send(b) { sentBody = b; return this },
      status() { return this },
      json() { return this },
    },
    err => { throw err },
  )
  assert.ok(Buffer.isBuffer(sentBody))
  assert.equal(headers['content-security-policy'], "default-src 'none'; sandbox")
  assert.equal(headers['x-content-type-options'], 'nosniff')
})

test('Wave1 P0-2: voidCompletedPackage 严格先锁 warehouse_tasks 再锁 packages，createPackage 不再写入全局共享 TMP 条码', async () => {
  const { WT_STATUS } = require('../backend/src/constants/warehouseTaskStatus')
  const insertedBarcodes = []
  let nextPkgId = 100
  const mockConn = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async query(sql, params = []) {
      if (sql.includes('FROM warehouse_tasks')) {
        return [[{ id: 10, status: WT_STATUS.PACKING, warehouse_id: 1, cancel_requested_at: null }]]
      }
      if (sql.includes('INSERT INTO packages (barcode, warehouse_task_id, remark)')) {
        insertedBarcodes.push(params[0])
        return [{ insertId: ++nextPkgId }]
      }
      if (sql.includes('UPDATE packages SET barcode=?')) return [{ affectedRows: 1 }]
      return [[]]
    },
  }

  const pkgSvc = loadModuleInVm('backend/src/modules/packages/packages.service.js', {
    '../../config/db': { pool: { getConnection: async () => mockConn, query: mockConn.query } },
    '../print-jobs/print-jobs.service': {},
    '../logistics/logistics.service': {},
  })

  // 1) createPackage 两次调用均不得使用 'TMP'，且临时条码彼此唯一、长度 ≤ 20
  await pkgSvc.createPackage(10, '', [1], 1, { userId: 1 })
  await pkgSvc.createPackage(10, '', [1], 1, { userId: 1 })
  assert.equal(insertedBarcodes.length, 2)
  assert.notEqual(insertedBarcodes[0], 'TMP')
  assert.notEqual(insertedBarcodes[1], 'TMP')
  assert.notEqual(insertedBarcodes[0], insertedBarcodes[1])
  assert.ok(insertedBarcodes[0].length <= 20)

  // 2) voidCompletedPackage 必须先对 warehouse_tasks 加 FOR UPDATE，再对 packages 加 FOR UPDATE
  const lockOrder = []
  const voidConn = {
    async query(sql) {
      if (/FROM\s+warehouse_tasks\b.*FOR\s+UPDATE/i.test(sql)) {
        lockOrder.push('warehouse_tasks')
        return [[{ id: 10, status: 4 }]]
      }
      if (/FROM\s+packages\b.*FOR\s+UPDATE/i.test(sql)) {
        lockOrder.push('packages')
        return [[{ id: 55, status: 2, warehouse_task_id: 10, barcode: 'L000055' }]]
      }
      if (/SELECT\s+warehouse_task_id\s+FROM\s+packages/i.test(sql)) {
        return [[{ warehouse_task_id: 10 }]]
      }
      if (/FROM\s+package_items/i.test(sql)) return [[]]
      return [{ affectedRows: 1 }]
    },
  }
  await pkgSvc.voidCompletedPackage(voidConn, 55, { operator: { userId: 1, realName: '测试' } })
  assert.deepEqual(lockOrder, ['warehouse_tasks', 'packages'], '必须先锁 warehouse_tasks 再锁 packages 防止 AB-BA 死锁')
})

test('Wave1 P1: session-store.mysql.js getAuditSummary 按最新样本排序计算 P95，不再按 duration_ms ASC 截断慢尾', async () => {
  const capturedSqls = []
  const sampleDurations = Array.from({ length: 100 }, (_, i) => ({ duration_ms: i < 5 ? 9000 : 100 }))
  const mockPool = {
    async query(sql) {
      capturedSqls.push(sql)
      if (sql.includes('COUNT(*) AS total_calls')) {
        return [[{ total_calls: 5000, ok_calls: 4990, denied_calls: 5, error_calls: 5, avg_ms: 545 }]]
      }
      if (sql.includes('SELECT duration_ms FROM ai_tool_audit_logs')) {
        return [sampleDurations]
      }
      if (sql.includes('FROM ai_sessions')) {
        return [[{ total_sessions: 10, total_input_tokens: 1000, total_output_tokens: 500 }]]
      }
      return [[]]
    },
  }
  const { createMysqlSessionStore } = loadModuleInVm('backend/src/modules/assistant/session-store.mysql.js', {
    '../../config/db': { pool: mockPool },
  })
  const store = createMysqlSessionStore(mockPool)
  const summary = await store.getAuditSummary({ days: 7 })
  const durSql = capturedSqls.find(s => s.includes('SELECT duration_ms FROM ai_tool_audit_logs')) || ''
  assert.match(durSql, /ORDER\s+BY\s+id\s+DESC\s+LIMIT\s+2000/i)
  assert.doesNotMatch(durSql, /ORDER\s+BY\s+duration_ms\s+ASC/i)
  assert.equal(summary.p95DurationMs, 9000, '升序排序后 95 分位应反映真实慢尾')
})

test('Wave1 P0-7: docker/nginx.conf /api/ 显式配置 >=20m client_max_body_size 防止 1m 默认值误杀上传', () => {
  const nginxConf = fs.readFileSync(path.join(ROOT, 'docker/nginx.conf'), 'utf8')
  function assertApiBodySize(conf) {
    const apiBlock = conf.match(/location\s+\/api\/\s*\{([\s\S]*?)\}/)
    assert.ok(apiBlock, '缺少 location /api/ 块')
    const sizeMatch = apiBlock[1].match(/client_max_body_size\s+(\d+)([mMkK]?)\s*;/)
    assert.ok(sizeMatch, 'location /api/ 必须显式配置 client_max_body_size')
    const mb = sizeMatch[2].toLowerCase() === 'm' ? Number(sizeMatch[1]) : Number(sizeMatch[1]) / 1024
    assert.ok(mb >= 20, `location /api/ client_max_body_size 必须 >= 20m 以覆盖知识库/导入上传，实际 ${sizeMatch[0]}`)
  }
  assertApiBodySize(nginxConf)
  assert.throws(() => assertApiBodySize(nginxConf.replace(/client_max_body_size[^;]+;/, '')))
})

test('Wave1 P0-8/P0-9: 前端依赖版本对齐且 PDA 排除 plugin-legacy、未用 polyfill 与 4.4MB 桌面字体', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/package.json'), 'utf8'))
  assert.match(pkg.dependencies['react-is'] || '', /^\^?18\./, 'react-is 必须与 react@18 主版本一致')
  assert.equal(pkg.dependencies['@capacitor/cli'], undefined, '@capacitor/cli 应位于 devDependencies')
  assert.match(pkg.devDependencies['@capacitor/cli'] || '', /^\^?8\./, '@capacitor/cli 必须与 @capacitor/core@8 主版本一致')
  assert.equal(pkg.dependencies['core-js'], undefined)
  assert.equal(pkg.dependencies['regenerator-runtime'], undefined)
  assert.equal(pkg.devDependencies['@vitejs/plugin-legacy'], undefined)

  const viteConfig = fs.readFileSync(path.join(ROOT, 'frontend/vite.config.ts'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  assert.doesNotMatch(viteConfig, /@vitejs\/plugin-legacy/)

  const indexCss = fs.readFileSync(path.join(ROOT, 'frontend/src/index.css'), 'utf8')
  assert.doesNotMatch(indexCss, /styles\/fonts\.css/, 'index.css 不得无条件引入 fonts.css 导致 4.4MB 字体打入 PDA APK')
  const desktopRouter = fs.readFileSync(path.join(ROOT, 'frontend/src/router/index.tsx'), 'utf8')
  assert.match(desktopRouter, /styles\/fonts\.css/, '桌面端 router/index.tsx 必须继续加载 fonts.css')

  const mainTsx = fs.readFileSync(path.join(ROOT, 'frontend/src/main.tsx'), 'utf8')
  assert.doesNotMatch(mainTsx, /replayIntegration\s*\(/, '未配置采样率时不得打包 Sentry.replayIntegration')
})

test('Wave2: 后端 1024m 内存护栏、异步 bcrypt、导出与知识库并发闸门、Loki 有界批推契约', () => {
  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8')
  assert.match(compose, /NODE_OPTIONS:.*--max-old-space-size=640/)

  const pdaDevicesSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/pda-devices/pda-devices.service.js'), 'utf8')
  assert.doesNotMatch(pdaDevicesSrc, /bcrypt\.hashSync/)

  const kbParser = require('../backend/src/modules/knowledge/knowledge.parser')
  assert.equal(kbParser.ALLOWED_EXTS.has('xls'), false, 'ExcelJS 不支持二进制 .xls，必须禁用')
  assert.equal(kbParser.ALLOWED_EXTS.has('xlsx'), true)

  const kbRoutes = fs.readFileSync(path.join(ROOT, 'backend/src/modules/knowledge/knowledge.routes.js'), 'utf8')
  assert.match(kbRoutes, /knowledgeParseAdmission/)

  const exportRoutes = fs.readFileSync(path.join(ROOT, 'backend/src/modules/export/export.routes.js'), 'utf8')
  assert.match(exportRoutes, /exportAdmission/)
  const exportSvc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/export/export.service.js'), 'utf8')
  assert.match(exportSvc, /ORDER BY w\.name,p\.code\s+LIMIT \?/)

  const loggerSrc = fs.readFileSync(path.join(ROOT, 'backend/src/utils/logger.js'), 'utf8')
  assert.match(loggerSrc, /LOKI_MAX_QUEUE/)
  assert.match(loggerSrc, /LOKI_BATCH_SIZE/)
})

test('Wave2: runtimeLifecycle.onDrain 在 beginDrain 时立即触发，SSE 排空不挂死', () => {
  const { createRuntimeLifecycle } = require('../backend/src/utils/runtimeLifecycle')
  const lc = createRuntimeLifecycle()
  let fired = 0
  const unsub = lc.onDrain(() => { fired += 1 })
  let skipped = 0
  const unsub2 = lc.onDrain(() => { skipped += 1 })
  unsub2()
  lc.beginDrain()
  assert.equal(fired, 1)
  assert.equal(skipped, 0)
  // 再次 beginDrain 不重复触发已消费监听器
  lc.beginDrain()
  assert.equal(fired, 1)
  unsub()

  const ctrlSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/assistant/assistant.controller.js'), 'utf8')
  assert.match(ctrlSrc, /lifecycle\.onDrain/)
})

test('Wave2: print-jobs 事务内解析打印机与模板全面透传 conn，零嵌套 pool.query 调用', async () => {
  let poolTouched = false
  const forbiddenPool = {
    async query() {
      poolTouched = true
      throw new Error('事务内禁止回退到 pool.query 防止连接池自锁')
    },
  }
  const connQueries = []
  const mockConn = {
    async query(sql) {
      connQueries.push(sql)
      if (sql.includes('FROM printer_bindings')) return [[{ printer_id: 7, warehouse_id: 1 }]]
      if (sql.includes('FROM printer_health_stats')) return [[]]
      if (sql.includes('FROM print_clients')) return [[{ id: 7, last_seen: new Date() }]]
      if (sql.includes('FROM print_jobs')) return [[]]
      if (sql.includes('FROM printers WHERE status = 1 AND id IN')) return [[{ id: 7 }]]
      if (sql.includes('FROM print_templates')) return [[{ layout_json: { format: 'zpl', body: '^XA^FO10,10^FD{{code}}^FS^XZ' }, paper_size: 'thermal80' }]]
      return [[]]
    },
  }

  const healthMod = loadModuleInVm('backend/src/modules/print-jobs/printer-health.js', {
    '../../config/db': { pool: forbiddenPool },
  })
  const dispatchMod = loadModuleInVm('backend/src/modules/print-jobs/print-dispatch.js', {
    '../../config/db': { pool: forbiddenPool },
    './printer-health': healthMod,
  })
  const tplMod = loadModuleInVm('backend/src/modules/print-jobs/labelZplTemplate.js', {
    '../../config/db': { pool: forbiddenPool },
  })

  const resolved = await dispatchMod.resolvePrinterForJob({ warehouseId: 1, jobType: 'container_label', contentType: 'zpl', conn: mockConn })
  assert.equal(resolved.printerId, 7)
  const zpl = await tplMod.getLabelZplFromDefaultTemplate(6, { code: 'I000001' }, mockConn)
  assert.match(zpl, /I000001/)
  assert.equal(poolTouched, false)
  assert.ok(connQueries.length >= 5)
})

test('Wave2: oplogs.findAll 空 keyword 不拼 LIKE 也不拼 %undefined%，packages.getByBarcode 与 reports.query 消除全表扫描反模式', async () => {
  const oplogSqls = []
  const oplogsSvc = loadModuleInVm('backend/src/modules/oplogs/oplogs.service.js', {
    '../../config/db': {
      pool: {
        async query(sql, params) {
          oplogSqls.push({ sql, params })
          if (sql.includes('COUNT(*)')) return [[{ total: 0 }]]
          return [[]]
        },
      },
    },
  })
  await oplogsSvc.findAll({ page: 1, pageSize: 20 })
  assert.ok(oplogSqls.every(q => !q.sql.includes('LIKE') && !JSON.stringify(q.params).includes('undefined')))

  const pkgSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/packages/packages.service.js'), 'utf8')
  assert.match(pkgSrc, /WHERE ref_type = 'package' AND ref_id IN \(\$\{allPkgIds/)

  const reportsSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/reports/reports.query.js'), 'utf8')
  assert.doesNotMatch(reportsSrc, /TIMESTAMPDIFF\(MINUTE,\s*j\.updated_at,\s*NOW\(\)\)/)
  assert.match(reportsSrc, /j\.updated_at <= DATE_SUB\(NOW\(\), INTERVAL \? MINUTE\)/)
})
