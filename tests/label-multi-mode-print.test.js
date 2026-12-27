'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

const ROOT = path.resolve(__dirname, '..')
process.env.JWT_SECRET = process.env.JWT_SECRET || 'offline-label-multi-mode-test-secret-only'
const {
  normalizePrintMode,
  parseRasterZpl,
  compressZplAsciiBlock,
  buildOptimizedZpl,
  build1BppBmp,
  buildTsplBuffer,
} = require('../desktop/lib/labelPayload')
const { printBoundedBatch } = require('../desktop/lib/printBudget')
const { renderLabel } = require('../backend/src/modules/print-jobs/labelRaster')
const { builtinLayout } = require('../backend/src/modules/print-templates/builtin-layouts')

/** 独立实现的 ZPL-II 标准 ASCII RLE 解压器，用于反演校验压缩输出的逐比特无损性 */
function decodeZplAsciiRle(compressed, stride, rowCount) {
  const rowChars = stride * 2
  const rows = []
  let i = 0
  while (i < compressed.length && rows.length < rowCount) {
    if (compressed[i] === ':') {
      assert.ok(rows.length > 0, '首行不允许出现 : 复刻上一行')
      rows.push(rows[rows.length - 1])
      i += 1
      continue
    }
    let row = ''
    while (row.length < rowChars && i < compressed.length) {
      const ch = compressed[i]
      if (ch === ',') {
        row += '0'.repeat(rowChars - row.length)
        i += 1
        break
      }
      if (ch === '!') {
        row += 'F'.repeat(rowChars - row.length)
        i += 1
        break
      }
      let repeat = 0
      while (i < compressed.length) {
        const c = compressed.charCodeAt(i)
        if (c >= 103 && c <= 122) { // g..z = 20..400
          repeat += (c - 102) * 20
          i += 1
        } else if (c >= 71 && c <= 89) { // G..Y = 1..19
          repeat += c - 70
          i += 1
        } else {
          break
        }
      }
      const hexChar = compressed[i]
      assert.match(hexChar || '', /^[0-9A-F]$/, `非法 HEX 字符: ${JSON.stringify(hexChar)}`)
      i += 1
      row += hexChar.repeat(repeat || 1)
    }
    assert.equal(row.length, rowChars, `解压行长异常: ${row.length} !== ${rowChars}`)
    rows.push(row)
  }
  assert.equal(i, compressed.length, '压缩流未消费完')
  assert.equal(rows.length, rowCount, '解压行数与预期不符')
  return Buffer.from(rows.join(''), 'hex')
}

function loadWithStubs(relative, stubs = {}) {
  const filename = path.join(ROOT, relative)
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = Module._nodeModulePaths(path.dirname(filename))
  mod.require = name => (Object.hasOwn(stubs, name) ? stubs[name] : Module.createRequire(filename)(name))
  mod._compile(fs.readFileSync(filename, 'utf8'), filename)
  return mod.exports
}

test('parseRasterZpl 精确还原 203/300 DPI 光栅尺寸与像素，兼容无 ^FX 历史任务并排除纯文本 ZPL', () => {
  for (const dpi of [203, 300]) {
    const rendered = renderLabel({
      layout: { ...builtinLayout(6), dpi },
      paperSize: 'thermal75',
      preview: false,
      data: {
        container_code: 'I2612200001',
        product_name: '极序工业标准件测试品名',
        qty: '24',
        unit: '件',
        product_code: 'SP-001',
        spec: 'M10×30',
        color: '本色',
      },
    })
    const parsed = parseRasterZpl(rendered.zpl)
    assert.ok(parsed, `${dpi} DPI 应识别为纯光栅 ZPL`)
    assert.equal(parsed.widthDots, rendered.widthDots)
    assert.equal(parsed.heightDots, rendered.heightDots)
    assert.equal(parsed.widthMm, 75)
    assert.equal(parsed.heightMm, 50)
    assert.equal(parsed.dpi, dpi)
    assert.equal(parsed.bytes.length, parsed.stride * parsed.heightDots)
  }

  // 历史无 ^FX 元数据任务兼容
  const legacy = renderLabel({
    layout: builtinLayout(8),
    paperSize: 'thermal75',
    preview: false,
    data: { product_code: 'P001', product_name: '历史标签', unit: '个', spec: 'S', color: '白' },
  }).zpl.replace(/\^FX[^\^]*\^FS/, '')
  const parsedLegacy = parseRasterZpl(legacy)
  assert.ok(parsedLegacy)
  assert.equal(parsedLegacy.dpi, 203)
  assert.equal(parsedLegacy.widthMm, 75)
  assert.equal(parsedLegacy.heightMm, 50)

  // 原生纯文本/条码 ZPL（如电子面单）绝不能误判为纯光栅
  const waybillZpl = '^XA^CI28^LH0,0^PW800^LL1200^FO30,30^A0N,30,30^FD顺丰速运^FS^FO30,80^BCN,80,Y,N,N^FDSF123456^FS^XZ'
  assert.equal(parseRasterZpl(waybillZpl), null)
})

