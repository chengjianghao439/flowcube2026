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

function loadModuleInVm(relPath, stubs = {}, extraGlobals = {}) {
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
      ...extraGlobals,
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
  assert.throws(() => assertApiBodySize(nginxConf.replace(/client_max_body_size[^;]+;/g, '')))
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

  const mainTsx = fs.readFileSync(path.join(ROOT, 'frontend/src/main.tsx'), 'utf8')
  assert.match(mainTsx, /VITE_CAPACITOR === '1' \? Promise\.resolve\(\) : import\('\.\/styles\/fonts\.css'\)/, '桌面/网页端入口 main.tsx 必须按非 Capacitor 条件加载 fonts.css')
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
      if (sql.includes('FROM printer_bindings')) return [[{ printer_id: 7, warehouse_id: 1, status: 1, online: 1 }, { printer_id: 8, warehouse_id: 1, status: 1, online: 1 }]]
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
  for (const table of ['printer_bindings', 'print_clients', 'print_jobs', 'printer_health_stats', 'print_templates']) {
    assert.ok(connQueries.some(sql => sql.includes(table)), table)
  }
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
    .replace(/^\s*\/\/[^\n]*$/gm, '')
  const { CURRENT_PACKAGE_LABEL_SQL } = require('../backend/src/modules/packages/package-label')
  assert.match(CURRENT_PACKAGE_LABEL_SQL, /ref_type = 'package'.*job_type = 'package_label'.*package_label_invalidated_at IS NULL/)
  assert.match(pkgSrc, /WHERE \$\{CURRENT_PACKAGE_LABEL_SQL\} AND ref_id IN \(\$\{allPkgIds/)

  const reportsSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/reports/reports.query.js'), 'utf8')
  assert.doesNotMatch(reportsSrc, /TIMESTAMPDIFF\(MINUTE,\s*j\.updated_at,\s*NOW\(\)\)/)
  assert.match(reportsSrc, /j\.updated_at <= DATE_SUB\(NOW\(\), INTERVAL \? MINUTE\)/)
})

test('Wave3: 桌面更新清单免费 Ed25519 离线签名、release-desktop 签发、app-update 透传与 updateCheck 验签', async (t) => {
  const os = require('node:os')
  const crypto = require('node:crypto')
  const { spawnSync } = require('node:child_process')
  const {
    generateManifestKeyPair,
    signManifestPayload,
    verifyManifestSignature,
  } = require('../desktop/lib/manifestSignature')

  const { publicKey, privateKey } = generateManifestKeyPair()
  const { publicKey: otherPublicKey } = generateManifestKeyPair()
  const sha = 'a'.repeat(64)
  const baseManifest = { version: '2.3.4', sha256: sha, filename: 'FlowCube-Setup-2.3.4.exe' }

  const sig = signManifestPayload(baseManifest, privateKey)
  assert.equal(sig.signatureAlg, 'ed25519')
  assert.equal(verifyManifestSignature({ ...baseManifest, ...sig }, publicKey), true)
  // 支持 Base64 编码 PEM（适配 GitHub Secrets 单行存储）
  const pubB64 = Buffer.from(publicKey, 'utf8').toString('base64')
  const privB64 = Buffer.from(privateKey, 'utf8').toString('base64')
  const sigFromB64 = signManifestPayload(baseManifest, privB64)
  assert.equal(verifyManifestSignature({ ...baseManifest, ...sigFromB64 }, pubB64), true)
  // 篡改任一核心字段、换公钥或缺失签名均拒绝
  assert.equal(verifyManifestSignature({ ...baseManifest, version: '2.3.5', ...sig }, publicKey), false)
  assert.equal(verifyManifestSignature({ ...baseManifest, sha256: 'b'.repeat(64), ...sig }, publicKey), false)
  assert.equal(verifyManifestSignature({ ...baseManifest, filename: 'evil.exe', ...sig }, publicKey), false)
  assert.equal(verifyManifestSignature({ ...baseManifest, ...sig }, otherPublicKey), false)
  assert.equal(verifyManifestSignature({ ...baseManifest }, publicKey), false)

  // 端到端验证 scripts/release-desktop.js（1）私钥签发；（2）预签名参数签发（私钥不落生产机）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-wave3-release-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))
  const downloadsRoot = path.join(tmpDir, 'downloads')
  const exePath = path.join(tmpDir, 'FlowCube-Setup-2.3.4.exe')
  fs.writeFileSync(exePath, Buffer.from('wave3-installer-fixture'))
  const exeSha = crypto.createHash('sha256').update(fs.readFileSync(exePath)).digest('hex')
  const sourceSha = '1'.repeat(40)

  const run1 = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts/release-desktop.js'),
    '2.3.4',
    `--artifact=${exePath}`,
    `--source-sha=${sourceSha}`,
    `--sha256=${exeSha}`,
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FLOWCUBE_DOWNLOADS_ROOT: downloadsRoot,
      RELEASE_MANIFEST_ED25519_PRIVATE_KEY: privB64,
    },
  })
  assert.equal(run1.status, 0, run1.stderr + run1.stdout)
  const latest1 = JSON.parse(fs.readFileSync(path.join(downloadsRoot, 'latest.json'), 'utf8'))
  assert.equal(latest1.signatureAlg, 'ed25519')
  assert.equal(verifyManifestSignature({
    version: latest1.version,
    sha256: latest1.sha256,
    filename: 'FlowCube-Setup-2.3.4.exe',
    signature: latest1.signature,
    signatureAlg: latest1.signatureAlg,
  }, publicKey), true)

  // 预签名模式（不传私钥给生产容器）
  const downloadsRoot2 = path.join(tmpDir, 'downloads2')
  const preSig = signManifestPayload({ version: '2.3.4', sha256: exeSha, filename: 'FlowCube-Setup-2.3.4.exe' }, privateKey)
  const run2 = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts/release-desktop.js'),
    '2.3.4',
    `--artifact=${exePath}`,
    `--source-sha=${sourceSha}`,
    `--sha256=${exeSha}`,
    `--signature=${preSig.signature}`,
    '--signature-alg=ed25519',
  ], {
    encoding: 'utf8',
    env: { ...process.env, FLOWCUBE_DOWNLOADS_ROOT: downloadsRoot2, RELEASE_MANIFEST_ED25519_PRIVATE_KEY: '' },
  })
  assert.equal(run2.status, 0, run2.stderr + run2.stdout)
  const latest2 = JSON.parse(fs.readFileSync(path.join(downloadsRoot2, 'latest.json'), 'utf8'))
  assert.equal(latest2.signature, preSig.signature)
  assert.equal(latest2.signatureAlg, 'ed25519')

  // 验证后端 app-update.service.js 原样透传 signature 与 signatureAlg
  const appUpdateSvc = loadModuleInVm('backend/src/modules/app-update/app-update.service.js', {
    '../../config/env': {
      env: {
        APP_UPDATE_USE_GITHUB_DIRECT_URL: false,
        APP_UPDATE_DOWNLOADS_DIR: downloadsRoot,
        APP_UPDATE_MANIFEST_PATH: path.join(downloadsRoot, 'latest.json'),
        APP_PUBLIC_URL: 'https://erp.example.test',
        GITHUB_OWNER: 'o',
        GITHUB_REPO: 'r',
      },
    },
  })
  const served = await appUpdateSvc.getLatestVersion({ get: () => '' })
  assert.equal(served.signature, latest1.signature)
  assert.equal(served.signatureAlg, 'ed25519')

  // 验证 desktop/lib/updateCheck.js：存在内置公钥时严格拦截无签名/篡改清单，合法签名放行
  const resDir = path.join(tmpDir, 'resources')
  fs.mkdirSync(path.join(resDir, 'renderer'), { recursive: true })
  fs.writeFileSync(path.join(resDir, 'renderer', 'update-manifest-pubkey.pem'), publicKey, 'utf8')
  let nextManifest = {
    version: '2.3.4',
    sha256: exeSha,
    filename: 'FlowCube-Setup-2.3.4.exe',
    url: 'https://erp.example.test/versions/v2.3.4/FlowCube-Setup-2.3.4.exe',
    signature: latest1.signature,
    signatureAlg: latest1.signatureAlg,
  }
  const updateMod = loadModuleInVm('desktop/lib/updateCheck.js', {
    electron: {
      net: {
        fetch: async () => Response.json({ success: true, data: nextManifest }),
      },
    },
    semver: {
      valid: v => (/^\d+\.\d+\.\d+$/.test(String(v || '')) ? String(v) : null),
      gt: (a, b) => String(a) !== String(b),
    },
  }, {
    process: { env: {}, resourcesPath: resDir, platform: 'win32', on() {} },
    AbortSignal,
  })
  const okManifest = await updateMod.fetchUpdateManifest('https://erp.example.test')
  assert.equal(okManifest.version, '2.3.4')

  nextManifest = { ...nextManifest, sha256: 'f'.repeat(64) }
  await assert.rejects(
    updateMod.fetchUpdateManifest('https://erp.example.test'),
    /更新清单离线签名校验失败/,
  )
  nextManifest = { version: '2.3.4', sha256: exeSha, filename: 'FlowCube-Setup-2.3.4.exe', url: 'https://erp.example.test/versions/v2.3.4/FlowCube-Setup-2.3.4.exe' }
  await assert.rejects(
    updateMod.fetchUpdateManifest('https://erp.example.test'),
    /更新清单离线签名校验失败/,
  )

  // 缺失内置公钥时也必须 fail-closed 拒绝更新，绝不静默跳过验签
  fs.unlinkSync(path.join(resDir, 'renderer', 'update-manifest-pubkey.pem'))
  nextManifest = {
    version: '2.3.4',
    sha256: exeSha,
    filename: 'FlowCube-Setup-2.3.4.exe',
    url: 'https://erp.example.test/versions/v2.3.4/FlowCube-Setup-2.3.4.exe',
    signature: latest1.signature,
    signatureAlg: latest1.signatureAlg,
  }
  await assert.rejects(
    updateMod.fetchUpdateManifest('https://erp.example.test'),
    /缺少可信更新清单公钥/,
  )
})

