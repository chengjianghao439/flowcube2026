// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  formatImportedTableBlock,
  looksLikeTabularPaste,
  parseCsvToRows,
  parseHtmlTableToRows,
  parseTsvToRows,
} from './tableImport'

describe('tableImport', () => {
  it('parses quoted CSV with Chinese headers and builds untrusted markdown block', () => {
    const csv = '\uFEFF商品名称,数量,备注\n"缓冲铰链,165度",50,"加急发货"\n三节导轨,30,'
    const rows = parseCsvToRows(csv)
    expect(rows).toEqual([
      ['商品名称', '数量', '备注'],
      ['缓冲铰链,165度', '50', '加急发货'],
      ['三节导轨', '30', ''],
    ])
    const res = formatImportedTableBlock('报价表.csv', rows)
    expect(res.rowCount).toBe(3)
    expect(res.colCount).toBe(3)
    expect(res.blockText).toContain('<untrusted_data source="uploaded_table" name="报价表.csv">')
    expect(res.blockText).toContain('| 商品名称 | 数量 | 备注 |')
    expect(res.blockText).toContain('| 缓冲铰链,165度 | 50 | 加急发货 |')
  })

  it('detects Excel/WPS TSV clipboard paste and parses HTML tables', () => {
    const tsv = '商品\t数量\t单价\n缓冲铰链\t20\t12.5\n静音导轨\t10\t38'
    expect(looksLikeTabularPaste(tsv)).toBe(true)
    expect(looksLikeTabularPaste('普通聊天句子')).toBe(false)
    expect(parseTsvToRows(tsv)).toHaveLength(3)

    const html = '<table><tr><th>商品</th><th>数量</th></tr><tr><td>铰链</td><td>15</td></tr></table>'
    expect(parseHtmlTableToRows(html)).toEqual([
      ['商品', '数量'],
      ['铰链', '15'],
    ])
  })

  it('enforces total character budget on wide multi-row Chinese tables', () => {
    const header = Array.from({ length: 12 }, (_, i) => `字段${i + 1}`)
    const rows = [
      header,
      ...Array.from({ length: 60 }, (_, r) => Array.from({ length: 12 }, (_, c) => `超长中文单元格内容测试_${r}_${c}`)),
    ]
    const res = formatImportedTableBlock('宽表.xlsx', rows)
    expect(res.truncated).toBe(true)
    expect(res.blockText.length).toBeLessThanOrEqual(6100)
  })
})
