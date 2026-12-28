'use strict'
/**
 * 导出 Excel 的单元格格式回归（纯函数 + exceljs，无数据库）。
 *
 * 2026-09-16：生产导出的日期列曾是 exceljs 默认的 `mm-dd-yy`（英文习惯），
 * 而同一份表里用 DATE_FORMAT 生成的字符串列是 `yyyy-mm-dd HH:mm`，两种格式并存；
 * 「创建时间」还因为被 DATE_FORMAT 成字符串而在 Excel 里无法排序/筛选。
 *
 * 现行规则：`fillSheet`（普通导出与多 sheet 导出共用）遇到 Date 值统一指定数字格式——
 * 纯日期 `yyyy-mm-dd`、带时分秒 `yyyy-mm-dd hh:mm`，**保留日期单元格类型**，
 * 从而在 Excel 里可排序可筛选；已是字符串的列原样输出，不二次处理。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const ExcelJS = require(path.join(__dirname, '../backend/node_modules/exceljs'))
const { exportXlsx, exportStatementXlsx } = require('../backend/src/utils/excelExport')

/** 收集导出流为 Buffer 的假响应对象 */
function fakeRes() {
  const chunks = []
  return {
    chunks,
    setHeader() {},
    end() {},
    on() {}, once() {}, emit() {}, removeListener() {},
    writable: true,
    write(chunk) { chunks.push(Buffer.from(chunk)); return true },
  }
}

async function exportToWorksheet(columns, rows) {
  const res = fakeRes()
  await exportXlsx(res, 'test', 'S', columns, rows)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.concat(res.chunks))
  return wb.worksheets[0]
}

const COLUMNS = [
  { header: '销售日期', key: 'd', width: 14 },
  { header: '创建时间', key: 't', width: 20 },
  { header: '已格式化文本', key: 's', width: 20 },
]

test('日期列写成日期单元格，并指定 yyyy-mm-dd / yyyy-mm-dd hh:mm 数字格式', async () => {
  const ws = await exportToWorksheet(COLUMNS, [
    { d: new Date('2026-09-16T00:00:00+08:00'), t: new Date('2026-09-16T19:55:00+08:00'), s: '2026-09-16 19:55' },
  ])
  const row = ws.getRow(2)

  const dateCell = row.getCell(1)
  assert.equal(dateCell.type, 4, '纯日期应是日期类型单元格（type=4），不是文本')
  assert.equal(dateCell.numFmt, 'yyyy-mm-dd', `纯日期格式应为 yyyy-mm-dd，实际 ${dateCell.numFmt}`)

  const timeCell = row.getCell(2)
  assert.equal(timeCell.type, 4, '带时间的日期应是日期类型单元格')
  assert.equal(timeCell.numFmt, 'yyyy-mm-dd hh:mm', `带时间格式应为 yyyy-mm-dd hh:mm，实际 ${timeCell.numFmt}`)

  // 已经是字符串的列原样输出（DATE_FORMAT 生成的那些列不应被二次处理）
  const textCell = row.getCell(3)
  assert.equal(textCell.value, '2026-09-16 19:55')
  assert.equal(textCell.numFmt, undefined, '字符串列不应被赋予日期格式')
})

test('零时刻的日期不为它加时分（避免纯日期列显示成 00:00）', async () => {
  const ws = await exportToWorksheet(COLUMNS, [
    { d: new Date('2026-01-01T00:00:00+08:00'), t: new Date('2026-01-01T00:00:00+08:00'), s: '' },
  ])
  const row = ws.getRow(2)
  assert.equal(row.getCell(1).numFmt, 'yyyy-mm-dd')
  assert.equal(row.getCell(2).numFmt, 'yyyy-mm-dd', '午夜时刻视为纯日期')
})

test('非日期值不被打扰（金额/字符串保持原值与原类型）', async () => {
  const ws = await exportToWorksheet([{ header: '金额', key: 'amt', width: 14 }], [{ amt: 358.43 }])
  const cell = ws.getRow(2).getCell(1)
  assert.equal(cell.value, 358.43)
  assert.equal(cell.numFmt, undefined)
})