test('Wave3: 正式包打印凭据强制 HTTPS，show-message-box 严格校验白名单与边界', () => {
  const os = require('node:os')
  const crypto = require('node:crypto')
  const { createPrintClientIdentity } = require('../desktop/lib/printClientIdentity')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-wave3-print-id-'))
  try {
    const id = createPrintClientIdentity({
      userDataPath: dir,
      safeStorage: { isEncryptionAvailable: () => false },
      hostname: 'test-host',
      requireHttps: true,
    })
    const cred = crypto.randomBytes(32).toString('hex')
    assert.throws(() => id.setCredential('http://plain.example.test', cred), /HTTPS/)
    assert.throws(() => id.getCredential('http://plain.example.test'), /HTTPS/)
    assert.deepEqual(id.setCredential('https://secure.example.test', cred), { persisted: false })
    assert.equal(id.getCredential('https://secure.example.test'), cred)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  const mainSrc = fs.readFileSync(path.join(ROOT, 'desktop/main.js'), 'utf8')
  assert.match(mainSrc, /requireHttps:\s*Boolean\(app\.isPackaged\)/)
  assert.match(mainSrc, /ALLOWED_MESSAGE_BOX_TYPES\s*=\s*new Set\(/)
  assert.match(mainSrc, /\.slice\(0,\s*6\)/)
  assert.match(mainSrc, /clampButtonIndex/)
})

test('Wave3: CI 超时与 npm 缓存、桌面去重构建、低 IO 备份恢复、Caddy zstd 与 .gitignore 守卫', () => {
  const testWf = fs.readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8')
  for (const job of ['static:', 'regression-plastic-box:', 'regression:', 'prelaunch-regression:', 'consistency-audit-20260926:']) {
    const idx = testWf.indexOf(`\n  ${job}`)
    assert.ok(idx >= 0, `test.yml 缺少作业 ${job}`)
    const snippet = testWf.slice(idx, idx + 400)
    assert.match(snippet, /timeout-minutes:\s*\d+/, `test.yml 作业 ${job} 缺少 timeout-minutes`)
  }
  const setupNodeBlocks = testWf.split('uses: actions/setup-node@').slice(1)
  const cachedBlocks = setupNodeBlocks.filter(block => /cache:\s*npm/.test(block.slice(0, 320)))
  assert.ok(cachedBlocks.length >= 14, `期望 test.yml 至少 14 处 setup-node 开启 npm 缓存，实际 ${cachedBlocks.length}`)
  for (const block of setupNodeBlocks) {
    const untilNextJob = block.split(/\n {2}[a-z0-9_-]+:\n/i)[0]
    if (/\bnpm\s+(--prefix\s+\S+\s+)?ci\b/.test(untilNextJob)) {
      assert.match(block.slice(0, 320), /cache:\s*npm/, 'test.yml 中运行 npm ci 的作业必须开启 cache: npm')
    }
  }

  const desktopWf = fs.readFileSync(path.join(ROOT, '.github/workflows/build-desktop.yml'), 'utf8')
  assert.doesNotMatch(desktopWf, /DEBUG —/, 'build-desktop.yml 不应保留调试步骤')
  assert.match(desktopWf, /FLOWCUBE_SKIP_RENDERER_BUILD:\s*'1'/)

  const opsCommon = fs.readFileSync(path.join(ROOT, 'scripts/lib/ops-common.sh'), 'utf8')
  assert.match(opsCommon, /run_low_io\(\)/)
  assert.match(opsCommon, /ionice -c3 nice -n19/)

  const backupSh = fs.readFileSync(path.join(ROOT, 'scripts/backup-db.sh'), 'utf8')
  assert.match(backupSh, /run_low_io gzip/)

  const restoreSh = fs.readFileSync(path.join(ROOT, 'scripts/restore-check.sh'), 'utf8')
  assert.doesNotMatch(restoreSh, /-prestore_check_pw/, 'restore-check.sh 不应在命令行参数暴露密码')
  assert.match(restoreSh, /MYSQL_PWD=restore_check_pw/)
  assert.match(restoreSh, /--innodb-buffer-pool-size=128M/)
  assert.match(restoreSh, /mysql:8\.0@sha256:/)
  assert.match(restoreSh, /run_low_io gunzip/)

  const caddyfile = fs.readFileSync(path.join(ROOT, 'docker/Caddyfile'), 'utf8')
  assert.doesNotMatch(caddyfile, /encode gzip\b/)
  assert.match(caddyfile, /encode zstd gzip/)

  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8')
  assert.match(gitignore, /^output\/$/m)
})

test('Wave4: keygen-desktop-manifest 与 publish-desktop-workflow.sh 离线签名防锁死守卫', (t) => {
  const os = require('node:os')
  const { spawnSync } = require('node:child_process')
  const { generateManifestKeyPair } = require('../desktop/lib/manifestSignature')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-wave4-keygen-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

  // 1) keygen 脚本落盘 0600 私钥、不在输出回显私钥，且 --verify 通过
  const gen = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts/keygen-desktop-manifest.js'),
    `--out-dir=${tmp}`,
  ], { encoding: 'utf8' })
  assert.equal(gen.status, 0, gen.stderr + gen.stdout)
  assert.doesNotMatch(gen.stdout + gen.stderr, /BEGIN PRIVATE KEY/, '私钥绝不能回显到终端日志')
  const privFile = path.join(tmp, 'desktop-manifest-ed25519.pem')
  const pubFile = path.join(tmp, 'desktop-manifest-ed25519.pub.pem')
  assert.equal(fs.statSync(privFile).mode & 0o777, 0o600)
  const ver = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts/keygen-desktop-manifest.js'),
    `--out-dir=${tmp}`,
    '--verify',
  ], { encoding: 'utf8' })
  assert.equal(ver.status, 0, ver.stderr + ver.stdout)

  // 2) publish-desktop-workflow.sh：启用公钥却缺私钥时必须直接拒绝（防发未签名清单锁死自动更新）
  const baseEnv = {
    ...process.env,
    RELEASE_VERSION: '1.2.3',
    RELEASE_TAG: 'v1.2.3',
    TARGET_SHA: 'a'.repeat(40),
    DESKTOP_ARTIFACT: 'fixture.exe',
    DESKTOP_ARTIFACT_SHA: 'b'.repeat(64),
    SERVER_HOST: 'fixture.invalid',
    SERVER_USER: 'fixture',
    SERVER_SSH_PORT: '22',
    SERVER_DOWNLOADS_PATH: '/isolated/downloads',
    RUNNER_TEMP: tmp,
    FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY: fs.readFileSync(pubFile, 'utf8'),
    RELEASE_MANIFEST_ED25519_PRIVATE_KEY: '',
  }
  const locked = spawnSync('bash', [path.join(ROOT, 'scripts/publish-desktop-workflow.sh')], {
    cwd: tmp,
    encoding: 'utf8',
    env: baseEnv,
  })
  assert.notEqual(locked.status, 0)
  assert.match(locked.stderr, /缺少 RELEASE_MANIFEST_ED25519_PRIVATE_KEY/)

  // 3) 私钥与公钥不匹配时必须在接触服务器前直接拒绝
  const other = generateManifestKeyPair()
  const mismatched = spawnSync('bash', [path.join(ROOT, 'scripts/publish-desktop-workflow.sh')], {
    cwd: tmp,
    encoding: 'utf8',
    env: { ...baseEnv, RELEASE_MANIFEST_ED25519_PRIVATE_KEY: other.privateKey },
  })
  assert.notEqual(mismatched.status, 0)
  assert.match(mismatched.stderr, /不匹配/)

  // 4) build-desktop.yml 仅向 build/publish 注入公钥 Variable，仅向 publish 注入私钥 Secret
  const desktopWf = fs.readFileSync(path.join(ROOT, '.github/workflows/build-desktop.yml'), 'utf8')
  assert.match(desktopWf, /FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY:\s*\$\{\{\s*vars\.FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY\s*\}\}/)
  assert.match(desktopWf, /RELEASE_MANIFEST_ED25519_PRIVATE_KEY:\s*\$\{\{\s*secrets\.RELEASE_MANIFEST_ED25519_PRIVATE_KEY\s*\}\}/)
})

