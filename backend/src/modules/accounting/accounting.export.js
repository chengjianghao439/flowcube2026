/**
 * 会计凭证导出（文档 10 · Phase 1）。复用 exceljs。
 * 模板层：format='generic' 通用记账凭证（清晰、通用可读，可再另存导入）；
 *   format='kingdee' 金蝶 KIS 风格列。当前仅这两档（用户 2026-08-09 决定不接用友）。
 * 原凭证与红字必须成对导出，与总账同口径全量纳入，反向分录自然相抵；
 * 不能剔除 status=3 的原凭证，否则人工冲销及自动来源修订都会导出错误净额。
 */
const ExcelJS = require('exceljs')
const { pool } = require('../../config/db')

function dateStr(v) {
  if (!v) return ''
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
  }
  return String(v).slice(0, 10)
}

async function fetchRows(period, companyId = 1) {
  const where = ['v.company_id = ?']
  const params = [companyId]
  if (period) { where.push('v.period = ?'); params.push(String(period)) }
  const [rows] = await pool.query(
    `SELECT v.voucher_no, v.voucher_date, v.summary AS v_summary, v.source_no,
            e.line_no, e.account_code, e.account_name, e.direction, e.amount,
            e.summary AS e_summary, e.aux_name
       FROM acct_vouchers v
       JOIN acct_voucher_entries e ON e.voucher_id = v.id
      WHERE ${where.join(' AND ')}
      ORDER BY v.voucher_date ASC, v.id ASC, e.line_no ASC`,
    params,
  )
  return rows
}

function styleHeader(row) {
  row.font = { bold: true }
  row.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3F8' } } })
}

function buildGeneric(wb, rows) {
  const ws = wb.addWorksheet('记账凭证')
  ws.columns = [
    { header: '日期', key: 'date', width: 12 },
    { header: '凭证号', key: 'no', width: 16 },
    { header: '摘要', key: 'exp', width: 28 },
    { header: '科目编码', key: 'code', width: 12 },
    { header: '科目名称', key: 'name', width: 16 },
    { header: '借方金额', key: 'debit', width: 14 },
    { header: '贷方金额', key: 'credit', width: 14 },
    { header: '往来单位', key: 'aux', width: 18 },
  ]
  styleHeader(ws.getRow(1))
  for (const r of rows) {
    const row = ws.addRow({
      date: dateStr(r.voucher_date),
      no: r.voucher_no,
      exp: r.e_summary || r.v_summary || '',
      code: r.account_code,
      name: r.account_name,
      debit: r.direction === 1 ? Number(r.amount) : null,
      credit: r.direction === 2 ? Number(r.amount) : null,
      aux: r.aux_name || '',
    })
    row.getCell('debit').numFmt = '#,##0.00'
    row.getCell('credit').numFmt = '#,##0.00'
  }
}

function buildKingdee(wb, rows) {
  const ws = wb.addWorksheet('凭证')
  // 金蝶 KIS 凭证导入常用列（不同版本略有差异，作为可编辑起点模板）
  ws.columns = [
    { header: '日期', key: 'date', width: 12 },
    { header: '凭证字', key: 'group', width: 8 },
    { header: '凭证号', key: 'num', width: 12 },
    { header: '分录号', key: 'entry', width: 8 },
    { header: '摘要', key: 'exp', width: 28 },
    { header: '科目代码', key: 'code', width: 12 },
    { header: '币别', key: 'cy', width: 8 },
    { header: '汇率', key: 'rate', width: 8 },
    { header: '方向', key: 'dc', width: 6 },
    { header: '金额', key: 'amount', width: 14 },
    { header: '往来单位', key: 'aux', width: 18 },
  ]
  styleHeader(ws.getRow(1))
  let curNo = null
  let entryId = 0
  for (const r of rows) {
    if (r.voucher_no !== curNo) { curNo = r.voucher_no; entryId = 0 }
    entryId += 1
    const num = (r.voucher_no || '').split('-').pop() || ''
    const row = ws.addRow({
      date: dateStr(r.voucher_date),
      group: '记',
      num,
      entry: entryId,
      exp: r.e_summary || r.v_summary || '',
      code: r.account_code,
      cy: 'RMB',
      rate: 1,
      dc: r.direction === 1 ? '借' : '贷',
      amount: Number(r.amount),
      aux: r.aux_name || '',
    })
    row.getCell('amount').numFmt = '#,##0.00'
  }
}

async function exportVouchers({ period, format = 'generic', companyId = 1 }) {
  const rows = await fetchRows(period, companyId)
  const wb = new ExcelJS.Workbook()
  wb.creator = 'FlowCube'
  if (format === 'kingdee') buildKingdee(wb, rows)
  else buildGeneric(wb, rows)
  const buffer = await wb.xlsx.writeBuffer()
  const fname = `凭证导出_${period || '全部'}_${format === 'kingdee' ? '金蝶KIS' : '通用'}.xlsx`
  return { buffer, filename: fname, rowCount: rows.length }
}