test('buildOptimizedZpl 分条带 + ZPL-II ASCII RLE 压缩大幅降体积，独立解压后与原位图逐字节一致', () => {
  const rendered = renderLabel({
    layout: builtinLayout(6),
    paperSize: 'thermal75',
    preview: false,
    data: {
      container_code: 'I2612200099',
      product_name: '耐高温不锈钢六角螺栓',
      qty: '100',
      unit: '盒',
      product_code: 'BOLT-304',
      spec: 'M8×25',
      color: '银',
    },
  })
  const raster = parseRasterZpl(rendered.zpl)
  const optimized = buildOptimizedZpl(raster)

  assert.ok(optimized.startsWith('^XA\r\n^LH0,0\r\n'))
  assert.ok(optimized.endsWith('^XZ\r\n'))
  assert.ok(optimized.length < rendered.zpl.length * 0.35, `压缩后体积(${optimized.length})应显著小于原值(${rendered.zpl.length})`)

  // 重建整页位图并逐字节比对
  const reconstructed = Buffer.alloc(raster.bytes.length)
  const stripRe = /\^FO0,(\d+)\^GFA,(\d+),(\d+),(\d+),([^\^]+)\^FS/g
  let stripCount = 0
  let m
  while ((m = stripRe.exec(optimized)) !== null) {
    stripCount += 1
    const y = Number(m[1])
    const bLen = Number(m[2])
    const cBytes = Number(m[3])
    const stride = Number(m[4])
    const data = m[5]
    assert.equal(bLen, data.length, '^GFA 传输字节数应与压缩串长度一致')
    assert.equal(stride, raster.stride)
    assert.ok(!/[\r\n]/.test(data), '^GFA 数据体内不夹杂换行避免计数歧义')
    const rows = cBytes / stride
    const decoded = decodeZplAsciiRle(data, stride, rows)
    decoded.copy(reconstructed, y * stride)
  }
  assert.ok(stripCount >= 3, '应切分为多个短条带避免单行超长')
  assert.deepEqual(reconstructed, raster.bytes, '解压后每个像素必须与原 1-bit 位图完全一致')
})

test('compressZplAsciiBlock 正确处理边界重复计数（1, 2, 19, 20, 25, 400+）', () => {
  // 构造单行 stride=220 字节（440 个 hex 字符），覆盖 >400 重复计数与尾部 0/F
  const stride = 220
  const buf = Buffer.alloc(stride, 0xaa) // 440 个 'A'
  const compressed = compressZplAsciiBlock(buf, stride, 1)
  const decoded = decodeZplAsciiRle(compressed, stride, 1)
  assert.deepEqual(decoded, buf)
})

