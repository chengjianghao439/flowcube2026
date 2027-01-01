// @vitest-environment jsdom
import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  decodeSpreadsheetText,
  formatImportedTableBlock,
  looksLikeTabularPaste,
  parseCsvToRows,
  parseHtmlTableToRows,
  parseTsvToRows,
  parseXlsxBufferToRows,
} from './tableImport'

function buildMinimalZip(files: Array<{ name: string; content: string; compress?: boolean }>): ArrayBuffer {
  const encoder = new TextEncoder()
  const localParts: Uint8Array[] = []
  const cdParts: Uint8Array[] = []
  let offset = 0

  for (const file of files) {
    const nameBytes = encoder.encode(file.name)
    const raw = Buffer.from(file.content, 'utf8')
    const compress = file.compress !== false
    const data = compress ? deflateRawSync(raw) : raw
    const method = compress ? 8 : 0

    const local = new Uint8Array(30 + nameBytes.length + data.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(8, method, true)
    lv.setUint32(18, data.length, true)
    lv.setUint32(22, raw.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    local.set(data, 30 + nameBytes.length)
    localParts.push(local)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(10, method, true)
    cv.setUint32(20, data.length, true)
    cv.setUint32(24, raw.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    cdParts.push(cd)

    offset += local.length
  }

  const cdSize = cdParts.reduce((sum, p) => sum + p.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, files.length, true)
  ev.setUint16(10, files.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)

  const total = offset + cdSize + eocd.length
  const out = new Uint8Array(total)
  let pos = 0
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos)
    pos += part.length
  }
  return out.buffer
}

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

  it('parses large deflated .xlsx (>100KB uncompressed sheet XML) without DecompressionStream deadlock', async () => {
    const rowXml = [
      '<row r="1"><c r="A1" t="inlineStr"><is><t>商品编码</t></is></c><c r="B1" t="inlineStr"><is><t>商品名称</t></is></c><c r="C1" t="inlineStr"><is><t>数量</t></is></c></row>',
      ...Array.from({ length: 600 }, (_, i) => {
        const r = i + 2
        return `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>SP${String(i + 1).padStart(6, '0')}</t></is></c><c r="B${r}" t="inlineStr"><is><t>百隆阻尼缓冲铰链第${i + 1}款大角度全盖说明文案</t></is></c><c r="C${r}"><v>${(i + 1) * 10}</v></c></row>`
      }),
    ].join('')
    const sheetXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`
    expect(sheetXml.length).toBeGreaterThan(100_000)

    const zipBuf = buildMinimalZip([
      { name: 'xl/worksheets/sheet1.xml', content: sheetXml, compress: true },
    ])
    const rows = await parseXlsxBufferToRows(zipBuf)
    expect(rows.length).toBe(601)
    expect(rows[0]).toEqual(['商品编码', '商品名称', '数量'])
    expect(rows[600]).toEqual(['SP000600', '百隆阻尼缓冲铰链第600款大角度全盖说明文案', '6000'])
  })

  it('supports prefixed OOXML tags, uppercase ZIP paths, workbook rels, and excludes phonetic rPh text', async () => {
    const workbookXml = `<?xml version="1.0" encoding="UTF-8"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="报价单" sheetId="1" r:id="rId9"/></x:sheets></x:workbook>`
    const relsXml = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Target="/xl/worksheets/CustomSheet.xml"/></Relationships>`
    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?><x:sst xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:si><x:t>铰链</x:t><x:rPh sb="0" eb="2"><x:t>jiaolian</x:t></x:rPh></x:si><x:si><x:t>数量</x:t></x:si></x:sst>`
    const sheetXml = `<?xml version="1.0" encoding="UTF-8"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="B1" t="s"><x:v>1</x:v></x:c></x:row><x:row r="2"><x:c r="A2" t="str"><x:v>百隆165度</x:v></x:c><x:c r="B2"><x:v>42</x:v></x:c></x:row></x:sheetData></x:worksheet>`

    const zipBuf = buildMinimalZip([
      { name: 'xl/Workbook.xml', content: workbookXml },
      { name: 'xl/_rels/Workbook.xml.rels', content: relsXml },
      { name: 'xl/SharedStrings.xml', content: sharedStringsXml },
      { name: 'xl/worksheets/CustomSheet.xml', content: sheetXml },
    ])
    const rows = await parseXlsxBufferToRows(zipBuf)
    expect(rows).toEqual([
      ['铰链', '数量'],
      ['百隆165度', '42'],
    ])
  })

  it('rejects legacy OLE2 .xls disguised as .xlsx with actionable message and decodes GB18030 CSV', async () => {
    const ole2 = new Uint8Array(64)
    ole2.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0)
    await expect(parseXlsxBufferToRows(ole2.buffer)).rejects.toThrow(/旧版 \.xls 格式或已加密保护/)

    // GBK/GB18030 bytes for "商品,数量\n铰链,10"
    const gbkBytes = new Uint8Array([0xc9, 0xcc, 0xc6, 0xb7, 0x2c, 0xca, 0xfd, 0xc1, 0xbf, 0x0a, 0xbd, 0xc2, 0xc1, 0xb4, 0x2c, 0x31, 0x30])
    const decoded = decodeSpreadsheetText(gbkBytes.buffer)
    expect(parseCsvToRows(decoded)).toEqual([
      ['商品', '数量'],
      ['铰链', '10'],
    ])
  })
})

it('08 识别丢列、重复、长单元格及拆单，显示原行号和分单位合计', () => {
  const rows = [['商品', '单位', ...Array(14).fill(''), '数量'], ['滑轨', '副', ...Array(14).fill(''), '3']]
  const result = formatImportedTableBlock('宽表', rows)
  expect(result).toMatchObject({ sourceCols: 17, colCount: 16, truncated: true })
  expect(result.issues).toContain('未识别数量列')
  const valid = parseCsvToRows('商品,单位,数量\n\n滑轨,副,1.25\n铰链,个,2')
  const block = formatImportedTableBlock('明细', valid)
  expect(block.issues).toEqual([])
  expect(block.preview[0][0]).toBe(3)
  expect(block.total).toBe('1.25 副、2 个')
  expect(formatImportedTableBlock('重复', [...valid,valid[1]]).issues.join()).toContain('重复')
  expect(formatImportedTableBlock('长文本', [...valid,['A'.repeat(81),'副','2']]).truncated).toBe(true)
  expect(formatImportedTableBlock('拆单', [...valid,...Array(29).fill(valid[1])]).issues.join()).toContain('拆分')
})

it('08 多张工作表按关系选取，合并单元格、61 行截断和原行号可追溯', async () => {
  const workbook = '<workbook xmlns:r="urn:test"><sheets><sheet name="首页" r:id="r1"/><sheet name="采购" r:id="r2"/></sheets></workbook>'
  const rels = '<Relationships><Relationship Id="r1" Target="worksheets/a.xml"/><Relationship Id="r2" Target="worksheets/b.xml"/></Relationships>'
  const sheet = '<worksheet><sheetData><row r="1"><c r="A1"><v>商品</v></c><c r="B1"><v>单位</v></c><c r="C1"><v>数量</v></c></row>' +
    '<row r="8"><c r="A8"><v>轨道</v></c><c r="B8"><v>副</v></c><c r="C8"><v>3</v></c></row></sheetData><mergeCells><mergeCell ref="A8:A9"/></mergeCells></worksheet>'
  const buf = buildMinimalZip([
    {name:'xl/workbook.xml',content:workbook}, {name:'xl/_rels/workbook.xml.rels',content:rels},
    {name:'xl/worksheets/a.xml',content:'<worksheet/>'}, {name:'xl/worksheets/b.xml',content:sheet},
  ])
  const names: string[] = []
  const data = await parseXlsxBufferToRows(buf,1,names)
  expect(names).toEqual(['首页','采购'])
  const report = formatImportedTableBlock('表格',data)
  expect(report.issues.join()).toContain('合并单元格')
  expect(report.preview[0][0]).toBe(8)
  const large = formatImportedTableBlock('清单',[data[0], ...Array.from({length:60},(_,i) => ['商品'+i,'副','3'])])
  expect(large.truncated).toBe(true)
  expect(large.readRows + large.pendingRows).toBe(61)
})