async function exportFinancialReport({ type = 'trial-balance', period, companyId = 1, accountCode = '1122' }) {
  const ledgerSvc = require('./accounting.ledger.service')
  const wb = new ExcelJS.Workbook()
  wb.creator = 'FlowCube'
  const t = String(type || 'trial-balance')
  let fname = `财务报表_${period || ''}.xlsx`
  if (t === 'trial-balance') {
    const data = await ledgerSvc.getTrialBalance({ period, companyId })
    const ws = wb.addWorksheet('科目余额表')
    ws.columns = [
      { header: '科目编码', key: 'code', width: 14 },
      { header: '科目名称', key: 'name', width: 22 },
      { header: '类别', key: 'cat', width: 12 },
      { header: '期初借方', key: 'od', width: 14 },
      { header: '期初贷方', key: 'oc', width: 14 },
      { header: '本期借方', key: 'pd', width: 14 },
      { header: '本期贷方', key: 'pc', width: 14 },
      { header: '期末借方', key: 'cd', width: 14 },
      { header: '期末贷方', key: 'cc', width: 14 },
    ]
    styleHeader(ws.getRow(1))
    for (const r of data.list) {
      const row = ws.addRow({
        code: r.code, name: r.name, cat: r.categoryName,
        od: r.openingDebit, oc: r.openingCredit,
        pd: r.periodDebit, pc: r.periodCredit,
        cd: r.closingDebit, cc: r.closingCredit,
      })
      ;['od', 'oc', 'pd', 'pc', 'cd', 'cc'].forEach(k => { row.getCell(k).numFmt = '#,##0.00' })
    }
    const tot = ws.addRow({
      code: '合计', name: '', cat: '',
      od: data.totals.openingDebit, oc: data.totals.openingCredit,
      pd: data.totals.periodDebit, pc: data.totals.periodCredit,
      cd: data.totals.closingDebit, cc: data.totals.closingCredit,
    })
    tot.font = { bold: true }
    fname = `科目余额表_${period}.xlsx`
  } else if (t === 'balance-sheet') {
    const data = await ledgerSvc.getBalanceSheet({ period, companyId })
    const ws = wb.addWorksheet('资产负债表')
    ws.columns = [
      { header: '分类', key: 'side', width: 12 },
      { header: '科目编码', key: 'code', width: 14 },
      { header: '项目名称', key: 'name', width: 28 },
      { header: '年初余额', key: 'ys', width: 16 },
      { header: '期末余额', key: 'amt', width: 16 },
    ]
    styleHeader(ws.getRow(1))
    const addSide = (side, arr, totAmt, totYs) => {
      for (const r of arr) {
        const row = ws.addRow({ side, code: r.code, name: r.name, ys: r.yearStartAmount ?? 0, amt: r.amount })
        row.getCell('ys').numFmt = '#,##0.00'
        row.getCell('amt').numFmt = '#,##0.00'
      }
      const tr = ws.addRow({ side, code: '', name: `${side}合计`, ys: totYs, amt: totAmt })
      tr.font = { bold: true }
    }
    addSide('资产', data.assets, data.assetTotal, data.yearStartTotals?.assetTotal ?? 0)
    addSide('负债', data.liabilities, data.liabTotal, data.yearStartTotals?.liabTotal ?? 0)
    addSide('所有者权益', data.equity, data.equityTotal, data.yearStartTotals?.equityTotal ?? 0)
    fname = `资产负债表_${period}.xlsx`
  } else if (t === 'income') {
    const data = await ledgerSvc.getIncomeStatement({ period, companyId })
    const ws = wb.addWorksheet('利润表')
    ws.columns = [
      { header: '项目', key: 'name', width: 32 },
      { header: '本月金额', key: 'amt', width: 16 },
      { header: '本年累计金额', key: 'ytd', width: 16 },
    ]
    styleHeader(ws.getRow(1))
    for (const r of data.rows) {
      const row = ws.addRow({ name: r.name, amt: r.amount, ytd: r.ytdAmount ?? r.amount })
      if (r.bold) row.font = { bold: true }
      row.getCell('amt').numFmt = '#,##0.00'
      row.getCell('ytd').numFmt = '#,##0.00'
    }
    fname = `利润表_${period}.xlsx`
  } else if (t === 'cash-flow') {
    const data = await ledgerSvc.getCashFlow({ period, companyId })
    const ws = wb.addWorksheet('现金流量表')
    ws.columns = [
      { header: '项目', key: 'name', width: 34 },
      { header: '本期金额', key: 'amt', width: 16 },
    ]
    styleHeader(ws.getRow(1))
    for (const r of data.rows) {
      const row = ws.addRow({ name: r.name, amt: r.amount })
      if (r.bold) row.font = { bold: true }
      row.getCell('amt').numFmt = '#,##0.00'
    }
    fname = `现金流量表_${period}.xlsx`
  } else if (t === 'aux') {
    const data = await ledgerSvc.getAuxLedger({ period, companyId, accountCode })
    const ws = wb.addWorksheet('往来辅助余额表')
    ws.columns = [
      { header: '往来单位', key: 'auxName', width: 26 },
      { header: '期初余额', key: 'opening', width: 14 },
      { header: '本期借方', key: 'debit', width: 14 },
      { header: '本期贷方', key: 'credit', width: 14 },
      { header: '期末余额', key: 'closing', width: 14 },
    ]
    styleHeader(ws.getRow(1))
    for (const r of data.list) {
      const row = ws.addRow({
        auxName: r.auxName, opening: r.openingBalance, debit: r.periodDebit, credit: r.periodCredit, closing: r.closingBalance,
      })
      ;['opening', 'debit', 'credit', 'closing'].forEach(k => { row.getCell(k).numFmt = '#,##0.00' })
    }
    fname = `往来辅助余额表_${accountCode}_${period}.xlsx`
  }
  const buffer = await wb.xlsx.writeBuffer()
  return { buffer, filename: fname }
}

module.exports = { exportVouchers, exportFinancialReport }