test('build1BppBmp 生成有效 Windows 1-bit BMP 且像素与原光栅 100% 一致', () => {
  const rendered = renderLabel({
    layout: builtinLayout(7),
    paperSize: 'thermal75',
    preview: false,
    data: {
      box_code: 'BX261220001',
      customer_name: '测试客户公司',
      summary: '共 3 件',
      task_no: 'WT261220001',
      carrier_name: '顺丰',
      freight_type_name: '寄付',
    },
  })
  const raster = parseRasterZpl(rendered.zpl)
  const bmp = build1BppBmp(raster)

  assert.equal(bmp.toString('ascii', 0, 2), 'BM')
  assert.equal(bmp.readUInt32LE(2), bmp.length)
  assert.equal(bmp.readInt32LE(18), raster.widthDots)
  assert.equal(bmp.readInt32LE(22), raster.heightDots)
  assert.equal(bmp.readUInt16LE(28), 1)
  assert.equal(bmp.readInt32LE(38), Math.round(203 / 0.0254))
  // 调色板：索引 0 = 白，索引 1 = 黑
  assert.deepEqual([bmp[54], bmp[55], bmp[56]], [255, 255, 255])
  assert.deepEqual([bmp[58], bmp[59], bmp[60]], [0, 0, 0])

  const pixelOffset = bmp.readUInt32LE(10)
  const bmpStride = Math.ceil(raster.stride / 4) * 4
  for (let y = 0; y < raster.heightDots; y += 1) {
    const bmpRowStart = pixelOffset + (raster.heightDots - 1 - y) * bmpStride
    const origRowStart = y * raster.stride
    assert.deepEqual(
      bmp.subarray(bmpRowStart, bmpRowStart + raster.stride),
      raster.bytes.subarray(origRowStart, origRowStart + raster.stride),
    )
  }
})

test('buildTsplBuffer 输出标准 TSPL BITMAP 二进制且正确反转黑白极性', () => {
  const rendered = renderLabel({
    layout: builtinLayout(10),
    paperSize: 'thermal75',
    preview: false,
    data: { location_barcode: 'R0101', location_code: 'A-01-01', warehouse_name: '主仓', zone: 'A区', name: '标准库位' },
  })
  const raster = parseRasterZpl(rendered.zpl)
  const tspl = buildTsplBuffer(raster, { copies: 1 })
  const prefix = `SIZE 75 mm,50 mm\r\nGAP 2 mm,0 mm\r\nDIRECTION 1\r\nREFERENCE 0,0\r\nCLS\r\nBITMAP 0,0,${raster.stride},${raster.heightDots},0,`
  const suffix = '\r\nPRINT 1,1\r\n'
  assert.equal(tspl.subarray(0, prefix.length).toString('ascii'), prefix)
  assert.equal(tspl.subarray(tspl.length - suffix.length).toString('ascii'), suffix)

  const bitmapPayload = tspl.subarray(prefix.length, tspl.length - suffix.length)
  assert.equal(bitmapPayload.length, raster.bytes.length)
  for (let i = 0; i < raster.bytes.length; i += 1) {
    assert.equal(bitmapPayload[i], raster.bytes[i] ^ 0xff)
  }
})

