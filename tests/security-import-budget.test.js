'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const ExcelJS = require('../backend/node_modules/exceljs')
process.env.JWT_SECRET = 'security-import-offline-fixture-secret-only-20261006'
const writes = []
const dbId = require.resolve('../backend/src/config/db')
require.cache[dbId] = { id: dbId, filename: dbId, loaded: true, exports: { pool: { query: async (sql) => { writes.push(sql); return sql.startsWith('SELECT') ? [[]] : [{ insertId: 1, affectedRows: 1 }] }, getConnection: async () => { throw new Error('budget rejection must precede transaction') } } } }
const service = require('../backend/src/modules/import/import.service')
async function rejectedWithoutWrites(fn, code = 'IMPORT_BUDGET_EXCEEDED') { writes.length = 0; await assert.rejects(fn(), e => e.code === code); assert.equal(writes.length, 0, 'budget rejected before any DB query') }
test('CSV row budget rejects the whole customer import before DB work', async () => {
  const csv = 'code,name,contact,phone,settlement,credit\n' + Array.from({ length: 1001 }, (_, i) => `C${i},fixture,,,,`).join('\n')
  await rejectedWithoutWrites(() => service.importCustomers({ fileBuffer: Buffer.from(csv) }))
})
test('entity column budget rejects stock CSV before creating import batch', async () => {
  await rejectedWithoutWrites(() => service.importStock({ fileBuffer: Buffer.from('code,warehouse,qty,extra\nP1,1,1,bad\n') }))
})
test('single-cell string budget rejects CSV before partial masterdata writes', async () => {
  await rejectedWithoutWrites(() => service.importSuppliers({ fileBuffer: Buffer.from(`code,name\nS1,${'x'.repeat(2049)}\n`) }))
})
test('high-ratio XLSX rejects before workbook parsing and DB work', async () => {
  const wb = new ExcelJS.Workbook(); const sheet = wb.addWorksheet('fixture'); sheet.addRow(['code', 'name']); sheet.addRow(['C1', 'x'.repeat(1000000)])
  const buffer = Buffer.from(await wb.xlsx.writeBuffer())
  await rejectedWithoutWrites(() => service.importCustomers({ fileBuffer: buffer }))
})
test('a huge sparse XLSX coordinate is rejected before DB work', async () => {
  const wb = new ExcelJS.Workbook(); const sheet = wb.addWorksheet('fixture'); sheet.addRow(['code', 'name']); sheet.getCell('XFD1048576').value = 'sparse'
  const buffer = Buffer.from(await wb.xlsx.writeBuffer())
  await rejectedWithoutWrites(() => service.importProducts({ fileBuffer: buffer }))
})
const { parseBudgetedRows, preflightZip, LIMITS, importAdmission } = require('../backend/src/modules/import/importBudget')
const express = require('../backend/node_modules/express')
const JSZip = require('../backend/node_modules/jszip')
test('valid templates and settlement text preserve the existing first-sheet contract', async () => {
  const rows = await parseBudgetedRows(Buffer.from('code,name,contact,phone,settlement,credit\nC1,fixture,,,01,500\n'), { entity: 'customers', preserveSettlementLexeme: true })
  assert.equal(rows[1][4], '01')
  for (const [entity, builder] of [['products', service.buildProductTemplate], ['customers', service.buildCustomerTemplate], ['suppliers', service.buildSupplierTemplate]]) {
    const template = await builder()
    const parsed = await parseBudgetedRows(Buffer.from(template.buffer), { entity, preserveSettlementLexeme: true })
    assert.equal(parsed.length, 2)
  }
})
test('价表 CSV 的商品编码和售价保留原始文本和行号，普通导入沿用原类型', async () => {
  const csv = Buffer.from('价表,编码,售价\n2,1,0\n2,"0001","   "\n\n2,12345678901234567890,true\n2,2026-02-03,12.3400\n')
  const rows = await parseBudgetedRows(csv, { entity: 'priceListItems', preserveRowNumbers: true })
  assert.deepEqual(rows[1], ['2', '1', '0'])
  assert.deepEqual(rows[2], ['2', '0001', '   '])
  assert.deepEqual(rows[4], ['2', '12345678901234567890', 'true'])
  assert.deepEqual(rows[5], ['2', '2026-02-03', '12.3400'])
  const stock = await parseBudgetedRows(Buffer.from('商品,仓库,数量\nSKU,2,12.5\n'), { entity: 'stock' })
  assert.deepEqual(stock[1], ['SKU', 2, 12.5])
})
test('期初 CSV 保留原编码与空数量，另可核对旧行是否占用过续传序号', async () => {
  const csv = Buffer.from('商品,仓库,数量\n0001,1,7\n\n01,1,"  "\n,1,3\n2026-08-03,1,0\n')
  const parsed = await parseBudgetedRows(csv, { entity: 'stock', preserveRowNumbers: true })
  assert.deepEqual(parsed.sourceRows[1], ['0001', '1', '7'])
  assert.deepEqual(parsed.sourceRows[3], ['01', '1', '  '])
  assert.deepEqual(parsed.sourceRows[4], ['', '1', '3'])
  assert.deepEqual(parsed.sourceRows[5], ['2026-08-03', '1', '0'])
  assert.equal(parsed.legacyRows[1][0], 1)
  assert.ok(!parsed.legacyRows[4][0])
})

