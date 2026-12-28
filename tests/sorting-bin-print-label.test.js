'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

const ROOT = path.resolve(__dirname, '..')
process.env.JWT_SECRET = process.env.JWT_SECRET || 'offline-sorting-bin-print-label-test-secret'

const { createCanvas, loadImage } = require('../backend/node_modules/@napi-rs/canvas')
const { MultiFormatReader, RGBLuminanceSource, BinaryBitmap, HybridBinarizer } = require('../backend/node_modules/@zxing/library')
const { renderLabel } = require('../backend/src/modules/print-jobs/labelRaster')
const { parseRasterZpl } = require('../desktop/lib/labelPayload')
const scope = require('../backend/src/utils/warehouseScope')

function loadWithStubs(relative, stubs = {}) {
  const filename = path.join(ROOT, relative)
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = Module._nodeModulePaths(path.dirname(filename))
  mod.require = name => (Object.hasOwn(stubs, name) ? stubs[name] : Module.createRequire(filename)(name))
  mod._compile(fs.readFileSync(filename, 'utf8'), filename)
  return mod.exports
}

test('分拣格标签渲染为 75×50mm 光栅 ZPL，ZXing 扫码精确解码出格位编码', async () => {
  const { buildSortingBinLabelLayout, sortingBinLabelVariables } = require('../backend/src/modules/sorting-bins/sorting-bins.label')
  for (const code of ['A01', 'B12', 'S03']) {
    const rendered = renderLabel({
      layout: buildSortingBinLabelLayout(),
      paperSize: 'thermal75',
      preview: true,
      data: sortingBinLabelVariables({
        code,
        warehouseName: '一号示范仓',
        warehouseCode: 'WH001',
        capacity: 20,
        remark: '靠近打包台',
      }),
    })
    const parsed = parseRasterZpl(rendered.zpl)
    assert.ok(parsed)
    assert.equal(parsed.widthMm, 75)
    assert.equal(parsed.heightMm, 50)

    const img = await loadImage(rendered.imageDataUrl)
    const canvas = createCanvas(rendered.widthDots, rendered.heightDots)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const rgba = ctx.getImageData(0, 0, rendered.widthDots, rendered.heightDots).data
    const gray = new Uint8ClampedArray(rendered.widthDots * rendered.heightDots)
    for (let i = 0; i < gray.length; i += 1) gray[i] = rgba[i * 4]
    const decoded = new MultiFormatReader().decode(
      new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(gray, rendered.widthDots, rendered.heightDots))),
    )
    assert.equal(decoded.getText(), code)
  }
})