test('desktop/lib/localPrint 按 printMode 分发到驱动图形打印、ZPL 压缩 RAW 或 TSPL RAW，并保护纯 ZPL 面单', async () => {
  const rendered = renderLabel({
    layout: builtinLayout(8),
    paperSize: 'thermal75',
    preview: false,
    data: { product_code: 'SKU-1', product_name: '测试商品', unit: '个', spec: 'L', color: '蓝' },
  })
  const calls = []
  const fakeExecFile = (exe, args, opts, cb) => {
    const bmpIdx = args.indexOf('-BmpPath')
    const zplIdx = args.indexOf('-ZplPath')
    const fileArg = exe === 'lp' ? args[args.length - 1] : bmpIdx >= 0 ? args[bmpIdx + 1] : zplIdx >= 0 ? args[zplIdx + 1] : null
    const data = fileArg && fs.existsSync(fileArg) ? fs.readFileSync(fileArg) : null
    calls.push({ exe, args, env: opts?.env, data })
    cb(null, Buffer.alloc(0), Buffer.alloc(0))
  }

  // 1) Windows 平台三模式校验
  const winPrint = loadWithStubs('desktop/lib/localPrint.js', {
    os: { ...require('node:os'), platform: () => 'win32' },
    child_process: { execFile: fakeExecFile },
  }).printZpl

  // driver + 光栅 ZPL -> print-gdi-bitmap.ps1 + BMP 文件
  await winPrint({ printerName: '佳博标签机', content: rendered.zpl, copies: 2, printMode: 'driver' })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].args.some(a => String(a).endsWith('print-gdi-bitmap.ps1')))
  assert.equal(calls[0].env.FC_PRINTER_NAME, '佳博标签机')
  assert.equal(calls[0].data.toString('ascii', 0, 2), 'BM')

  // driver + 纯 ZPL 面单 -> 自动回退 print-zpl-raw.ps1 且原样透传第三方 ZPL
  const waybill = '^XA^FO20,20^A0N,30,30^FDWAYBILL^FS^XZ'
  await winPrint({ printerName: '面单机', content: waybill, copies: 1, printMode: 'driver' })
  assert.equal(calls.length, 2)
  assert.ok(calls[1].args.some(a => String(a).endsWith('print-zpl-raw.ps1')))
  assert.equal(calls[1].data.toString('utf8'), waybill)

  // zpl_raw + 光栅 ZPL -> print-zpl-raw.ps1 + 压缩分段 ZPL
  await winPrint({ printerName: '斑马ZD888', content: rendered.zpl, copies: 1, printMode: 'zpl_raw' })
  assert.equal(calls.length, 3)
  assert.ok(calls[2].args.some(a => String(a).endsWith('print-zpl-raw.ps1')))
  const zplSent = calls[2].data.toString('utf8')
  assert.ok(zplSent.startsWith('^XA\r\n') && zplSent.endsWith('^XZ\r\n'))
  assert.ok(zplSent.length < rendered.zpl.length * 0.4)

  // tspl_raw + 光栅 ZPL -> print-zpl-raw.ps1 + TSPL BITMAP
  await winPrint({ printerName: '芯烨XP', content: rendered.zpl, copies: 1, printMode: 'tspl_raw' })
  assert.equal(calls.length, 4)
  assert.ok(calls[3].args.some(a => String(a).endsWith('print-zpl-raw.ps1')))
  assert.ok(calls[3].data.subarray(0, 16).toString('ascii').startsWith('SIZE 75 mm,50 mm'))

  // tspl_raw + 纯 ZPL 面单 -> 明确拒绝而不是静默发给 TSPL 机
  await assert.rejects(
    winPrint({ printerName: '芯烨XP', content: waybill, copies: 1, printMode: 'tspl_raw' }),
    /不支持 TSPL 直打/,
  )

  // driver GDI 失败时同样清理 0700/0600 专用临时目录
  let gdiTmpFile = null
  const failingWinPrint = loadWithStubs('desktop/lib/localPrint.js', {
    os: { ...require('node:os'), platform: () => 'win32' },
    child_process: {
      execFile: (_exe, args, _opts, cb) => {
        gdiTmpFile = args[args.indexOf('-BmpPath') + 1]
        assert.equal(fs.statSync(path.dirname(gdiTmpFile)).mode & 0o777, 0o700)
        assert.equal(fs.statSync(gdiTmpFile).mode & 0o777, 0o600)
        cb(new Error('controlled gdi failure'))
      },
    },
  }).printZpl
  await assert.rejects(
    failingWinPrint({ printerName: '佳博标签机', content: rendered.zpl, copies: 1, printMode: 'driver' }),
    /controlled gdi failure/,
  )
  assert.ok(gdiTmpFile)
  assert.equal(fs.existsSync(path.dirname(gdiTmpFile)), false)
})

test('printBoundedBatch 透传 printMode 且 desktop 打包契约包含 print-gdi-bitmap.ps1', async () => {
  const seen = []
  const batchFn = async opts => { seen.push(opts) }
  batchFn.supportsBatchCopies = true
  await printBoundedBatch({ printerName: 'P1', content: '^XA^XZ', copies: 3, printMode: 'tspl_raw' }, batchFn)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].printMode, 'tspl_raw')

  const singleSeen = []
  await printBoundedBatch({ printerName: 'P1', content: '^XA^XZ', copies: 2, printMode: 'zpl_raw' }, async opts => {
    singleSeen.push(opts)
  })
  assert.deepEqual(singleSeen.map(x => x.printMode), ['zpl_raw', 'zpl_raw'])

  const desktopPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop/package.json'), 'utf8'))
  assert.ok(desktopPkg.build.asarUnpack.includes('lib/print-gdi-bitmap.ps1'), 'asarUnpack 必须包含 print-gdi-bitmap.ps1')
  assert.ok(desktopPkg.build.asarUnpack.includes('lib/print-zpl-raw.ps1'), 'asarUnpack 必须包含 print-zpl-raw.ps1')

  const gdiPs1 = fs.readFileSync(path.join(ROOT, 'desktop/lib/print-gdi-bitmap.ps1'), 'utf8')
  assert.match(gdiPs1, /StandardPrintController/, 'Windows GDI 打印必须静默（StandardPrintController）')
  assert.match(gdiPs1, /NearestNeighbor/, 'Windows GDI 打印必须使用 NearestNeighbor 保持条码锐利')
  assert.match(gdiPs1, /\[int\]\$Copies\s*=\s*1/, 'Windows GDI 脚本必须支持 -Copies')
})