test('Wave4: 后端与前端超大核心文件拆分边界与完整导出契约', () => {
  const exportSvc = require('../backend/src/modules/export/export.service')
  const expectedExportKeys = [
    'getPurchaseExportPayload', 'getSaleExportPayload', 'getSaleTradeExportPayload',
    'getPurchaseTradeExportPayload', 'getPurchasePriceTrendExportPayload', 'getReconciliationExportPayload',
    'getPaymentsExportPayload', 'getPaymentReceiptsExportPayload', 'getStatementsExportPayload',
    'getStatementDetailExportPayload', 'getInboundTasksExportPayload', 'getStockExportPayload',
    'getInventoryLogsExportPayload', 'getTransferExportPayload', 'getPurchaseReturnsExportPayload',
    'getSaleReturnsExportPayload', 'getWaybillsExportPayload',
    'getExpenseClaimsExportPayload', 'getFinanceAccountsExportPayload', 'getFinanceTransactionsExportPayload',
    'getDisposalsExportPayload', 'getAbcExportPayload', 'getCreditOverridesExportPayload',
    'getPickingWavesExportPayload', 'getUsersExportPayload', 'getOplogsExportPayload',
    'getCarriersExportPayload', 'getPlasticBoxesExportPayload', 'getLocationsExportPayload',
    'getRacksExportPayload', 'getSortingBinsExportPayload', 'getSuppliersExportPayload',
    'getCustomersExportPayload', 'getProfitAnalysisExportPayload', 'getProductsExportPayload',
    'getStockcheckExportPayload', 'getWarehouseTasksExportPayload', 'costBasisText', 'getAgingExportPayload',
  ]
  for (const key of expectedExportKeys) {
    assert.equal(typeof exportSvc[key], 'function', `export.service 缺失导出函数 ${key}`)
  }
  assert.equal(exportSvc.costBasisText({ costBasis: 'snapshot' }), '出库时记录的成本')
  assert.equal(exportSvc.costBasisText({}), '成本来源待核实')

  const lineCount = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').length
  assert.ok(lineCount('backend/src/modules/export/export.service.js') < 1000, 'export.service.js 应保持拆分后的精简规模')
  assert.ok(lineCount('backend/src/modules/reports/reports.query.js') < 900, 'reports.query.js 应保持拆分后的精简规模')
  assert.ok(lineCount('frontend/src/pages/knowledge/index.tsx') < 1000, 'knowledge/index.tsx 应保持拆分后的精简规模')
  assert.ok(lineCount('frontend/src/pages/pda/pack.tsx') < 1000, 'pda/pack.tsx 应保持拆分后的精简规模')
})