test('资料名称地址按列选择换行且留足行高，完整值和其他列格式保持', async () => {
  const profile = { name: '𠮷'.repeat(100), address: '长地址'.repeat(66) + '尾字', amount: 358.43 }
  const ws = await exportToWorksheet([
    { header: '客户', key: 'name', width: 24, wrapText: true },
    { header: '地址', key: 'address', width: 30, wrapText: true },
    { header: '金额', key: 'amount', width: 14 },
  ], [profile])
  const row = ws.getRow(2)
  assert.equal(row.getCell(1).value, profile.name)
  assert.equal(row.getCell(2).value, profile.address)
  assert.equal(row.getCell(1).alignment?.wrapText, true)
  assert.equal(row.getCell(2).alignment?.wrapText, true)
  assert.ok(row.height >= 100, '200字符地址必须有多行空间')
  assert.equal(row.getCell(3).value, profile.amount)
  assert.notEqual(row.getCell(3).alignment?.wrapText, true)
})

test('正式对账单的长单位抬头完整换行，不固定20pt裁切', async () => {
  const res = fakeRes(); const name = '𠮷'.repeat(100)
  await exportStatementXlsx(res, { title: '客户对账单', partyLabel: '客户', partyName: name, statementNo: 'ST-TEST', periodStart: '2031-01-01', periodEnd: '2031-01-31' }, [])
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.concat(res.chunks))
  const ws = wb.worksheets[0]
  assert.equal(ws.getCell('A2').value, `客户：${name}`)
  assert.equal(ws.getCell('A2').alignment.wrapText, true)
  assert.ok(ws.getRow(2).height > 20)
})

test('北京午夜及正午写入确切 Excel 日期序列号', async () => {
  const midnight = new Date('2026-07-01T00:00:00+08:00')
  const noon = new Date('2026-07-01T12:00:00+08:00')
  const ws = await exportToWorksheet(COLUMNS, [{ d:midnight, t:noon }])
  const serial = address => 25569 + ws.getCell(address).value.getTime() / 86400000
  assert.equal(serial('A2'), 46204)
  assert.equal(serial('B2'), 46204.5)
  const { ymd } = require('../backend/src/utils/excelExport')
  assert.equal(ymd(midnight), '2026-07-01')
  assert.equal(ymd('2026-07-01'), '2026-07-01')
})

