const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const crypto = require('node:crypto')
const ROOT = path.resolve(__dirname, '..')
// 离线回归只替换数据库边界，禁止加载本地配置或建立连接。
const dbPath = require.resolve('../backend/src/config/db')
require.cache[dbPath] = { exports: { pool: { query: async () => { throw new Error('UNEXPECTED_SQL') } } } }

function load(relative, stubs = {}) {
  const filename = path.join(ROOT, relative)
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = Module._nodeModulePaths(path.dirname(filename))
  mod.require = name => Object.hasOwn(stubs, name) ? stubs[name] : Module.createRequire(filename)(name)
  mod._compile(fs.readFileSync(filename, 'utf8'), filename)
  return mod.exports
}
const AppError = require('../backend/src/utils/AppError')
const scope = require('../backend/src/utils/warehouseScope')
const dbStub = pool => ({ '../../config/db': { pool }, '../../utils/warehouseScope': scope })

test('公开的工作站ID和打印机编码不能完成任务', async () => {
  const pool = { query: async sql => sql.includes('print_jobs') ? [[{ printer_id: 7, warehouse_id: 1 }]] : [[{ id: 7, client_id: 'desktop:victim' }]] }
  const { validateJobPrinterHeader } = load('backend/src/modules/print-jobs/print-jobs.middleware.js', dbStub(pool))
  for (const headers of [{ 'x-client-id': 'desktop:victim' }, { 'x-printer-code': 'PUBLIC' }]) {
    let error
    await validateJobPrinterHeader({ params: { id: 1 }, headers, user: { warehouseIds: [1] } }, {}, e => { error = e })
    assert.equal(error?.statusCode, 401)
  }
})

test('单份UTF8与展开预算在任何SQL前拒绝', async () => {
  const command = load('backend/src/modules/print-jobs/print-jobs.command.js', {
    ...dbStub({ query: async () => { throw new Error('UNEXPECTED_SQL') } }),
  })
  for (const [content, copies] of [['中'.repeat(400000), 1], ['x'.repeat(100000), 100]]) {
    await assert.rejects(command.create({ title: '预算', contentType: 'zpl', content, copies }), e => e instanceof AppError && e.code === 'PRINT_CONTENT_BUDGET_EXCEEDED')
  }
})

test('业务事务内标签超预算仍降级FAILED记录，沿用调用方连接', async () => {
  const conn = { ownedTransaction: true }
  let recorded
  const labels = load('backend/src/modules/print-jobs/print-jobs.label-command.js', {
    ...dbStub({ query: async () => { throw new Error('UNEXPECTED_SQL') } }),
    '../../utils/logger': { warn: () => {} },
    './print-dispatch': { resolvePrinterForJob: async () => ({ printerId: 7 }) },
    './labelVariables': { containerLabelVariables: () => ({}) },
    './labelZplTemplate': { getLabelZplFromDefaultTemplate: async () => '中'.repeat(400000) },
    './print-jobs.command': { create: async () => { throw new Error('MUST_USE_TRANSACTION') }, createWithinTransaction: async (executor, args) => {
      assert.equal(executor, conn); recorded = args
      return { id: 1, status: 3, printerId: null, errorMessage: args.unprintableReason }
    } },
  })
  const result = await labels.enqueueContainerLabelJob({ conn, warehouseId: 1, data: { container_code: 'I-BUDGET', qty: 1 } })
  assert.equal(result.unprintable, true)
  assert.equal(recorded.unprintableReason, 'label render failed: PRINT_CONTENT_BUDGET_EXCEEDED')
  assert.equal(recorded.content, '')
})

test('单据模板元素和表列在持久化前拒绝', async () => {
  const service = load('backend/src/modules/print-templates/print-templates.service.js', dbStub({ query: async () => { throw new Error('UNEXPECTED_SQL') } }))
  const el = { id: 'a', type: 'table', fieldKey: 'items', label: '', x: 0, y: 0, width: 100, height: 20, fontSize: 9, fontWeight: 'normal', textAlign: 'left', border: true }
  for (const layout of [{ elements: Array.from({ length: 129 }, (_, i) => ({ ...el, id: String(i) })) }, { elements: [{ ...el, tableColumns: Array(11).fill('name') }] }]) {
    await assert.rejects(service.create({ name: '越界', type: 1, layout }), e => e instanceof AppError && e.code === 'PRINT_DOCUMENT_LAYOUT_INVALID')
  }
})

test('存量单据模板读取也拒绝超界，标准字段兼容', async () => {
  const el = { id: 'a', type: 'text', fieldKey: 'name', label: '', x: 0, y: 0, width: 100, height: 20, fontSize: 9, fontWeight: 'normal', textAlign: 'left', border: true }
  let row = { id: 1, type: 1, layout_json: JSON.stringify({ elements: [el] }) }
  const service = load('backend/src/modules/print-templates/print-templates.service.js', dbStub({ query: async () => [[row]] }))
  assert.equal((await service.findById(1)).layout.elements.length, 1)
  row = { ...row, layout_json: JSON.stringify({ elements: Array.from({ length: 129 }, (_, i) => ({ ...el, id: String(i) })) }) }
  await assert.rejects(service.findById(1), e => e.code === 'PRINT_DOCUMENT_LAYOUT_INVALID')
})

test('旧工作站打印机仍能停用，但不能更换到未注册工作站', async () => {
  const row = { id: 1, name: 'legacy', type: 1, code: 'L', status: 1, warehouse_id: 1, client_id: 'legacy' }
  let writes = 0
  const conn = { beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, query: async sql => {
    if (sql.includes('FROM inventory_warehouses')) return [[{ id: 1 }]]
    if (sql.includes('FROM warehouse_areas') || sql.includes('FROM print_jobs')) return [[]]
    if (sql.includes('FROM printers')) return [[row]]
    if (sql.includes('FROM print_clients')) return [[{ client_id: 'new', warehouse_id: 1, credential_hash: null }]]
    writes++; return [{ affectedRows: 1 }]
  } }
  const service = load('backend/src/modules/printers/printers.service.js', dbStub({ getConnection: async () => conn, query: async () => [[row]] }))
  await service.update(1, { status: 0, clientId: 'legacy', warehouseId: 1 }, [1])
  assert.equal(writes, 1)
  await assert.rejects(service.update(1, { clientId: 'new' }, [1]), e => e.code === 'PRINT_CLIENT_NOT_REGISTERED')
  assert.equal(writes, 1)
})