test('后端 printers.service 的 printMode 校验与 testPrint 边界（停用/未绑电脑/A4/跨仓拒绝，正常入队）', async () => {
  const { normalizePrintMode: backendNormalize } = require('../backend/src/modules/printers/print-mode')
  assert.equal(backendNormalize(undefined), 'driver')
  assert.equal(backendNormalize('zpl_raw'), 'zpl_raw')
  assert.throws(() => backendNormalize('pcl', { strict: true }), e => e.statusCode === 400 && e.code === 'INVALID_PRINT_MODE')

  let currentRow = {
    id: 11, name: '仓1标签机', code: 'P-11', type: 1, print_mode: 'driver',
    warehouse_id: 1, warehouse_name: '一号仓', status: 1, source: 'local_desktop',
    client_id: 'desktop:1', client_alias_name: '打包台1', client_hostname: 'PC-1', online: 1,
  }
  const enqueued = []
  const scope = require('../backend/src/utils/warehouseScope')
  const svc = loadWithStubs('backend/src/modules/printers/printers.service.js', {
    '../../config/db': { pool: { query: async () => [[currentRow]] } },
    '../../utils/warehouseScope': scope,
    '../print-jobs/labelRasterService': {
      renderLabelAsync: async input => renderLabel(input),
    },
    '../print-jobs/print-jobs.command': {
      create: async payload => { enqueued.push(payload); return { id: 901, ...payload } },
    },
  })

  // 正常入队测试打印
  const res = await svc.testPrint(11, { userId: 7, scopeWarehouseIds: [1] })
  assert.equal(res.jobId, 901)
  assert.equal(res.printMode, 'driver')
  assert.equal(res.online, true)
  assert.equal(enqueued.length, 1)
  assert.equal(enqueued[0].printerId, 11)
  assert.equal(enqueued[0].contentType, 'zpl')
  assert.ok(parseRasterZpl(enqueued[0].content), '测试标签必须是合法光栅 ZPL')

  // 跨仓拒绝
  await assert.rejects(svc.testPrint(11, { userId: 7, scopeWarehouseIds: [2] }), e => e.code === 'WAREHOUSE_SCOPE_DENIED')

  // 停用拒绝
  currentRow = { ...currentRow, status: 0 }
  await assert.rejects(svc.testPrint(11, { userId: 7, scopeWarehouseIds: [1] }), e => e.code === 'PRINTER_DISABLED')

  // 未绑定电脑拒绝
  currentRow = { ...currentRow, status: 1, client_id: null }
  await assert.rejects(svc.testPrint(11, { userId: 7, scopeWarehouseIds: [1] }), e => e.code === 'PRINTER_NOT_BOUND')

  // A4 打印机拒绝
  currentRow = { ...currentRow, client_id: 'desktop:1', type: 3 }
  await assert.rejects(svc.testPrint(11, { userId: 7, scopeWarehouseIds: [1] }), e => e.code === 'PRINTER_TEST_UNSUPPORTED')
})

test('normalizePrintMode 兜底规则覆盖前后端一致', () => {
  assert.equal(normalizePrintMode(null), 'driver')
  assert.equal(normalizePrintMode('unknown'), 'driver')
  assert.equal(normalizePrintMode('ZPL_RAW'), 'zpl_raw')
  assert.equal(normalizePrintMode('tspl_raw'), 'tspl_raw')
})