test('价表 XLSX 保留数值和文本的区别，任何列的公式都不能拿缓存当原值', async () => {
  const wb = new ExcelJS.Workbook()
  const sheet = wb.addWorksheet('价格表明细')
  sheet.addRows([
    ['价格表ID*', '商品编码*', '销售价*'],
    [2, '0001', 0],
    [2, '12345678901234567890', '12.3400'],
    [2, 1, true],
    [{ formula: '1+1', result: 2 }, { formula: '"SKU"', result: 'SKU' }, { formula: '2+3', result: 71.5 }],
    [2, new Date('2026-02-03T00:00:00Z'), { formula: '2+3' }],
  ])
  sheet.getCell('B4').numFmt = '0000'
  sheet.getCell('C8').value = 0
  const rows = await parseBudgetedRows(Buffer.from(await wb.xlsx.writeBuffer()), { entity: 'priceListItems', preserveRowNumbers: true })
  assert.deepEqual(rows[1], [2, '0001', 0])
  assert.deepEqual(rows[2], [2, '12345678901234567890', '12.3400'])
  assert.deepEqual(rows[3], [2, 1, true])
  for (const cell of [...rows[4], rows[5][2]]) assert.deepEqual(cell, { formula: true })
  assert.ok(rows[5][1] instanceof Date)
  assert.equal(rows[7][2], 0)
})
test('下载的价格表模板将编码列预设为文本，不改变三列表头和其他列类型', async () => {
  const template = await service.buildPriceListTemplate()
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(template.buffer)
  const sheet = wb.worksheets[0]
  assert.deepEqual(sheet.getRow(1).values.slice(1), ['价格表ID*', '商品编码*', '销售价*'])
  assert.equal(sheet.getColumn(2).numFmt, '@')
  assert.notEqual(sheet.getColumn(1).numFmt, '@')
  assert.notEqual(sheet.getColumn(3).numFmt, '@')
})
test('价表专属解析仍在进入事务前拒绝超行、超列和超长文本', async () => {
  for (const csv of ['价表,编码,售价\n' + '1,A,2\n'.repeat(1001), '价格表,编码,售价\n2,A,0,x', '价格表,编码,售价\n2,' + '0'.repeat(2049) + ',0']) {
    await rejectedWithoutWrites(() => service.importPriceListItems({ fileBuffer: Buffer.from(csv) }))
  }
})
test('CSV record strings, rows, and columns accept their precise boundaries', async () => {
  const text = 'x'.repeat(2048)
  const csv = 'code,name\n' + Array.from({ length: 1000 }, (_, i) => `C${i},${i ? 'fixture' : text}`).join('\n')
  const rows = await parseBudgetedRows(Buffer.from(csv), { entity: 'customers', preserveSettlementLexeme: true })
  assert.equal(rows.length, 1001); assert.equal(rows[1][1].length, 2048)
})
test('ZIP directory entry count is bounded before launching parser', async () => {
  const zip = new JSZip(); for (let i = 0; i <= LIMITS.zipEntries; i++) zip.file(`x${i}`, 'fixture')
  const packed = await zip.generateAsync({ type: 'nodebuffer' })
  assert.throws(() => preflightZip(packed), e => e.code === 'IMPORT_BUDGET_EXCEEDED')
})
test('declared expanded size cannot hide a larger actual inflation', async () => {
  const wb = new ExcelJS.Workbook(); wb.addWorksheet('fixture').addRows([['code','name'], ['C1','fixture']])
  const packed = Buffer.from(await wb.xlsx.writeBuffer()), entries = preflightZip(packed)
  const target = entries.find(e => e.name === 'xl/sharedStrings.xml')
  let off = packed.readUInt32LE(packed.length - 6)
  // Find the central directory independently of the returned data ranges.
  for (let i = 0; i < packed.length - 46; i++) if (packed.readUInt32LE(i) === 0x02014b50) {
    const n = packed.readUInt16LE(i + 28)
    if (packed.subarray(i + 46, i + 46 + n).toString() === target.name) { off = i; break }
  }
  packed.writeUInt32LE(1, off + 24)
  const local = packed.readUInt32LE(off + 42); packed.writeUInt32LE(1, local + 22)
  await assert.rejects(parseBudgetedRows(packed, { entity: 'customers' }), e => ['IMPORT_BUDGET_EXCEEDED', 'IMPORT_FILE_INVALID'].includes(e.code))
})
test('parser concurrency rejects excess work and releases slots after success and timeout', async () => {
  const data = Buffer.from('code,name\nC1,fixture\n')
  const first = parseBudgetedRows(data, { entity: 'customers' }), second = parseBudgetedRows(data, { entity: 'customers' })
  await assert.rejects(parseBudgetedRows(data, { entity: 'customers' }), e => e.code === 'IMPORT_BUSY')
  await Promise.all([first, second])
  await assert.rejects(parseBudgetedRows(data, { entity: 'customers', timeoutMs: 1 }), e => e.code === 'IMPORT_BUDGET_EXCEEDED')
  assert.equal((await parseBudgetedRows(data, { entity: 'customers' })).length, 2)
})
test('real fork launch failure closes both parser slots and a later valid fork succeeds', async () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
  const childProcess = require('node:child_process'), { createRequire } = require('node:module')
  const filename = require.resolve('../backend/src/modules/import/importBudget')
  const localRequire = createRequire(filename), isolated = { exports: {} }
  let failStart = true
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: id => id === 'node:child_process' ? { fork: (file, args, options) => childProcess.fork(file, args, {
      ...options, ...(failStart ? { execPath: path.join(__dirname, 'does-not-exist-import-node') } : {}),
    }) } : localRequire(id),
    module: isolated, __dirname: path.dirname(filename), Buffer, process, setTimeout, clearTimeout,
  }, { filename })
  const parse = isolated.exports.parseBudgetedRows
  const data = Buffer.from('code,name\nC1,fixture\n')
  let timer
  const failed = await Promise.race([
    Promise.allSettled([parse(data, { entity: 'customers' }), parse(data, { entity: 'customers' })]),
    new Promise(resolve => { timer = setTimeout(() => resolve('launch error never settled on close'), 500) }),
  ]).finally(() => clearTimeout(timer))
  assert.ok(Array.isArray(failed), String(failed))
  assert.equal(failed.length, 2)
  assert.ok(failed.every(r => r.status === 'rejected' && r.reason.code === 'IMPORT_FILE_INVALID'))
  failStart = false
  assert.equal((await parse(data, { entity: 'customers' })).length, 2, 'neither failed launch consumes a parser slot')
})
test('HTTP admission rejects before allocation and releases both completed and aborted requests', async () => {
  const app = express(); let releases = [], entered = 0
  app.post('/import', importAdmission, (_req, res) => { entered++; releases.push(() => { if (!res.writableEnded && !res.destroyed) res.json({ ok: true }) }) })
  app.use((e, _req, res, _next) => res.status(e.statusCode).json({ code: e.code }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const url = `http://127.0.0.1:${server.address().port}/import`
  const waitEntered = async n => { for (let i = 0; i < 100 && entered < n; i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.equal(entered, n) }
  const abort = new AbortController()
  try {
    const first = fetch(url, { method: 'POST', signal: abort.signal }).catch(e => e)
    const second = fetch(url, { method: 'POST' })
    await waitEntered(2)
    const rejected = await fetch(url, { method: 'POST' }); assert.equal(rejected.status, 429)
    abort.abort(); await first; await new Promise(resolve => setTimeout(resolve, 20))
    const third = fetch(url, { method: 'POST' }); await waitEntered(3)
    releases[1](); releases[2](); assert.equal((await second).status, 200); assert.equal((await third).status, 200)
  } finally { for (const release of releases) release(); await new Promise(resolve => server.close(resolve)) }
})

test('知识解析同步启动失败不占名额，恢复后仍限制两个真实解析进程', async () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
  const childProcess = require('node:child_process'), { createRequire } = require('node:module')
  const filename = require.resolve('../backend/src/modules/knowledge/knowledge.parser')
  const localRequire = createRequire(filename), isolated = { exports: {} }
  let attempts = 0
  function fork(...args) {
    attempts++
    if (attempts <= 2) throw new Error('synthetic synchronous fork failure')
    return childProcess.fork(...args)
  }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: id => id === 'node:child_process' ? { fork } : localRequire(id),
    module: isolated, __dirname: path.dirname(filename), Buffer, process, setTimeout, clearTimeout,
  }, { filename })
  const parser = isolated.exports
  const data = await parser.buildCategoryImportTemplateBuffer([{ id: 1, name: '样例', level: 1, path: '', status: 1 }])
  const parse = () => parser.parseUploadedFile('small.xlsx', data)
  for (let i = 0; i < 2; i++) await assert.rejects(parse(), /synthetic synchronous fork failure/)
  const results = await Promise.allSettled([parse(), parse(), parse()])
  assert.deepEqual(results.map(r => r.value?.parseStatus || r.reason?.code), ['ready', 'ready', 'KB_PARSE_BUSY'])
  assert.equal(attempts, 4)
  assert.equal((await parse()).parseStatus, 'ready')
})
test('knowledge parser parses valid XLSX in isolated worker and rejects high-ratio ZIP bombs before inflation', async () => {
  const kbParser = require('../backend/src/modules/knowledge/knowledge.parser')
  const categories = [{ id: 1, name: '百隆', level: 1, path: '', status: 1 }]
  const templateBuf = await kbParser.buildCategoryImportTemplateBuffer(categories)
  const parsedUpload = await kbParser.parseUploadedFile('kb-template.xlsx', templateBuf)
  assert.equal(parsedUpload.parseStatus, 'ready')
  assert.ok(parsedUpload.chunks.length >= 1)

  const parsedImport = await kbParser.parseCategoryImportWorkbook('kb-template.xlsx', templateBuf, categories)
  assert.equal(parsedImport.errors.length, 0)
  assert.equal(parsedImport.validEntries.length, 1)

  const bombZip = new JSZip()
  bombZip.file('word/document.xml', 'A'.repeat(2 * 1024 * 1024))
  const bombBuf = await bombZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } })
  await assert.rejects(kbParser.parseUploadedFile('bomb.docx', bombBuf), e => e.code === 'KB_FILE_BUDGET_EXCEEDED')
  await assert.rejects(kbParser.parseUploadedFile('bomb.xlsx', bombBuf), e => e.code === 'KB_FILE_BUDGET_EXCEEDED')
  await assert.rejects(kbParser.parseCategoryImportWorkbook('bomb.xlsx', bombBuf, categories), e => e.code === 'KB_FILE_BUDGET_EXCEEDED')
})