test('FuncAudit-P0: 收货严格禁止超收、拣货收口放行拣货权、发票税率保四位、反馈审核防重与单账套隔离守卫', () => {
  // 1) 删除超收功能：后端 400 OVER_RECEIVE_NOT_ALLOWED，不再存在 confirmOverReceive 或 PdaOverReceiveDialog
  const inboundCmd = fs.readFileSync(path.join(ROOT, 'backend/src/modules/inbound-tasks/inbound-tasks.command.js'), 'utf8')
  assert.match(inboundCmd, /OVER_RECEIVE_NOT_ALLOWED/)
  assert.doesNotMatch(inboundCmd, /OVER_RECEIVE_CONFIRM_REQUIRED/)
  assert.doesNotMatch(inboundCmd, /confirmOverReceive/)
  assert.equal(
    fs.existsSync(path.join(ROOT, 'frontend/src/components/pda/PdaOverReceiveDialog.tsx')),
    false,
    '超收确认弹窗组件 PdaOverReceiveDialog.tsx 应已删除',
  )

  // 2) PDA 出库确认必须逐箱核对，不得扫一箱即自动 ship
  const shipPage = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/pda/ship.tsx'), 'utf8')
  assert.match(shipPage, /verifiedBarcodes/)
  assert.match(shipPage, /allBoxesVerified/)
  assert.doesNotMatch(shipPage, /扫描有效条码将立即确认本任务出库/)

  // 3) 拣货收口由拣货岗位在已绑仓的 PDA 提交，复核权限不能代替拣货权限。
  const wtRoutes = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.routes.js'), 'utf8')
  assert.match(wtRoutes.replace(/^[ \t]*\/\/.*$/gm, ''), /router\.put\('\/:id\/ready',\s*requirePdaExecution\(PERMISSIONS\.WAREHOUSE_TASK_PICK\),\s*pdaOnly,\s*pdaSessionRequired\(\),\s*ctrl\.readyToShip\)/)

  // 4) 发票税率使用 round4 保留 DECIMAL(6,4) 精度
  const invoiceSvc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/accounting/accounting.invoice.service.js'), 'utf8')
  assert.match(invoiceSvc, /round4\(d\.taxRate\)/)
  assert.match(invoiceSvc, /round4\(d\.taxRate \?\? cur\.taxRate\)/)

  // 5) 反馈审核防重 + 知识管理员免 ASSISTANT_USE 阻断 + 分类 inherited 仅认祖先
  const feedbackSvc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/assistant/memory-feedback.service.js'), 'utf8')
  assert.match(feedbackSvc, /FEEDBACK_ALREADY_REVIEWED/)
  const kbSvc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/knowledge/knowledge.service.js'), 'utf8')
  assert.match(kbSvc, /ancestorIdSet/)
  const assistantRoutes = fs.readFileSync(path.join(ROOT, 'backend/src/modules/assistant/assistant.routes.js'), 'utf8')
  assert.match(assistantRoutes, /requireAnyPermission\(\[PERMISSIONS\.ASSISTANT_USE,\s*PERMISSIONS\.KNOWLEDGE_MANAGE\]\)/)

  // 6) 单账套隔离覆盖 HR 与跨期补录 + 打印模板默认入口
  const companyScope = fs.readFileSync(path.join(ROOT, 'frontend/src/lib/companyScope.ts'), 'utf8')
  for (const key of ['hr-employees', 'hr-payrolls', 'hr-payroll-detail', 'acct-backfills']) {
    assert.ok(companyScope.includes(`'${key}'`), `companyScope.ts 应包含 ${key}`)
  }
  const keepAlive = fs.readFileSync(path.join(ROOT, 'frontend/src/components/layout/KeepAliveOutlet.tsx'), 'utf8')
  assert.match(keepAlive, /startsWith\('\/hr\/'\)/)
  const tplApi = fs.readFileSync(path.join(ROOT, 'frontend/src/api/print-templates.ts'), 'utf8')
  assert.match(tplApi, /setDefaultPrintTemplateApi/)
})