test('用途绑定锁定打印机仓库直到写入，外仓拒绝且回滚', async () => {
  const events = []
  let warehouse = 1
  const conn = { beginTransaction: async () => events.push('begin'), commit: async () => events.push('commit'), rollback: async () => events.push('rollback'), release: () => events.push('release'), query: async sql => {
    if (sql.includes('FROM warehouse_areas')) return [[]]
    if (sql.includes('FROM inventory_warehouses')) { assert.match(sql, /FOR UPDATE/); events.push('warehouse'); return [[{id: 1}]] }
    if (sql.includes('SELECT')) { assert.match(sql, /FOR UPDATE/); events.push('lock'); return [[{ id: 1, code: 'P', warehouse_id: warehouse, device_type: 1 }]] }
    events.push('write'); return [{ affectedRows: 1 }]
  } }
  const service = load('backend/src/modules/printer-bindings/printer-bindings.service.js', dbStub({ getConnection: async () => conn }))
  await service.bind('product_label', 1, 1, [1])
  assert.deepEqual(events, ['begin', 'warehouse', 'lock', 'write', 'commit', 'release'])
  events.length = 0; warehouse = 2
  await assert.rejects(service.bind('product_label', 1, 1, [1]), e => e.code === 'WAREHOUSE_SCOPE_DENIED')
  assert.deepEqual(events, ['begin', 'warehouse', 'lock', 'rollback', 'release'])
})

test('打印机全局资源对限仓用户关闭', async () => {
  const service = load('backend/src/modules/printers/printers.service.js', dbStub({ query: async () => [[{ id: 1, warehouse_id: null, type: 1 }]] }))
  await assert.rejects(service.findById(1, [1]), e => e.code === 'WAREHOUSE_SCOPE_DENIED')
  await assert.rejects(service.create({ name: 'A', code: 'A', type: 1, warehouseId: 2 }, [1]), e => e.code === 'WAREHOUSE_SCOPE_DENIED')
})

test('打印统计和健康SQL携带仓库限制，列表分页有界', async () => {
  const calls = []
  const pool = { query: async (sql, params) => { calls.push({ sql, params }); return sql.includes('COUNT') ? [[{ c: 0, total: 0 }]] : [[]] } }
  const q = load('backend/src/modules/print-jobs/print-jobs.query.js', dbStub(pool))
  await q.getStatsCounts([1])
  await q.listPrinterHealth([1])
  assert.ok(calls.every(c => /warehouse_id IN/.test(c.sql)))
  calls.length = 0
  const result = await q.findAll({ pageSize: 999999, page: 1, scopeWarehouseIds: [] })
  assert.equal(result.pagination.pageSize, 500)
  assert.equal(result.pagination.page, 1)
})

test('任务列表只读取metadata，详情仍能取单份内容', async () => {
  const calls = []
  const pool = { query: async sql => {
    calls.push(sql)
    if (sql.includes('COUNT')) return [[{ total: 1 }]]
    return [[{ id: 1, status: 0, title: 'bounded', content_type: 'zpl', ...(sql.includes('j.*') ? { content: 'x'.repeat(1024 * 1024) } : {}) }]]
  } }
  const q = load('backend/src/modules/print-jobs/print-jobs.query.js', dbStub(pool))
  const result = await q.findAll({ pageSize: 500 })
  assert.ok(!/j\.\*|j\.content\b/.test(calls[0]), '列表不得把500份正文加载进进程')
  assert.ok(!Object.hasOwn(result.list[0], 'content'), 'metadata列表不返回正文')
  assert.equal((await q.findById(1)).content.length, 1024 * 1024)
})

test('打印列表与三类条码分页拒绝非有限整数及不安全offset，不执行SQL', async () => {
  const q = load('backend/src/modules/print-jobs/print-jobs.query.js', dbStub({ query: async () => { throw new Error('UNEXPECTED_SQL') } }))
  for (const paging of [{ pageSize: Infinity }, { page: 'Infinity' }, { page: NaN }, { page: 1.5 }, { pageSize: 1.5 }, { page: 0 }, { pageSize: -1 }, { page: Number.MAX_SAFE_INTEGER, pageSize: 500 }]) {
    for (const list of [options => q.findAll(options), ...['inbound', 'outbound', 'logistics'].map(category => options => q.findBarcodeRecords({ ...options, category }))]) {
      await assert.rejects(list(paging), e => e instanceof AppError && e.statusCode === 400 && e.code === 'PRINT_PAGINATION_INVALID')
    }
  }
})

test('物流条码列表及入出库派生表只取metadata，不读取任何正文', async () => {
  const calls = []
  const pool = { query: async sql => { calls.push(sql); return sql.includes('SELECT COUNT(*) AS total') ? [[{ total: 0 }]] : [[]] } }
  const q = load('backend/src/modules/print-jobs/print-jobs.query.js', {
    ...dbStub(pool), '../../utils/inboundThresholds': { getInboundClosureThresholds: async () => ({ printTimeoutMinutes: 30 }) },
  })
  for (const category of ['logistics', 'inbound', 'outbound']) await q.findBarcodeRecords({ category, pageSize: 500 })
  assert.equal(calls.length, 6)
  assert.ok(calls.every(sql => !/j\.\*|j\.content\b/.test(sql)), '条码列表及计数派生表不得读取500份正文')
})