// 真实路径负责 SQL、限额及表格生成，夹具只替代 MySQL 并模拟读取期间的并发写入。
function tradeExport(kind, { initial = 1, detailCount, failRead = false, failRollback = false } = {}) {
  const { readFileSync } = require('node:fs')
  const { createRequire } = require('node:module')
  const { runInNewContext } = require('node:vm')
  const load = (name, overrides) => {
    const filename = require.resolve('../backend/src/modules/' + name)
    const localRequire = createRequire(filename)
    const module = { exports: {} }
    runInNewContext(readFileSync(filename, 'utf8'), {
      module, require: id => overrides[id] ?? localRequire(id),
    }, { filename })
    return module.exports
  }
  const events = [], reads = []
  const cancelled = kind === 'Sale' ? 5 : 4
  let liveCount = initial, snapshot
  const read = async (sql, params, onConnection) => {
    if (!sql.trim().startsWith('SELECT')) {
      events.push(sql)
      if (sql === 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY') snapshot = liveCount
      return [[]]
    }
    reads.push({ sql, params, onConnection })
    const count = onConnection ? snapshot : liveCount
    if (sql.includes(' AS line_count')) {
      liveCount = 0
      return [[{ order_count: 1, line_count: String(count) }]]
    }
    if (failRead) throw new Error('synthetic read error')
    if (!sql.includes(' AS order_id')) return [[]]
    const cancelledOnly = sql.includes('o.status = ?') && params.includes(cancelled)
    return [Array(detailCount ?? count).fill({
      order_id: 42, product_id: 88, status_name: cancelledOnly ? '已取消' : '草稿',
      quantity: 1.25, unit_price: 12, amount: 15,
    })]
  }
  const pool = {
    query: (sql, params) => read(sql, params, false),
    getConnection: async () => ({
      query: (sql, params) => read(sql, params, true),
      commit: async () => events.push('commit'),
      rollback: async () => { events.push('rollback'); if (failRollback) throw new Error('synthetic rollback error') },
      release: () => events.push('release'),
      destroy: () => events.push('destroy'),
    }),
  }
  const reports = load('reports/reports.trade', { '../../config/db': { pool } })
  const published = load('reports/reports.service', {
    './reports.trade': reports, './reports.metrics': {}, './reports.trends': {}, './reports.profile': {},
  })
  const service = load('export/export.analytics', { '../reports/reports.service': reports })
  return { events, reads, cancelled,
    run: service['get' + kind + 'TradeExportPayload'],
    preview: reports['query' + kind + 'Trade'], published: published['query' + kind + 'Trade'] }
}

for (const kind of ['Sale', 'Purchase']) {
  test(kind + ' 预览禁止将小数及非数字传入 LIMIT，拒绝时不获取连接', async () => {
    const { published, reads, events } = tradeExport(kind)
    for (const limit of ['1.5', 'Infinity', ['2', '3'], 'abc']) {
      await assert.rejects(published({ limit }), { statusCode: 400, code: 'INVALID_TRADE_LIMIT' })
    }
    assert.equal(reads.length + events.length, 0)
  })

  test(kind + ' 对外贸易预览的六次读取共享快照，明细上限保留 200，不套用整表导出上限', async () => {
    const { published, reads, events } = tradeExport(kind, { initial: 20000, detailCount: 1 })
    const view = await published({ limit: 500, scopeWarehouseIds: [7] })
    assert.equal(view.summary.lineCount, 20000)
    assert.equal(view.details.length, 1)
    assert.equal(reads.length, 6)
    assert.ok(reads.every(r => r.onConnection && r.params[0][0] === 7))
    assert.equal(reads.at(-1).params.at(-1), 200)
    assert.deepEqual(events, ['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY', 'commit', 'release'])
    const error = tradeExport(kind, { failRead: true })
    await assert.rejects(error.published({}), /synthetic read error/)
    assert.deepEqual(error.events.slice(2), ['rollback', 'release'])
  })

  test(kind + ' 导出摘要区分整单与部分履约，表头和汇总位置不变', async () => {
    const { run } = tradeExport(kind)
    const payload = await run({})
    const res = fakeRes()
    await require('../backend/src/utils/excelExport').exportMultiSheetXlsx(res, payload.filename, payload.sheets)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.concat(res.chunks))
    const sheet = wb.worksheets[0]
    assert.match(sheet.getCell('B1').text, kind === 'Sale' ? /数量含部分发货.*金额仅计整单已出库/ : /按结案订单原行.*含短收结案.*实际入库.*应付/)
    assert.equal(sheet.getCell('B3').text, '1 单 / 1 行')
  })
  test(kind + ' 导出六个查询同一只读快照，日期及授权范围相同，显式已取消时表头符合明细', async () => {
    const { run, events, reads, cancelled } = tradeExport(kind)
    const payload = await run({ status: String(cancelled), scopeWarehouseIds: [11, 12], startDate: '2024-02-29', endDate: '2024-03-01' })
    assert.deepEqual(events, ['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY', 'commit', 'release'])
    assert.equal(reads.length, 6)
    for (const { sql, params, onConnection } of reads) {
      assert.equal(onConnection, true)
      assert.equal((sql.match(/\?/g) || []).length, params.length)
      const scopes = kind === 'Sale' ? [[11, 12], [11, 12]] : [[11, 12]]
      assert.deepEqual(Array.from(params).slice(0, scopes.length + 3), [...scopes, cancelled, '2024-02-29 00:00:00', '2024-03-01'])
    }
    const res = fakeRes()
    await require('../backend/src/utils/excelExport').exportMultiSheetXlsx(res, payload.filename, payload.sheets)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.concat(res.chunks))
    const sheet = wb.worksheets[0]
    assert.match(sheet.getCell('B1').text, /仅含已取消/)
    assert.equal(sheet.getCell('B2').text, '2024-02-29 至 2024-03-01')
    assert.equal(sheet.getCell('B3').text, '1 单 / 1 行')
    assert.equal(sheet.getCell('D8').text, '已取消')
  })

  test(kind + ' 导出不接受不可能、丢失或倒置的日期边界，单边过滤和无日期保留', async () => {
    const { run, reads } = tradeExport(kind)
    for (const opts of [{startDate: '2026/02/01'}, {endDate: '2026-02-29'}, {startDate: '2026-04-31'},
      {startDate: '2026-02-02', endDate: '2026-02-01'}]) {
      await assert.rejects(run(opts), { statusCode: 400, code: 'INVALID_TRADE_DATE_RANGE' })
    }
    assert.equal(reads.length, 0)
    const { run: since, reads: queries } = tradeExport(kind)
    const data = await since({ startDate: ' 2026-02-01 ', endDate: '', scopeWarehouseIds: [] })
    assert.ok(queries.every(q => q.sql.includes('1=0') && q.params[0] === '2026-02-01 00:00:00'))
    assert.match(data.sheets[0].summaryRows[0][1], /不含已取消/)
    assert.equal(data.sheets[0].summaryRows[1][1], '自 2026-02-01 起')
    const until = tradeExport(kind)
    const oldest = await until.run({ endDate: '9999-12-31' })
    assert.equal(oldest.sheets[0].summaryRows[1][1], '截至 9999-12-31')
    assert.ok(until.reads.every(q => q.sql.includes('o.created_at <= ?') && q.params[0] === '9999-12-31 23:59:59.999999'))
    const empty = await tradeExport(kind, {initial: 0}).run({})
    assert.equal(empty.sheets[0].summaryRows[1][1], '全部期间')
    assert.equal(empty.sheets[0].rows.length, 0)
  })

  test(kind + ' 恰好一万行完整，汇总超限只查一次，明细涨超限和滞后缺失均拒绝', async () => {
    const full = tradeExport(kind, {initial: 10000})
    assert.equal((await full.run({})).sheets[0].rows.length, 10000)
    for (const [opts, code, count] of [
      [{initial: 10001}, 'EXPORT_ROW_LIMIT_EXCEEDED', 1],
      [{detailCount: 10001}, 'EXPORT_ROW_LIMIT_EXCEEDED', 6],
      [{detailCount: 0}, 'EXPORT_DATA_CHANGED', 6],
      [{detailCount: 2}, 'EXPORT_DATA_CHANGED', 6],
    ]) {
      const {run, reads, events} = tradeExport(kind, opts)
      await assert.rejects(run({}), {code})
      assert.equal(reads.length, count)
      assert.deepEqual(events.slice(-2), ['rollback', 'release'])
    }
  })

  test(kind + ' 导出异常时回滚释放，回滚失败销毁连接并保留首个错误，预览仍按普通限量查询', async () => {
    for (const failRollback of [true, false]) {
      const {run, events} = tradeExport(kind, {failRead: true, failRollback})
      await assert.rejects(run({}), /synthetic read error/)
      assert.deepEqual(events.slice(2), ['rollback', failRollback ? 'destroy' : 'release'])
    }
    const {preview, reads, events} = tradeExport(kind, {initial: 20000})
    await preview({limit: 500})
    assert.equal(events.length, 0)
    assert.ok(reads.every(r => !r.onConnection))
    assert.equal(reads.at(-1).params.at(-1), 200)
  })
}