test('Stage2-PR-A: 观测日志按天过滤、知识库分页与别名大小写不敏感、截断提醒、桌面打印门控与全员版本入口守卫', () => {
  const sessionStoreSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/assistant/session-store.mysql.js'), 'utf8')
  assert.match(sessionStoreSrc, /listToolAuditLogs\([^)]*days = null/)
  assert.match(sessionStoreSrc, /created_at >= DATE_SUB\(NOW\(\), INTERVAL \? DAY\)/)

  const kbSvc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/knowledge/knowledge.service.js'), 'utf8')
  assert.match(kbSvc, /cleanQueryLower\.includes\(aliasTerm\.toLowerCase\(\)\)/)

  const kbPage = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/knowledge/index.tsx'), 'utf8')
  assert.match(kbPage, /DOCS_PAGE_SIZE/)
  assert.match(kbPage, /上一页/)
  assert.match(kbPage, /下一页/)

  const listSummary = fs.readFileSync(path.join(ROOT, 'frontend/src/components/shared/ListSummary.tsx'), 'utf8')
  assert.match(listSummary, /truncated\?: boolean/)
  assert.match(listSummary, /超过单次加载上限/)

  const printBridge = fs.readFileSync(path.join(ROOT, 'frontend/src/components/desktop/DesktopPrintClientBridge.tsx'), 'utf8')
  assert.match(printBridge, /PERMISSIONS\.PRINT_CLIENT_CONSUME/)
  assert.match(printBridge, /PRINT_CLIENT_REGISTERED_EVENT/)

  const userMenu = fs.readFileSync(path.join(ROOT, 'frontend/src/components/shared/UserMenu.tsx'), 'utf8')
  assert.match(userMenu, /版本与更新/)
  assert.match(userMenu, /openDesktopUpdateCenter/)

  for (const rel of [
    'frontend/src/pages/finance/expenses/index.tsx',
    'frontend/src/pages/transfer/form/index.tsx',
    'frontend/src/pages/stockcheck/index.tsx',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.match(src, /createRequestKeyRef/, `${rel} 应持有稳定的草稿级创建幂等键`)
  }
})

test('Stage2-PR-B: PDA 盲扫上架与待上架清单、库内移库、按商品查库位、调拨服务端多状态过滤与待确认黄条聚合守卫', () => {
  // 1) 后端调拨列表支持多状态（status=2,3）过滤 + PDA 列表传 status: '2,3'
  const transferCtrl = fs.readFileSync(path.join(ROOT, 'backend/src/modules/transfer/transfer.controller.js'), 'utf8')
  assert.match(transferCtrl, /function normalizeStatusParam/)
  const transferSvc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/transfer/transfer.service.js'), 'utf8')
  assert.match(transferSvc, /AND status IN \(\?\)/)
  const pdaTransfer = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/pda/transfer.tsx'), 'utf8')
  assert.match(pdaTransfer, /status:\s*'2,3'/)

  // 2) 后端按商品关键词查库位受 scopeFilter 约束 + 移库拒绝已锁定容器
  const invSvc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/inventory/inventory.service.js'), 'utf8')
  assert.match(invSvc, /async function queryByProductKeyword/)
  assert.match(invSvc, /CONTAINER_LOCKED/)

  // 3) PDA 路由与工作台接入 /pda/move，受 INVENTORY_CONTAINER_MOVE 权限控制
  const pdaRoutes = fs.readFileSync(path.join(ROOT, 'frontend/src/router/pdaRoutes.tsx'), 'utf8')
  assert.match(pdaRoutes, /path="move"[\s\S]*PERMISSIONS\.INVENTORY_CONTAINER_MOVE/)
  const pdaIndex = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/pda/index.tsx'), 'utf8')
  assert.match(pdaIndex, /path:\s*'\/pda\/move'/)

  // 4) PDA 顶部网络状态条聚合拆分待确认记录
  const networkBar = fs.readFileSync(path.join(ROOT, 'frontend/src/components/pda/PdaNetworkBar.tsx'), 'utf8')
  assert.match(networkBar, /usePdaSplitRecovery/)
  assert.match(networkBar, /totalPending/)

  // 5) PDA 复核列表自动轮询与刷新按钮（已统一收口至分拣复核页 SortCheckPanel + sort.tsx） + 打包待装商品进度 + 上架页待上架容器清单
  const pdaCheckPanel = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/pda/SortCheckPanel.tsx'), 'utf8')
  const pdaSort = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/pda/sort.tsx'), 'utf8')
  assert.match(pdaSort, /PdaRefreshButton/)
  assert.match(pdaCheckPanel, /refetchInterval/)
  const pdaPack = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/pda/pack.tsx'), 'utf8')
  assert.match(pdaPack, /PackSkuProgressCard/)
  const pdaPackComponents = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/pda/pack/PackComponents.tsx'), 'utf8')
  assert.match(pdaPackComponents, /待装商品进度/)
  const pdaPutaway = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/pda/putaway.tsx'), 'utf8')
  assert.match(pdaPutaway, /PutawaySelectStep/)
  assert.match(pdaPutaway, /待上架条码清单/)
})

test('Round2-PR1: Excel 公式注入防护与时间规范化、导出零 Date.slice 残留、回执冒号兼容、分拣过滤与 PDA 5 页重试守卫', () => {
  // 1) Excel 公式注入防护与时间规范化真实行为校验
  const { sanitizeExcelCellValue, normalizeExportDateTime } = require('../backend/src/utils/excelExport')
  assert.equal(sanitizeExcelCellValue('=SUM(A1:A2)'), "'=SUM(A1:A2)")
  assert.equal(sanitizeExcelCellValue('+cmd|\' /C calc\'!A0'), "'+cmd|' /C calc'!A0")
  assert.equal(sanitizeExcelCellValue('@SUM(1+1)'), "'@SUM(1+1)")
  assert.equal(sanitizeExcelCellValue('-2+3'), "'-2+3")
  assert.equal(sanitizeExcelCellValue('\t=1+1'), "'\t=1+1")
  assert.equal(sanitizeExcelCellValue('-12.50'), '-12.50')
  assert.equal(sanitizeExcelCellValue('—'), '—')
  assert.equal(sanitizeExcelCellValue('正常客户名称'), '正常客户名称')

  const sampleDate = new Date('2026-12-03T10:20:00.000Z')
  assert.ok(normalizeExportDateTime(sampleDate) instanceof Date, 'Date 对象应保持 Date 交由 fillSheet 转北京时间 Excel 日期')
  assert.ok(normalizeExportDateTime('2026-12-03T10:20:00.000Z') instanceof Date)
  assert.equal(normalizeExportDateTime('2026-12-03 18:20:30'), '2026-12-03 18:20')

  // 2) 全量 export 模块禁止再出现 String(...).slice(0, 16/19) 破坏 Date 对象
  for (const rel of [
    'backend/src/modules/export/export.wms-ops.js',
    'backend/src/modules/export/export.finance-ops.js',
    'backend/src/modules/export/export.service.js',
    'backend/src/modules/export/export.analytics.js',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.doesNotMatch(src, /String\([^)]*\)\.slice\(0,\s*1[69]\)/, `${rel} 不得再对日期字段执行 String(...).slice(0, 16/19)`)
  }

  // 3) operationRequest.js 兼容点号与冒号 scoped action
  const opReqSrc = fs.readFileSync(path.join(ROOT, 'backend/src/utils/operationRequest.js'), 'utf8')
  assert.match(opReqSrc, /\[.:]\(\[1-9]\\d\*\)/)
  assert.match(opReqSrc, /\$\{baseAction\}:%/)

  // 4) sorting-bins.service.js 过滤改单挂起、已分拣完与未配格任务，且条件删除防并发
  const sortSvc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sorting-bins/sorting-bins.service.js'), 'utf8')
  assert.match(sortSvc, /wt\.adjustment_requested_at IS NULL/)
  assert.match(sortSvc, /COALESCE\(wti\.sorted_qty,\s*0\) < IF\(COALESCE\(wti\.picked_qty,\s*0\) > 0, wti\.picked_qty, wti\.required_qty\)/)
  assert.match(sortSvc, /DELETE FROM sorting_bins WHERE id=\? AND status=1 AND current_task_id IS NULL/)

  // 5) PDA 5 个关键页补齐 retryExecutor 与 requestBody 防止 not_found 永久锁死
  for (const rel of [
    'frontend/src/pages/pda/sort.tsx',
    'frontend/src/pages/pda/fill.tsx',
    'frontend/src/pages/pda/split.tsx',
    'frontend/src/pages/pda/transfer-out.tsx',
    'frontend/src/pages/pda/transfer-in.tsx',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.match(src, /retryExecutor:/, `${rel} 应提供 retryExecutor`)
    assert.match(src, /requestBody:/, `${rel} 应持久化 requestBody`)
  }
})

test('Round2-PR2: 调度清理/物流游标/退货上架留痕/权限与通知隔离/知识库切块/12页导出筛选透传守卫', async () => {
  // 1) 知识库解析器：纯标题回退单块 + CSV 分批合并避免每行一块爆炸
  const kbParser = require('../backend/src/modules/knowledge/knowledge.parser')
  const headingOnly = kbParser.chunkMarkdownText('# 仅有一行标题', '默认')
  assert.equal(headingOnly.length, 1)
  assert.match(headingOnly[0].content, /仅有一行标题/)
  const csvRows = ['名称,说明', ...Array.from({ length: 40 }, (_, i) => `商品${i},短说明${i}`)].join('\n')
  const parsedCsv = await kbParser.parseUploadedFile('batch.csv', Buffer.from(csvRows, 'utf8'))
  assert.ok(parsedCsv.chunks.length >= 1 && parsedCsv.chunks.length < 15, 'CSV 应按字符窗口分批合并分块')

  // 2) 站内通知权限隔离：无 payment.view 的仓管账号绝不查询 payment_records 且不返回财务计数
  const notifSqls = []
  const notifSvc = loadModuleInVm('backend/src/modules/notifications/notifications.service.js', {
    '../../config/db': {
      pool: {
        async query(sql) {
          notifSqls.push(sql)
          const alias = sql.match(/COUNT\(\*\) AS (\w+)/)?.[1]
          return alias ? [[{ [alias]: 0 }]] : [[]]
        },
      },
    },
    '../../utils/inboundThresholds': { getInboundClosureThresholds: async () => ({ printTimeoutMinutes: 10, putawayTimeoutHours: 24 }) },
    '../../engine/containerEngine': { CONTAINER_STATUS: { PENDING_PUTAWAY: 4 } },
  })
  const whNotif = await notifSvc.buildNotifications([1], null, { roleId: 3, permissions: ['inventory.view', 'inbound.task.view'] })
  assert.equal(whNotif.counts.unpaidPayable, 0)
  assert.equal(whNotif.counts.overdueReceivable, 0)
  assert.ok(notifSqls.every(s => !s.includes('payment_records')), '无 payment.view 权限不应查询 payment_records')

  // 3) 调度与物流游标守卫
  const schedSrc = fs.readFileSync(path.join(ROOT, 'backend/src/scheduler.js'), 'utf8')
  assert.match(schedSrc, /revoked_at IS NULL AND expires_at < DATE_SUB\(NOW\(\), INTERVAL 7 DAY\)/)
  assert.match(schedSrc, /revoked_at IS NOT NULL AND revoked_at < DATE_SUB\(NOW\(\), INTERVAL 7 DAY\)/)
  assert.match(schedSrc, /PDA_ANOMALY_LOG_TTL_DAYS/)
  assert.match(schedSrc, /lastDriftAlertKey/)
  const logWorkerSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/logistics/logistics.worker.js'), 'utf8')
  assert.match(logWorkerSrc, /lastTrackCursorId/)
  assert.match(logWorkerSrc, /INTERVAL 90 DAY/)

  // 4) 供应链长尾：退货上架写流水、退货取消废打印、改单减量含未封箱、波次只读详情与校验
  const rtSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/return-tasks/return-tasks.service.js'), 'utf8')
  assert.match(rtSrc, /writeInventoryLog/)
  assert.match(rtSrc, /voidPendingPrintJobsForContainers/)
  assert.match(rtSrc, /Number\(row\.status\) !== RT_STATUS\.PENDING_RECEIVE/)
  const adjSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.adjust.js'), 'utf8')
  assert.match(adjSrc, /p\.status IN \(1, 2\)/)
  assert.match(adjSrc, /ADJUST_PACKED_SHORTFALL/)
  const waveSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/picking-waves/picking-waves.service.js'), 'utf8')
  assert.match(waveSrc, /PICKING_WAVE_MEMBER_PROGRESSED/)
  assert.match(waveSrc, /INSERT INTO picking_wave_tasks[\s\S]*VALUES \?/)
  assert.match(waveSrc, /INSERT INTO picking_wave_items[\s\S]*VALUES \?/)

  // 5) 权限分组：PRINT_CLIENT_CONSUME 可分配、ROLE_ASSIGN 不出现在普通角色可分配分组
  const permSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/lib/permission-codes.ts'), 'utf8')
  const groupsBlock = permSrc.slice(permSrc.indexOf('export const PERMISSION_GROUPS'))
  assert.match(groupsBlock, /PERMISSIONS\.PRINT_CLIENT_CONSUME/)
  assert.doesNotMatch(groupsBlock, /PERMISSIONS\.ROLE_ASSIGN/)

  // 6) 12 个前端列表页导出按钮均携带当前筛选参数对象（不再裸调无参 downloadExport）
  for (const [rel, endpoint] of [
    ['frontend/src/pages/disposal/index.tsx', '/export/disposals'],
    ['frontend/src/pages/stockcheck/abc.tsx', '/export/abc'],
    ['frontend/src/pages/racks/index.tsx', '/export/racks'],
    ['frontend/src/pages/credit-overrides/index.tsx', '/export/credit-overrides'],
    ['frontend/src/pages/plastic-boxes/index.tsx', '/export/plastic-boxes'],
    ['frontend/src/pages/sorting-bins/index.tsx', '/export/sorting-bins'],
    ['frontend/src/pages/customers/index.tsx', '/export/customers'],
    ['frontend/src/pages/suppliers/index.tsx', '/export/suppliers'],
    ['frontend/src/pages/carriers/index.tsx', '/export/carriers'],
    ['frontend/src/pages/finance/accounts/index.tsx', '/export/finance-accounts'],
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.doesNotMatch(src, new RegExp(`downloadExport\\('${endpoint.replace(/\//g, '\\/')}'\\)`), `${rel} 导出应透传当前筛选参数`)
  }
})

test('Round2-PR3: 迁移312/对账解锁/0应发社保/PDA与桌面原生守卫', async () => {
  // 1) 迁移 312 回填二级预置科目 parent_id 且不把 6602 置为非叶子
  const mig312 = fs.readFileSync(path.join(ROOT, 'backend/src/database/312_fix_acct_subaccount_parent_id.sql'), 'utf8')
  assert.match(mig312, /'221101',\s*'221102'/)
  assert.match(mig312, /'224101',\s*'224102'/)
  assert.match(mig312, /'660201',\s*'660202',\s*'660203'/)
  assert.doesNotMatch(mig312, /is_leaf\s*=\s*0/i)

  // 2) 对账单 unlock 实时核查核销金额、0 应发工资基数为 0
  const stmtSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/payments/reconciliation-statements.service.js'), 'utf8')
  assert.match(stmtSrc, /SUM\(pr\.paid_amount\)\s*,\s*0\)\s+AS live_settled[\s\S]*?FOR SHARE/)
  const hrSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/hr/hr.service.js'), 'utf8')
  assert.match(hrSrc, /gross <= 0\s*\?\s*0/)

  // 3) PDA 待办与调拨方向隔离、塑料盒硬件返回、桌面打印 UTF-8/GB18030 解码、Android 插件加固
  const todoSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/pda/todo-counts.service.js'), 'utf8')
  assert.match(todoSrc, /cancel_requested_at IS NULL AND adjustment_requested_at IS NULL/)
  assert.match(todoSrc, /\(\(status = 2 \$\{fromScope\.sql\}\) OR \(status = 3 \$\{toScope\.sql\}\)/)
  const plasticSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/pda/plastic-box.tsx'), 'utf8')
  assert.match(plasticSrc.replace(/^[ \t]*\/\/.*$/gm, ''), /<PdaContainerOpsShell\s+scope="loose-box"/)
  const shell = fs.readFileSync(path.join(ROOT, 'frontend/src/components/pda/PdaContainerOpsShell.tsx'), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '')
  assert.match(shell, /window\.addEventListener\('pda:hardware-back', onHardwareBack\)/)
  assert.match(shell, /window\.removeEventListener\('pda:hardware-back', onHardwareBack\)/)
  const ps1Src = fs.readFileSync(path.join(ROOT, 'desktop/lib/print-zpl-raw.ps1'), 'utf8')
  assert.match(ps1Src, /\[Console\]::OutputEncoding\s*=\s*\[System\.Text\.Encoding\]::UTF8/)
  const localPrintSrc = fs.readFileSync(path.join(ROOT, 'desktop/lib/localPrint.js'), 'utf8')
  assert.match(localPrintSrc, /TextDecoder\('gb18030'/)
  const desktopMainSrc = fs.readFileSync(path.join(ROOT, 'desktop/main.js'), 'utf8')
  assert.match(desktopMainSrc, /render-process-gone/)
  assert.match(desktopMainSrc, /before-quit/)
  const scanJava = fs.readFileSync(path.join(ROOT, 'frontend/android/app/src/main/java/com/flowcube/pda/PdaScanBridgePlugin.java'), 'utf8')
  assert.match(scanJava, /enabled = true;\s*if \(!startReceiving\(\)\)/)
  const secJava = fs.readFileSync(path.join(ROOT, 'frontend/android/app/src/main/java/com/flowcube/pda/SecureStoragePlugin.java'), 'utf8')
  assert.match(secJava, /regenerateKey\(\)/)
  const updJava = fs.readFileSync(path.join(ROOT, 'frontend/android/app/src/main/java/com/flowcube/pda/PdaAppUpdatePlugin.java'), 'utf8')
  assert.match(updJava, /public void getStatus\(PluginCall call\)/)
  assert.match(updJava, /public void cancelDownload\(PluginCall call\)/)
})

test('Batch1: operation_requests 过期清理按批循环删除并遵守低 IO 限流与停机排空', async () => {
  const calls = []
  let draining = false
  const batches = [500, 500, 120]
  const opReq = loadModuleInVm('backend/src/utils/operationRequest.js', {
    './runtimeLifecycle': { lifecycle: { isDraining: () => draining, startTask() {} } },
    '../config/db': {
      pool: {
        query: async (_sql, params) => {
          calls.push(params)
          return [{ affectedRows: batches.shift() ?? 0 }]
        },
      },
    },
    './AppError': class AppError extends Error {},
  })
  const deleted = await opReq.cleanupExpiredRequests({ ttlDays: 7, batchSize: 500, maxBatches: 10, pauseMs: 1 })
  assert.equal(deleted, 1120)
  assert.equal(calls.length, 3, '满批时持续循环，不足一批即停止')

  draining = true
  calls.length = 0
  const stopped = await opReq.cleanupExpiredRequests({ ttlDays: 7, batchSize: 500, maxBatches: 10, pauseMs: 1 })
  assert.equal(stopped, 0)
  assert.equal(calls.length, 0)
})

function knowledgeFixture(tags, failChunks = false) {
  const actions = []
  const writes = []
  const existing = {
    id: 5, doc_type: 'business_rule', scope_type: 'global', title: '合成知识',
    raw_markdown: '合成原文', version: 4, is_active: 1, tags_json: tags,
  }
  const conn = {
    beginTransaction: async () => actions.push('begin'),
    commit: async () => actions.push('commit'),
    rollback: async () => actions.push('rollback'),
    release: () => actions.push('release'),
    async query(sql, params) {
      if (/SELECT .* FROM ai_kb_documents .* FOR UPDATE/i.test(sql)) {
        actions.push('lock')
        return [[existing]]
      }
      if (/SELECT id, parse_status FROM ai_kb_documents/.test(sql)) return [[{ id: 5, parse_status: 'ready' }]]
      if (/FROM product_categories/.test(sql)) return [[]]
      if (/^(?:INSERT INTO|UPDATE) ai_kb_(?:documents|aliases)\b/.test(sql)) {
        writes.push({ sql, params: Array.from(params) })
        actions.push('write')
        return [{ insertId: 5, affectedRows: 1 }]
      }
      if (/^DELETE FROM ai_kb_(?:chunks|document_categories)/.test(sql)) return [{ affectedRows: 0 }]
      if (/^INSERT INTO ai_kb_chunks/.test(sql)) {
        if (failChunks) throw new Error('合成切块失败')
        return [{ affectedRows: 1 }]
      }
      assert.fail('知识库夹具收到未预期的语句')
    },
  }
  const svc = loadModuleInVm('backend/src/modules/knowledge/knowledge.service.js', {
    '../../config/db': { pool: { getConnection: async () => conn, query: conn.query } },
  })
  return { svc, actions, writes }
}

test('知识库仅改正文时保留原 JSON 列，显式标签可替换、去重或清空', async () => {
  const special = ['A,B', '含"引号"', 'A\\B', '型材🌱']
  for (const initial of [special, null, [], ['一'], ['123'], ['true'], JSON.stringify(special)]) {
    const { svc, actions, writes } = knowledgeFixture(initial)
    const updated = await svc.updateDocument(5, { rawMarkdown: '合成新内容' }, { id: 13, name: '登记员' })
    assert.equal(updated.version, 5)
    assert.deepEqual(actions, ['begin', 'lock', 'write', 'commit', 'release'])
    const [{ sql, params }] = writes
    assert.deepEqual(params.slice(-4), [null, 13, '登记员', 5])
    assert.match(sql, /tags_json\s*=\s*COALESCE\(CAST\(\? AS JSON\), tags_json\)/i)
  }
  for (const [tags, expected] of [[[], []], [[' 业务 ', '业务', '', ...special], ['业务', ...special]]]) {
    const { svc, writes } = knowledgeFixture(['旧标签'])
    await svc.updateDocument(5, { tags }, { id: 13, name: '登记员' })
    assert.equal(writes[0].params.at(-4), JSON.stringify(expected))
  }
  const { svc, actions } = knowledgeFixture(special, true)
  await assert.rejects(svc.updateDocument(5, { rawMarkdown: '合成新内容' }, { id: 13 }), /合成切块失败/)
  assert.deepEqual(actions, ['begin', 'lock', 'write', 'rollback', 'release'])
})

test('知识库分类导入沿用解析器确认的文件格式，保留原名和各行字节数', async () => {
  const { svc, writes } = knowledgeFixture([])
  const buffer = Buffer.from('大分类,小分类,知识类型,知识标题,知识内容\n,,业务规则,合成规则,甲正文\n,,业务规则,合成二,乙🌱')
  for (const originalname of ['items.csv', 'items.2026.CSV']) {
    const result = await svc.importByCategories({ originalname, buffer }, { id: 7 })
    assert.equal(result.importedCount, 2)
    for (const { params } of writes.slice(-2)) {
      assert.deepEqual(params.slice(4, 6), [originalname, 'csv'])
      assert.equal(params[6], Buffer.byteLength(params[7], 'utf8'))
    }
  }
})

test('知识库使用已认证请求操作人，编辑保留原创建人，上传、导入和别名均有归属', async () => {
  const { getOperatorFromRequest } = require('../backend/src/utils/operator')
  const maker = getOperatorFromRequest({ user: { userId: 7, realName: '合成登记员' } })
  const editor = getOperatorFromRequest({ user: { userId: 9, realName: '合成编辑员' } })
  const { svc, writes } = knowledgeFixture([])
  const doc = { title: '合成规则', scopeType: 'global', rawMarkdown: '合成正文', operatorId: 888 }
  await svc.createMarkdownDocument(doc, maker)
  await svc.uploadDocumentFile({ ...doc, file: { originalname: 'sample.md', buffer: Buffer.from(doc.rawMarkdown) } }, maker)
  await svc.importByCategories({
    originalname: 'sample.csv',
    buffer: Buffer.from('大分类,小分类,知识类型,知识标题,知识内容\n,,业务规则,合成规则,合成正文'),
  }, maker)
  await svc.updateDocument(5, { tags: [], operatorId: 888 }, editor)
  await svc.setDocumentStatus(5, false, editor)
  await svc.deleteDocument(5, editor)
  await svc.createAlias({ aliasTerm: '简称', canonicalTerm: '全称' }, editor)
  assert.equal(writes.length, 7)
  for (const { params } of writes.slice(0, 3)) {
    assert.deepEqual(params.slice(-4), [7, '合成登记员', 7, '合成登记员'])
  }
  for (const { sql, params } of writes.slice(3, 6)) {
    assert.doesNotMatch(sql, /\bcreated_by\b/i)
    assert.deepEqual(params.slice(-3), [9, '合成编辑员', 5])
  }
  assert.equal(writes.at(-1).params.at(-1), 9)
})