test('分拣格单格与批量打印：依次按仓回退选机、校验仓库范围并拒绝越权/不存在格位', async () => {
  const rows = [
    { id: 1, code: 'A01', warehouse_id: 1, capacity: 20, remark: '北侧', warehouse_name: '一号仓' },
    { id: 2, code: 'A02', warehouse_id: 1, capacity: null, remark: '', warehouse_name: '一号仓' },
    { id: 3, code: 'B01', warehouse_id: 2, capacity: 10, remark: '', warehouse_name: '二号仓' },
  ]
  const resolvedCalls = []
  const createdJobs = []
  let reads = 0
  let seq = 100

  const labelSvc = loadWithStubs('backend/src/modules/sorting-bins/sorting-bins.label.js', {
    '../../config/db': {
      pool: {
        async getConnection() {
          return {
            query: async (_sql, [ids]) => [rows.filter((r) => ids.includes(r.id))],
            async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
          }
        },
      },
    },
    '../../utils/warehouseScope': scope,
    '../print-jobs/labelRasterService': {
      renderLabelAsync: async (input) => renderLabel(input),
    },
    '../print-jobs/labelZplTemplate': loadWithStubs('backend/src/modules/print-jobs/labelZplTemplate.js', {
      '../../config/db': { pool: {} },
      './labelRasterService': { renderLabelAsync: async (input) => renderLabel(input) },
      '../print-templates/print-templates.service': { async findDefaultLabel(type, conn) {
        assert.equal(type, 12)
        assert.equal(typeof conn.query, 'function')
        reads++
        return {
          layout: require('../backend/src/modules/print-jobs/labelRasterDefaults').defaultLabelLayout(12),
          paperSize: 'thermal75',
        }
      } },
    }),
    '../print-jobs/print-dispatch': {
      resolvePrinterForJob: async ({ warehouseId, jobType }) => {
        resolvedCalls.push({ warehouseId, jobType })
        // 模拟仓库 1 未绑 location_label，回退命中 rack_label；仓库 2 无可用打印机
        if (warehouseId === 1 && jobType === 'rack_label') {
          return { printerId: 88, dispatchReason: 'binding' }
        }
        return { printerId: null, dispatchReason: null }
      },
    },
    '../print-jobs/print-jobs.command': {
      createWithinTransaction: async (_conn, payload) => {
        seq += 1
        const job = { id: seq, printerCode: 'P-88', printerName: '一号仓标签机', ...payload }
        createdJobs.push(job)
        return job
      },
    },
    '../print-jobs/print-jobs.dispatch': {
      getDispatchHintForJob: async () => ({ code: 'dispatched', message: '已下发至打印工作站' }),
    },
  })

  // 1) 单格打印：仓库 1 回退命中 rack_label 并成功入队
  const single = await labelSvc.enqueuePrintLabel(1, { userId: 5, scopeWarehouseIds: [1] })
  assert.equal(single.id, 101)
  assert.equal(single.printerName, '一号仓标签机')
  assert.equal(createdJobs[0].refType, 'sorting_bin')
  assert.equal(createdJobs[0].refCode, 'A01')
  assert.equal(createdJobs[0].jobType, 'rack_label')
  assert.deepEqual(resolvedCalls.slice(0, 2), [
    { warehouseId: 1, jobType: 'location_label' },
    { warehouseId: 1, jobType: 'rack_label' },
  ])

  // 2) 单格打印：跨仓越权拒绝
  await assert.rejects(
    labelSvc.enqueuePrintLabel(3, { userId: 5, scopeWarehouseIds: [1] }),
    (e) => e.code === 'WAREHOUSE_SCOPE_DENIED',
  )

  // 3) 单格打印：目标仓无可用打印机返回 null
  const noPrinter = await labelSvc.enqueuePrintLabel(3, { userId: 5, scopeWarehouseIds: null })
  assert.equal(noPrinter, null)

  // 4) 单格打印：不存在的分拣格返回 404
  await assert.rejects(
    labelSvc.enqueuePrintLabel(999, { userId: 5, scopeWarehouseIds: null }),
    (e) => e.statusCode === 404 && e.code === 'SORTING_BIN_NOT_FOUND',
  )

  // 5) 批量打印：仓库 1 两个入队、仓库 2 无打印机计入 unprintableCount
  const batch = await labelSvc.enqueueBatchPrintLabels([1, 2, 3], { userId: 5, scopeWarehouseIds: null })
  assert.equal(batch.total, 3)
  assert.equal(batch.queuedCount, 2)
  assert.equal(batch.unprintableCount, 1)
  assert.equal(batch.jobIds.length, 2)
  assert.ok(createdJobs[1].dispatchBatch)
  assert.equal(createdJobs[1].dispatchBatch, createdJobs[2].dispatchBatch)
  assert.equal(reads, 2, '单格及下一批各自读取一次，未绑定的仓不查模板')
  assert.notEqual(createdJobs[1].content, createdJobs[2].content)

  // 6) 批量打印：包含越权仓库格位整批拒绝
  await assert.rejects(
    labelSvc.enqueueBatchPrintLabels([1, 3], { userId: 5, scopeWarehouseIds: [1] }),
    (e) => e.code === 'WAREHOUSE_SCOPE_DENIED',
  )
  assert.equal(reads, 2)
})