test('箱贴先限仓再取最近任务，物流与箱贴复核设备及源任务，筛选、计数与状态相符', async t => {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE packages(id,warehouse_task_id,barcode,status,created_at);
    CREATE TABLE package_items(package_id,qty);
    CREATE TABLE warehouse_tasks(id,task_no,warehouse_id,warehouse_name,customer_name,deleted_at);
    CREATE TABLE picking_wave_tasks(task_id,wave_id);
    CREATE TABLE picking_waves(id,wave_no,status);
    CREATE TABLE printers(id,warehouse_id,code,name);
    CREATE TABLE print_jobs(id,ref_type,ref_id,ref_code,status,error_message,printer_id,warehouse_id,created_at,updated_at,
      dispatch_reason,request_purpose,reprint_reason,created_by,created_by_name,copies,acknowledged_at,source_print_job_id,
      template_id,title,content_type,priority,job_type,retry_count,expires_at,job_unique_key,package_label_invalidated_at,dispatched_at);
    INSERT INTO warehouse_tasks VALUES(20,'WT-20',8,'A','合成',NULL);
    INSERT INTO packages VALUES (1,20,'PK-A',2,NULL),(2,20,'PK-B',2,NULL);
    INSERT INTO printers VALUES(30,8,'PR-A','本仓'),(31,9,'PR-B','他仓');
    INSERT INTO print_jobs(id,ref_type,ref_id,ref_code,job_type,status,error_message,printer_id,warehouse_id,source_print_job_id) VALUES
      (40,'package',1,'PK-A','package_label',2,NULL,30,8,NULL),
      (41,'package',1,'PK-A','package_label',3,'B-FAIL',31,9,NULL),
      (42,'package',2,'PK-B','package_label',3,'B-FAIL',31,9,NULL),
      (43,'waybill',1,'LOG-A','waybill',3,'B-DEVICE',31,8,41),
      (44,'waybill',2,'LOG-B','waybill',2,NULL,31,9,NULL),
      (45,'package',1,'PK-A','waybill',2,NULL,30,8,40);
  `)
  const reader = load('backend/src/modules/print-jobs/print-jobs.query.js', dbStub({
    async query(sql, params) {
      let i = 0
      const statement = sql.replace(/\?/g, () => {
        const p = params[i++]
        return Array.isArray(p) ? p.map(() => '?').join(',') : '?'
      })
      assert.equal(i, params.length)
      return [db.prepare(statement).all(...params.flat())]
    },
  }))
  const jobs = async (scopeWarehouseIds, category = 'outbound', status, keyword = '') => {
    const result = await reader.findBarcodeRecords({ scopeWarehouseIds, category, status, keyword })
    assert.equal(result.list.length, result.pagination.total)
    return result.list.map(r => r.latestJob)
  }
  assert.deepEqual((await jobs([8])).map(j => j.id), [40])
  assert.deepEqual(await jobs([8], 'outbound', 'failed'), [])
  assert.equal((await jobs([8], 'outbound', 'success'))[0].printerCode, 'PR-A')
  assert.deepEqual(await jobs([9]), [])
  assert.deepEqual(await jobs([]), [])
  assert.deepEqual((await jobs([8,9])).map(j => j.id), [42,41])
  assert.deepEqual((await jobs(null)).map(j => j.id), [42,41])
  const [own] = await jobs([8], 'logistics', 'failed', 'LOG-A')
  assert.equal(own.status, 3)
  for (const key of ['printerName','printerCode','printerId','errorMessage','sourcePrintJobId']) assert.equal(own[key], null)
  const [both] = await jobs([8,9], 'logistics', 'failed', 'LOG-A')
  assert.equal(both.printerName, '他仓')
  assert.equal(both.errorMessage, 'B-DEVICE')
  assert.equal(both.sourcePrintJobId, 41)
  assert.equal((await jobs([8], 'logistics', 'success', 'PK-A'))[0].sourcePrintJobId, 40)
  db.exec('UPDATE printers SET warehouse_id=9 WHERE id=30')
  const [moved] = await jobs([8])
  assert.equal(moved.status, 2)
  assert.equal(moved.printerId, null)
})

test('raw ZPL先计UTF8替换预算，超限不构建展开结果，每变量只sanitize一次', () => {
  const { applyZplTemplate } = require('../backend/src/modules/print-jobs/labelZpl')
  const body = '^XA' + '{{product_name}}'.repeat(20000) + '^XZ'
  let reads = 0; let resultReplaces = 0
  const vars = Object.defineProperty({}, 'product_name', { enumerable: true, get: () => { reads++; return '中'.repeat(100) } })
  const originalReplace = String.prototype.replace
  String.prototype.replace = function (...args) {
    if (String(this) === body) resultReplaces++
    return originalReplace.apply(this, args)
  }
  try {
    assert.throws(() => applyZplTemplate(body, vars), e => e.code === 'PRINT_CONTENT_BUDGET_EXCEEDED')
    assert.equal(resultReplaces, 0, '超限不能进入生成替换结果阶段')
    assert.equal(reads, 1, '重复占位符缓存同一sanitize结果')
  } finally { String.prototype.replace = originalReplace }
  assert.equal(Buffer.byteLength(applyZplTemplate('^XA{{x}}^XZ', { x: 'x'.repeat(1024 * 1024 - 6) }), 'utf8'), 1024 * 1024)
})

test('旧raw模板先拒绝原始body预算，不能靠trim或变量收缩绕过', async () => {
  const body = ' '.repeat(1024 * 1024) + '^XA{{name}}^XZ'
  let reads = 0
  const vars = Object.defineProperty({}, 'name', { enumerable: true, get: () => { reads++; return '' } })
  const service = load('backend/src/modules/print-jobs/labelZplTemplate.js', dbStub({ query: async () => [[{ layout_json: { format: 'zpl', body } }]] }))
  await assert.rejects(service.getLabelZplFromDefaultTemplate(8, vars), e => e.code === 'PRINT_CONTENT_BUDGET_EXCEEDED')
  assert.equal(reads, 0)
})

test('Unix RAW使用私有目录并在lp失败后清理，旧可预测路径不触碰', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-print-security-test-'))
  const victim = path.join(tmp, 'victim')
  fs.writeFileSync(victim, 'keep')
  const old = path.join(tmp, `fc_desktop_zpl_${Date.now()}.zpl`)
  fs.symlinkSync(victim, old)
  let observed
  let fileFlags
  const printer = load('desktop/lib/localPrint.js', {
    fs: { ...fs, promises: { ...fs.promises, writeFile: (file, content, options) => { fileFlags = options.flag; return fs.promises.writeFile(file, content, options) } } },
    os: { ...os, tmpdir: () => tmp, platform: () => 'linux' },
    child_process: { execFile: (_cmd, args, options, cb) => {
      assert.ok(options.timeout > 0)
      const filename = args.at(-1)
      observed = { filename, dir: path.dirname(filename), fileMode: fs.statSync(filename).mode & 0o777, dirMode: fs.statSync(path.dirname(filename)).mode & 0o777 }
      cb(new Error('controlled lp failure'))
    } },
  })
  try {
    await assert.rejects(printer.printZpl({ printerName: '', content: '^XA^XZ' }), /绑定打印机/)
    await assert.rejects(printer.printZpl({ printerName: 'test', content: '^XA^FDtest^FS^XZ' }), /controlled lp failure/)
    assert.notEqual(observed.dir, tmp)
    assert.equal(observed.fileMode, 0o600)
    assert.equal(observed.dirMode, 0o700)
    assert.equal(fileFlags, 'wx')
    assert.equal(fs.existsSync(observed.dir), false)
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep')
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})

test('Electron主进程预算重检，100份只顺序提交单份内容，错误立即停止', async () => {
  const { printBoundedBatch } = require('../desktop/lib/printBudget')
  const content = '^XA^FDTEST^FS^XZ'
  let calls = 0
  await printBoundedBatch({ content, printerName: 'virtual', copies: 100 }, async opts => { assert.equal(opts.content, content); calls++ })
  assert.equal(calls, 100)
  await assert.rejects(printBoundedBatch({ content: '中'.repeat(400000), copies: 1 }, async () => { throw new Error('UNEXPECTED_RAW') }), /1 MiB/)
  await assert.rejects(printBoundedBatch({ content: 'x'.repeat(100000), copies: 100 }, async () => { throw new Error('UNEXPECTED_RAW') }), /8 MiB/)
  calls = 0
  await assert.rejects(printBoundedBatch({ content, copies: 100 }, async () => { calls++; throw new Error('partial') }), /partial/)
  assert.equal(calls, 1)
})

test('工作站身份随机、凭据按服务器加密保存；安全存储不可用仅内存', () => {
  const { createPrintClientIdentity } = require('../desktop/lib/printClientIdentity')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-print-identity-test-'))
  const credential = crypto.randomBytes(32).toString('hex')
  const key = crypto.randomBytes(32)
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: text => { const iv = crypto.randomBytes(16); const cipher = crypto.createCipheriv('aes-256-cbc', key, iv); return Buffer.concat([iv, cipher.update(text), cipher.final()]) },
    decryptString: buf => { const decipher = crypto.createDecipheriv('aes-256-cbc', key, buf.subarray(0, 16)); return Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString() },
  }
  try {
    const first = createPrintClientIdentity({ userDataPath: dir, safeStorage, hostname: 'public-host' })
    assert.match(first.getInfo().clientId, /^desktop:[a-f0-9-]{36}$/)
    assert.ok(!first.getInfo().clientId.includes('public-host'))
    assert.deepEqual(first.setCredential('https://server-a.invalid', credential), { persisted: true })
    const second = createPrintClientIdentity({ userDataPath: dir, safeStorage, hostname: 'public-host' })
    assert.equal(second.getInfo().clientId, first.getInfo().clientId)
    assert.equal(second.getCredential('https://server-a.invalid'), credential)
    assert.equal(second.getCredential('https://server-b.invalid'), null)
    for (const filename of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, filename)).includes(Buffer.from(credential)))
    const memoryOnly = createPrintClientIdentity({ userDataPath: dir, safeStorage: { isEncryptionAvailable: () => false }, hostname: 'test' })
    assert.throws(() => memoryOnly.getCredential('https://server-a.invalid'), /暂时无法读取/)
    assert.equal(memoryOnly.getCredential('https://server-b.invalid'), null)
    let locked = true
    const retry = createPrintClientIdentity({ userDataPath: dir, safeStorage: {
      ...safeStorage, decryptString(buf) {
        if (locked) throw new Error('locked')
        return safeStorage.decryptString(buf)
      },
    } })
    assert.deepEqual(retry.getCredential('https://server-a.invalid'), { unreadable: true })
    locked = false
    assert.equal(retry.getCredential('https://server-a.invalid'), credential)
    const before = fs.readdirSync(dir)
    assert.deepEqual(memoryOnly.setCredential('https://server-b.invalid', credential), { persisted: false })
    assert.equal(memoryOnly.getCredential('https://server-b.invalid'), credential)
    assert.deepEqual(fs.readdirSync(dir), before)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('Windows RAW 异步提交内置脚本，失败也清理专用标签目录', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-raw-stub-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  let spool
  const printer = load('desktop/lib/localPrint.js', {
    os: { ...os, tmpdir: () => tmp, platform: () => 'win32' },
    child_process: { execFile: (_cmd, args, options, callback) => {
      spool = args[args.indexOf('-ZplPath') + 1]
      assert.equal(fs.readFileSync(spool, 'utf8'), '^XA^FDlabel^FS^XZ')
      assert.equal(fs.statSync(path.dirname(spool)).mode & 0o777, 0o700)
      assert.equal(fs.statSync(spool).mode & 0o777, 0o600)
      assert.ok(options.timeout > 0 && options.timeout <= 60_000)
      assert.equal(options.env.FC_PRINTER_NAME, '离线标签')
      assert.match(args[args.indexOf('-File') + 1], /lib[/\\]print-zpl-raw\.ps1$/)
      setImmediate(() => callback(new Error('controlled spool timeout')))
    } },
  })
  await assert.rejects(printer.printZpl({ printerName: '离线标签', content: '^XA^FDlabel^FS^XZ' }), /controlled spool timeout/)
  assert.ok(spool)
  assert.equal(fs.existsSync(path.dirname(spool)), false)
  assert.deepEqual(require('../desktop/package.json').build.asarUnpack, [
    'lib/print-zpl-raw.ps1',
    'lib/print-gdi-bitmap.ps1',
  ])
})

test('Windows RAW 只结束已启动的页面与作业，结束故障不能漏报或覆盖首因', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'desktop/lib/print-zpl-raw.ps1'))
  assert.equal(raw.subarray(0, 3).toString('hex'), 'efbbbf', 'Windows PowerShell 需要 UTF-8 BOM')
  const source = raw.toString('utf8')
  const send = source.slice(source.indexOf('public static void Send('), source.indexOf("\n'@"))
    .replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ')
  assert.match(send, /if \(!StartDocPrinter\(h, 1, di\)\) throw [^;]+; documentStarted = true;/)
  assert.match(send, /if \(!StartPagePrinter\(h\)\) throw [^;]+; pageStarted = true;/)
  assert.match(send, /if \(!WritePrinter\(.+?\)\) throw [^;]+; if \(written != bytes\.Length\) throw /)
  assert.match(send, /finally \{ Marshal\.FreeCoTaskMem\(p\); \}/)
  assert.match(send, /catch \(Exception error\) \{ failure = error; \} finally \{/)
  const finishes = [...send.matchAll(/if \((pageStarted|documentStarted)\) \{ try \{ if \(!(\w+)\(h\) && failure == null\) failure = [^;]*Marshal\.GetLastWin32Error\(\)[^;]*;/g)]
  assert.deepEqual(finishes.map(m => [m[1], m[2]]), [
    ['pageStarted', 'EndPagePrinter'], ['documentStarted', 'EndDocPrinter'],
  ])
  assert.ok(send.indexOf('ClosePrinter(h)') > finishes[1].index)
  assert.match(send, /ClosePrinter\(h\).*if \(failure != null\) throw failure;/)
  assert.match(source, /\$msg = \$_\.Exception\.GetBaseException\(\)\.Message/)
  assert.match(source, /已提交 \$i 份.*人工核对/)
  assert.match(source, /\[Console\]::Error\.WriteLine\("\$msg；当前份结果需核对/)
  assert.match(source, /\[FlowCubeRawPrint\]::Send\([\s\S]*?catch \{[\s\S]*?exit 5/)
})

function localPrintFixture({ platform = 'win32', blocked = 3, code = 'EPERM', driverFails = false, logFails = false } = {}) {
  const dir = path.join('synthetic', 'fc_desktop_zpl_private')
  const state = { calls: 0, copies: 0, cleanup: [], delays: [], warnings: [] }
  const printer = load('desktop/lib/localPrint.js', {
    os: { tmpdir: () => 'synthetic', platform: () => platform },
    fs: { constants: fs.constants, promises: {
      access: async () => {}, mkdtemp: async () => dir, chmod: async () => {}, writeFile: async () => {},
      rm: async (target, options) => {
        state.cleanup.push({ target, ...options })
        if (state.cleanup.length <= blocked) throw Object.assign(new Error('private path ' + dir), { code })
      },
    } },
    'node:timers/promises': { setTimeout: async ms => { state.delays.push(ms) } },
    'electron-log/main': { warn: (...args) => {
      state.warnings.push(args)
      if (logFails) throw new Error('日志写入失败')
    } },
    child_process: { execFile: (_file, args, _options, done) => {
      state.calls++
      if (driverFails) return done(new Error('原始驱动错误'))
      state.copies += platform === 'win32' ? Number(args[args.indexOf('-Copies') + 1]) : 1
      done(null)
    } },
  })
  const run = (copies = 1) => printer.printZpl({ printerName: '模拟队列', content: '^XA^FDprivate-label^FS^XZ', copies })
  return { run, state, dir }
}

test('RAW 成功后只重试本次目录清理，不重复送印，持续占用仅记脱敏告警', async () => {
  for (const platform of ['win32', 'linux']) {
    const { run, state, dir } = localPrintFixture({ platform })
    const copies = platform === 'win32' ? 3 : 1
    await run(copies)
    assert.equal(state.calls, 1)
    assert.equal(state.copies, copies)
    assert.deepEqual(state.cleanup, Array(3).fill({ target: dir, recursive: true, force: true }))
    assert.deepEqual(state.delays, [50, 100])
    assert.equal(state.warnings.length, 1)
    assert.match(String(state.warnings), /临时.*清理失败/)
    assert.doesNotMatch(JSON.stringify(state.warnings), /private|synthetic|模拟队列|label\.zpl/)
  }
})

test('临时目录第二次清理成功不报警，持续占用及日志异常也不能覆盖原始投递结果', async () => {
  const transient = localPrintFixture({ blocked: 1, code: 'EBUSY' })
  await transient.run()
  assert.equal(transient.state.calls, 1)
  assert.equal(transient.state.cleanup.length, 2)
  assert.equal(transient.state.warnings.length, 0)
  const permanent = localPrintFixture({ code: 'EROFS' })
  await permanent.run()
  assert.equal(permanent.state.cleanup.length, 1)
  assert.equal(permanent.state.warnings.length, 1)
  const success = localPrintFixture({ logFails: true })
  await success.run()
  assert.equal(success.state.calls, 1)
  assert.equal(success.state.warnings.length, 1)
})

test('驱动和临时目录清理都失败时，仍使用本次打印的原始错误且仅送印一次', async () => {
  for (const platform of ['win32', 'linux']) {
    const { run, state } = localPrintFixture({ platform, driverFails: true, logFails: platform === 'linux' })
    await assert.rejects(run(), err => err.message === '原始驱动错误')
    assert.equal(state.calls, 1)
    assert.equal(state.copies, 0)
    assert.equal(state.cleanup.length, 3)
    assert.equal(state.warnings.length, 1)
  }
})

test('两个并发 RAW 批次按整批串行，前者失败后后者可继续', async () => {
  const { printBoundedBatch } = require('../desktop/lib/printBudget')
  const calls = []
  let unblock
  const wait = new Promise(resolve => { unblock = resolve })
  const first = printBoundedBatch({ content: 'A' }, async () => { calls.push('first'); await wait; throw Error('driver') })
  const second = printBoundedBatch({ content: 'B' }, async () => calls.push('second'))
  await new Promise(resolve => setImmediate(resolve))
  const before = [...calls]
  unblock()
  await assert.rejects(first, /driver/)
  await second
  assert.deepEqual(before, ['first'])
  assert.deepEqual(calls, ['first', 'second'])
})

test('打印身份和密文文件的临时读取错误可重试，不覆盖原电脑身份', () => {
  const clientId = 'desktop:' + crypto.randomUUID()
  const credential = crypto.randomBytes(32).toString('hex')
  const origin = 'https://test.invalid'
  let fail = true, writes = 0
  const { createPrintClientIdentity } = load('desktop/lib/printClientIdentity.js', {
    fs: { ...fs, readFileSync(file) {
      if (fail) throw Object.assign(new Error('private path'), { code: 'EBUSY' })
      if (file.endsWith('.json')) return JSON.stringify({ clientId })
      if (fail === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return Buffer.from('encrypted')
    }, mkdirSync() {}, writeFileSync() { writes++ } },
  })
  const create = () => createPrintClientIdentity({ userDataPath: 'mock', safeStorage: {
    isEncryptionAvailable: () => true, decryptString: () => JSON.stringify({ clientId, credential }),
  } })
  const temporary = e => e.message.includes('暂时无法读取') && !e.message.includes('private path')
  assert.throws(create, temporary)
  assert.equal(writes, 0)
  fail = false
  const identity = create()
  fail = true
  assert.throws(() => identity.getCredential(origin), temporary)
  fail = false
  assert.equal(identity.getCredential(origin), credential)
  fail = null
  assert.equal(create().getCredential(origin), null)
})

test('领取提交复核仍绑定原令牌，客户端可读取服务器的实际离线回收秒数', async () => {
  const status = require('../backend/src/modules/print-jobs/print-jobs.status')
  const query = async (sql, args) => {
    if (/SELECT client_id FROM print_clients/.test(sql)) return [[{ client_id: 'pc' }]]
    if (sql.includes('UPDATE print_clients')) return [{ affectedRows: 1 }]
    if (sql.includes('SELECT j.id, j.ack_token')) return [[{ id: 7, ack_token: receipt }]]
    if (sql.includes('SELECT j.id')) return [[{ id: 7, content_bytes: 6, copies: 100 }]]
    assert.match(sql, /expires_at = DATE_ADD\(NOW\(\), INTERVAL \? MINUTE\)/)
    receipt = args[1]
    return [{ affectedRows: 1 }]
  }
  let receipt
  const conn = { query, beginTransaction() {}, commit() {}, rollback() {}, release() {} }
  const svc = load('backend/src/modules/print-jobs/print-jobs.dispatch.js', {
    ...dbStub({ query, getConnection: async () => conn }),
    './print-jobs.status': { ...status, clientOfflineReclaimSeconds: () => 47 },
    './print-jobs.query': { listJobsByIds: async () => [{ id: 7, status: 1, ackToken: receipt }] },
  })
  const jobs = await svc.claimClientJobs({ identity: { clientId: 'pc', credentialHash: '7'.repeat(64) }, limit: 1 })
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].id, 7)
  assert.equal(jobs[0].status, 1)
  assert.ok(receipt && receipt === jobs[0].ackToken)
  assert.equal(jobs[0].clientOfflineReclaimSeconds, 47)
})

function desktopLeaseFixture({ getPrintersAsync = async () => [], printZpl, noReply = false } = {}) {
  const { EventEmitter } = require('node:events')
  const channels = new Map()
  const powerMonitor = new EventEmitter()
  const app = Object.assign(new EventEmitter(), { getVersion: () => 'test', getPath: () => '', requestSingleInstanceLock: () => false, quit() {} })
  const electron = {
    app, powerMonitor, ipcMain: { handle: (k, fn) => channels.set(k, fn), on: (k, fn) => channels.set(k, fn) },
    contextBridge: { exposeInMainWorld: (_name, api) => { bridge = api } },
  }
  const guard = require('../desktop/lib/rendererSecurity').createRendererGuard()
  const mainFrame = { url: 'file:///test/index.html' }
  const sender = Object.assign(new EventEmitter(), { mainFrame, getPrintersAsync, isDestroyed: () => false,
    send: (channel, ...args) => { if (!noReply) electron.ipcRenderer.emit(channel, {}, ...args) } })
  guard.register(sender, mainFrame.url)
  const invoke = (k, ...args) => channels.get(k)({ sender, senderFrame: mainFrame }, ...args)
  electron.ipcRenderer = Object.assign(new EventEmitter(), { invoke, send: invoke })
  const local = []
  const deps = {
    electron, './lib/updateCheck': {}, './lib/rendererSecurity': { createRendererGuard: () => guard },
    './lib/localPrint': { printZpl: printZpl || (async opts => { local.push(opts.content) }) },
    'electron-log/main': { initialize() {}, info() {}, warn() {}, transports: { file: {}, console: {} } },
  }
  const main = path.join(ROOT, 'desktop/main.js')
  const win = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false, loadURL: async () => {} })
  require('node:vm').runInNewContext(fs.readFileSync(main, 'utf8') + '\nmanageWindowLifecycle(win, win.webContents.mainFrame.url)', {
    __dirname: path.dirname(main), setTimeout, clearTimeout, Date, performance, win,
    process: { platform: 'win32', env: {}, on() {} },
    require: k => Object.hasOwn(deps, k) ? deps[k] : Module.createRequire(main)(k),
  })
  let bridge
  load('desktop/preload.js', { electron })
  const opts = { printerName: 'mock', content: '^XA^XZ' }
  const send = (ready, extra) => bridge.printZpl({ ...opts, ...extra }, ready)
  return { send, local, powerMonitor, renderer: electron.ipcRenderer, sender }
}

test('枚举期间失效或系统休眠，迟到的设备列表不送印，旧单参数路径仍可用', async () => {
  for (const reason of ['invalid', 'suspend', 'resume', 'reload', 'rendererExit']) {
    const pending = Promise.withResolvers()
    const f = desktopLeaseFixture({ getPrintersAsync: () => pending.promise })
    let live = true
    const job = f.send(() => live, { expiresAt: Number.MAX_SAFE_INTEGER, timeout: 1e12 })
    if (reason === 'invalid') live = false
    else if (reason === 'reload') f.sender.emit('did-navigate', {}, f.sender.mainFrame.url)
    else if (reason === 'rendererExit') f.sender.emit('render-process-gone', {}, { reason: 'clean-exit' })
    else f.powerMonitor.emit(reason)
    pending.resolve([{ name: 'mock' }])
    await assert.rejects(job, /核对/)
    assert.deepEqual(f.local, [])
    assert.deepEqual(f.renderer.eventNames(), [])
    await f.send()
    assert.deepEqual(f.local, ['^XA^XZ'])
  }
})

test('设备枚举和送印确认都有独立期限，超时后恢复不送印', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  for (const noReply of [false, true]) {
    const pending = Promise.withResolvers()
    const f = desktopLeaseFixture({ getPrintersAsync: noReply ? async () => [] : () => pending.promise, noReply })
    const job = f.send(() => true)
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(130_000)
    pending.resolve([{ name: 'mock' }])
    await assert.rejects(job, /超时|核对/)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(f.local, [])
    assert.deepEqual(f.renderer.eventNames(), [])
  }
})

test('排队和逐份送印前都检查原任务，保留已提交份数，不重复送印', async () => {
  const pending = Promise.withResolvers()
  let live = true, sent = 0
  const f = desktopLeaseFixture({ printZpl: async () => { sent++; if (sent === 1) await pending.promise } })
  const batch = f.send(() => live, { copies: 100 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sent, 1)
  const next = f.send(() => live)
  await new Promise(resolve => setImmediate(resolve))
  live = false
  pending.resolve()
  await Promise.all([assert.rejects(batch, /已提交 1 份.*核对/), assert.rejects(next, /核对/)])
  assert.equal(sent, 1)
  assert.deepEqual(f.renderer.eventNames(), [])
})

test('写入临时标签时失效，Windows 和 CUPS 都不启动进程', async () => {
  for (const platform of ['win32', 'linux']) {
    let live = true, starts = 0, cleaned = 0
    const printer = load('desktop/lib/localPrint.js', {
      os: { tmpdir: () => 'mock', platform: () => platform },
      fs: { constants: fs.constants, promises: { access: async () => {}, mkdtemp: async () => 'mock', chmod: async () => {},
        writeFile: async () => { live = false }, rm: async () => { cleaned++ } } },
      child_process: { execFile: (_cmd, _args, _options, cb) => { starts++; cb(null) } },
    })
    await assert.rejects(printer.printZpl({ printerName: 'mock', content: '^XA^XZ' },
      async () => { if (!live) throw Error('已失效') }), /已失效/)
    assert.equal(starts, 0)
    assert.equal(cleaned, 1)
  }
})

test('Windows 单进程逐份校验，中途失效只停止后续份，超时不假定零出纸', async () => {
  const { EventEmitter } = require('node:events')
  for (const stopAfter of [0, 1, 100, 'timeout']) {
    let starts = 0, sent = 0, allowed = true, replied = false
    const printer = load('desktop/lib/localPrint.js', {
      os: { tmpdir: () => 'mock', platform: () => 'win32' },
      fs: { constants: fs.constants, promises: { access: async () => {}, mkdtemp: async () => 'mock', chmod: async () => {},
        writeFile: async () => {}, rm: async () => {} } },
      child_process: { execFile: (_cmd, args, opts, done) => {
        starts++
        assert.ok(args.includes('-CheckBeforeSend'))
        assert.equal(opts.timeout, 178_500)
        const stdout = new EventEmitter()
        const ask = () => {
          allowed = sent < stopAfter
          if (sent === 0) {
            stdout.emit('data', Buffer.from([0xef]))
            stdout.emit('data', Buffer.from([0xbb, 0xbf]))
            setImmediate(() => { if (!replied) done(Error('missing initial check')) })
          }
          stdout.emit('data', Buffer.from('FC_'))
          stdout.emit('data', Buffer.from('CHECK\r\n'))
        }
        const stdin = Object.assign(new EventEmitter(), { write(data) {
          replied = true
          if (data.trim() === '1' && ++sent < 100) return queueMicrotask(ask)
          if (sent === 100) return done(null)
          done(Error('stopped'), null, Buffer.from('已提交 ' + sent + ' 份，请人工核对'))
        } })
        if (stopAfter === 'timeout') queueMicrotask(() => done(Object.assign(Error('mock command path'), { killed: true })))
        else queueMicrotask(ask)
        return { stdin, stdout }
      } },
    })
    const run = () => printer.printZpl({ printerName: 'mock', content: '^XA^XZ', copies: 100 },
      async () => { if (!allowed) throw Error('已失效') })
    if (stopAfter === 100) await run()
    else if (stopAfter === 'timeout') await assert.rejects(run(), e => /超时.*核对/.test(e.message) && !/mock|已提交 0/.test(e.message))
    else await assert.rejects(run(), new RegExp('已提交 ' + stopAfter + ' 份.*核对'))
    assert.equal(starts, 1)
    assert.equal(sent, stopAfter === 'timeout' ? 0 : stopAfter)
  }
  const ps = fs.readFileSync(path.join(ROOT, 'desktop/lib/print-zpl-raw.ps1'), 'utf8')
  assert.match(ps, /\$CheckBeforeSend[\s\S]*?FC_CHECK[\s\S]*?\[Console\]::In\.ReadLine\(\)[\s\S]*?exit [1-9][\s\S]*?\[FlowCubeRawPrint\]::Send/)
})

test('CUPS 当前份超时，明确先前成功提交数，当前结果未知，不带临时路径也不补发', async () => {
  let starts = 0
  const printer = load('desktop/lib/localPrint.js', {
    os: { tmpdir: () => 'mock', platform: () => 'linux' },
    fs: { constants: fs.constants, promises: { mkdtemp: async () => 'mock', chmod: async () => {}, writeFile: async () => {}, rm: async () => {} } },
    child_process: { execFile: (_cmd, _args, _options, cb) => {
      cb(++starts === 1 ? null : Object.assign(Error('/mock/private/label.zpl'), { killed: true }))
    } },
  })
  const { printBoundedBatch } = require('../desktop/lib/printBudget')
  await assert.rejects(printBoundedBatch({ printerName: 'mock', content: '^XA^XZ', copies: 3 }, printer.printZpl),
    e => /超时.*已提交 1 份.*当前份.*核对/.test(e.message) && !/label\.zpl|private/.test(e.message))
  assert.equal(starts, 2)
})

test('Windows 单份子进程超时不擅自报告零份，也不重启打印', async () => {
  const { printBoundedBatch } = require('../desktop/lib/printBudget')
  let calls = 0
  const print = async () => {
    calls++
    throw Error('Windows 打印进程超时或被中断，已提交份数不明，请人工核对后再补打')
  }
  print.supportsBatchCopies = true
  await assert.rejects(printBoundedBatch({ content: '^XA^XZ', copies: 1 }, print),
    e => /份数不明.*核对/.test(e.message) && !/已提交 0 份/.test(e.message))
  assert.equal(calls, 1)
})

test('领取按原连接读取当前打印模式、原内容和回执，未要求时不返回令牌', async () => {
  const reader = load('backend/src/modules/print-jobs/print-jobs.query.js', dbStub({
    query: async () => assert.fail('领取时不能再借另一条连接'),
  }))
  for (const mode of ['driver', 'zpl_raw', 'tspl_raw', null]) {
    const exec = { query: async (sql, params) => {
      assert.match(sql, /p\.print_mode AS printer_print_mode/)
      assert.deepEqual(params, [7])
      return [[{ id: 7, status: 1, printer_print_mode: mode, content: '^XA^XZ', ack_token: 'synthetic' }]]
    } }
    for (const includeAckToken of [true, false]) {
      const [result] = await reader.listJobsByIds([7, 7], { includeAckToken, exec })
      assert.equal(result.content, '^XA^XZ')
      assert.equal(result.printMode, mode ?? undefined)
      assert.equal(result.ackToken, includeAckToken ? 'synthetic' : undefined)
    }
  }
})

test('系统驱动和两种 RAW 都在第二份前复核，停止后不换模式或重发', async () => {
  const { EventEmitter } = require('node:events')
  const { printBoundedBatch } = require('../desktop/lib/printBudget')
  const content = '^XA^PW8^LL2^FO0,0^GFA,2,2,1,80FF^FS^XZ'
  for (const platform of ['win32', 'linux']) {
    for (const printMode of ['driver', 'zpl_raw', 'tspl_raw']) {
      let starts = 0, sent = 0, cleaned = 0
      const { printZpl } = load('desktop/lib/localPrint.js', {
        os: { tmpdir: () => 'mock', platform: () => platform },
        fs: { constants: fs.constants, promises: { access: async () => {}, mkdtemp: async () => 'mock', chmod: async () => {},
          writeFile: async (_file, payload) => {
            const head = payload.toString('ascii', 0, 2)
            assert.equal(head, { driver: 'BM', zpl_raw: '^X', tspl_raw: 'SI' }[printMode])
          },
          rm: async () => { cleaned++ } } },
        child_process: { execFile: (_cmd, args, _options, done) => {
          starts++
          if (platform === 'linux') { sent++; return done(null) }
          assert.ok(args.includes('-CheckBeforeSend'))
          assert.ok(args.includes(printMode === 'driver' ? '-BmpPath' : '-ZplPath'))
          assert.equal(args[args.indexOf('-Copies') + 1], '3')
          const stdout = new EventEmitter()
          const ask = () => stdout.emit('data', Buffer.from('FC_CHECK\r\n'))
          const stdin = Object.assign(new EventEmitter(), { write(data) {
            if (data.trim() === '1' && ++sent < 3) return queueMicrotask(ask)
            if (sent === 3) return done(null)
            done(Error('stopped'), null, Buffer.from('已提交 ' + sent + ' 份，请人工核对'))
          } })
          queueMicrotask(ask)
          return { stdin, stdout }
        } },
      })
      await assert.rejects(printBoundedBatch({ content, printMode, printerName: 'mock', copies: 3 }, printZpl,
        async () => { if (sent) throw Error('送印确认失效') }), /已提交 1 份.*核对/)
      assert.deepEqual([starts, sent, cleaned], [1, 1, 1])
    }
  }
  const gdi = fs.readFileSync(path.join(ROOT, 'desktop/lib/print-gdi-bitmap.ps1'))
  assert.equal(gdi.subarray(0, 3).toString('hex'), 'efbbbf')
  assert.match(gdi.toString(), /for \(\$i = 0;[\s\S]*?\$CheckBeforeSend[\s\S]*?FC_CHECK[\s\S]*?\[Console\]::Out\.Flush\(\)[\s\S]*?\[Console\]::In\.ReadLine\(\)[\s\S]*?exit [1-9][\s\S]*?\$doc\.Print\(\)/)
})

test('手工打印机新建和换仓在写入前按仓库编号顺序锁存活主档', async () => {
  const build = (source, { gone, busy, bound } = {}) => {
    const row = { id: 7, warehouse_id: source, name: '合成打印机', code: 'P', type: 1, status: 1, client_id: null }
    const events = []
    const conn = {
      beginTransaction: async () => events.push('begin'), commit: async () => events.push('commit'),
      rollback: async () => events.push('rollback'), release: () => events.push('release'),
      async query(sql, params) {
        if (sql.includes('FROM inventory_warehouses')) {
          assert.match(sql, /deleted_at IS NULL FOR UPDATE/)
          events.push(params[0])
          return [params[0] === gone ? [] : [{ id: params[0] }]]
        }
        if (sql.includes('FROM printers')) return [[row]]
        if (sql.includes('FROM print_jobs')) return [busy ? [{ id: 9 }] : []]
        if (sql.includes('FROM printer_bindings')) return [bound ? [{ id: 8 }] : []]
        assert.match(sql, /^(INSERT INTO|UPDATE) printers/)
        row.warehouse_id = params[sql.startsWith('INSERT') ? 4 : 7]
        events.push('write')
        return [{ insertId: 7, affectedRows: 1 }]
      },
    }
    const pool = { getConnection: async () => conn, query: async sql => [sql.includes('WHERE code=') ? [] : [row]] }
    const svc = load('backend/src/modules/printers/printers.service.js', dbStub(pool))
    return {
      events, move: (warehouseId, scope) => svc.update(7, { warehouseId }, scope),
      create: (warehouseId, scope) => svc.create({ name: row.name, code: row.code, type: row.type, warehouseId }, scope),
    }
  }
  for (const [from, to, locks] of [[9, 2, [2, 9]], [2, 9, [2, 9]], [null, 2, [2]], [9, '', [9]]]) {
    const f = build(from)
    assert.equal((await f.move(to)).warehouseId, to === '' ? null : to)
    assert.deepEqual(f.events, ['begin', ...locks, 'write', 'commit', 'release'])
  }
  const creating = build(null)
  assert.equal((await creating.create('9', [9])).warehouseId, 9)
  assert.deepEqual(creating.events, ['begin', 9, 'write', 'commit', 'release'])
  for (const method of ['create', 'move']) {
    const f = build(2, { gone: 9 })
    await assert.rejects(f[method](9, [2, 9]), { statusCode: 404 })
    assert.deepEqual(f.events, ['begin', ...(method === 'move' ? [2] : []), 9, 'rollback', 'release'])
    const denied = build(2)
    await assert.rejects(denied[method](9, [2]), { code: 'WAREHOUSE_SCOPE_DENIED' })
    assert.ok(!denied.events.includes(9) && !denied.events.includes('write'))
  }
  for (const state of [{ busy: true }, { bound: true }]) {
    const f = build(2, state)
    await assert.rejects(f.move(9), { statusCode: 409 })
    assert.deepEqual(f.events, ['begin', 2, 9, 'rollback', 'release'])
  }
})

test('手工打印机不能将无效仓库静默改为不限仓', async () => {
  const service = load('backend/src/modules/printers/printers.service.js', dbStub({
    query: async () => assert.fail('不应分配打印机编码'),
    getConnection: async () => assert.fail('不应开始绑定'),
  }))
  for (const warehouseId of [0, '0', 'abc', 1.1, true, [1], {}, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(service.create({ name: '合成', type: 1, code: 'P', warehouseId }), { statusCode: 400 })
  }
})

// 实际模板服务和事务封装只替换数据库连接，覆盖提交与释放不是同一个结果的情况。
function templateCreationFixture(fault = '') {
  const events = []
  const failure = new Error('模板测试故障 ' + fault)
  const conn = {
    async beginTransaction() { events.push('begin') },
    async commit() { events.push('commit'); if (fault === 'commit') throw failure },
    async rollback() { events.push('rollback') },
    release() { events.push('release') },
    destroy() { events.push('destroy') },
    async query(sql, params) {
      if (sql.includes('GET_LOCK(')) {
        events.push('lock')
        assert.match(sql, /DATABASE\(\)/)
        if (fault === 'lock') throw failure
        return [[{ acquired: fault === 'busy' ? 0 : 1, lockName: 'test-template-lock' }]]
      }
      if (sql.includes('RELEASE_LOCK(')) {
        events.push('unlock')
        assert.deepEqual(params, ['test-template-lock'])
        if (fault === 'unlock' || fault === 'both') throw new Error('解锁断连')
        return [[{ released: fault === 'lost' ? null : 1 }]]
      }
      if (sql.includes('FOR UPDATE')) { events.push('rows'); return [[]] }
      if (sql.includes('INSERT INTO print_templates')) {
        events.push('insert')
        if (fault === 'insert' || fault === 'both') throw failure
        return [{ insertId: 71 }]
      }
      if (sql.includes('UPDATE print_templates SET is_default')) { events.push('default'); return [{}] }
      throw Error('未预期的模板查询')
    },
  }
  const svc = load('backend/src/modules/print-templates/print-templates.service.js', dbStub({
    async getConnection() { events.push('borrow'); return conn },
  }))
  const create = () => svc.create({ type: 8, name: '标签', layout: require('../backend/src/modules/print-templates/builtin-layouts').builtinLayout(8) })
  return { create, events, failure }
}

test('打印模板首建互斥覆盖同一连接上的事务，提交成功后解锁异常不重发', async () => {
  for (const fault of ['', 'unlock', 'lost']) {
    const f = templateCreationFixture(fault)
    assert.deepEqual(await f.create(), { id: 71 })
    assert.deepEqual(f.events, ['borrow', 'lock', 'begin', 'rows', 'insert', 'default', 'commit', 'unlock', fault ? 'destroy' : 'release'])
  }
})

test('首建锁等待未获准不写入，回滚或断连不吞原异常、不归还状态不明的连接', async () => {
  const busy = templateCreationFixture('busy')
  await assert.rejects(busy.create(), e => e.code === 'PRINT_TEMPLATE_BUSY')
  assert.deepEqual(busy.events, ['borrow', 'lock', 'release'])
  for (const fault of ['lock', 'insert', 'both', 'commit']) {
    const f = templateCreationFixture(fault)
    await assert.rejects(f.create(), e => e === f.failure)
    const expected = ['borrow', 'lock']
    if (fault !== 'lock') {
      expected.push('begin', 'rows', 'insert')
      if (fault === 'commit') expected.push('default', 'commit')
      expected.push('rollback', 'unlock')
    }
    expected.push(['both', 'lock'].includes(fault) ? 'destroy' : 'release')
    assert.deepEqual(f.events, expected)
  }
})
