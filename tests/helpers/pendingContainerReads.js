'use strict'

const assert = require('node:assert/strict')
const inventory = require('../../backend/src/modules/inventory/inventory.service')
const { interleave } = require('./interleaved-read')

module.exports = async function pendingContainerReads({ t, pool, insert, a, b, active, pending, productId, tag, barcode }) {
  const jobs = []
  const extra = []
  const read = (page = 1, pageSize = 1) => inventory.listPendingConfirmContainersOp([a, b], { pdaWarehouseId: a, page, pageSize })
  const pendingBox = async (suffix, wh, product, status) => {
    const id = await insert(
      "INSERT INTO inventory_containers(barcode,warehouse_id,product_id,status,initial_qty,remaining_qty,source_type) VALUES (?,?,?,?,1,1,'container_split')",
      [tag + suffix, wh, product, status],
    )
    extra.push(id)
    return id
  }
  const parent = id => pool.query('UPDATE inventory_containers SET parent_id=? WHERE id=?', [id, pending])
  const print = async (id, wh, status) => {
    const jobId = await insert(
      "INSERT INTO print_jobs(warehouse_id,job_type,title,content,ref_type,ref_id,status) VALUES (?,1,?,'','inventory_container',?,?)",
      [wh, tag, id, status],
    )
    jobs.push(jobId)
    return jobId
  }
  const details = rows => rows.map(row => [row.parentBarcode, row.latestPrintJobId, row.latestPrintStatus])
  const product = await insert("INSERT INTO product_items(code,name,unit) VALUES (?,?,'件')", [tag + '2', tag])
  try {
    const outside = await pendingBox('OTHER', b, productId, 1)
    const different = await pendingBox('PRODUCT', a, product, 1)
    await t.test('历史错仓、错误商品和已删除的来源均不返回其条码', async () => {
      await parent(active)
      assert.equal((await read()).list[0].parentBarcode, barcode)
      await parent(outside)
      const foreign = await read()
      await parent(different)
      const unrelated = await read()
      await pool.query('UPDATE inventory_containers SET product_id=?,deleted_at=NOW() WHERE id=?', [productId, different])
      const retired = await read()
      assert.deepEqual([foreign, unrelated, retired].map(r => r.list[0].parentBarcode), [null, null, null])
    })
    await parent(active)
    await t.test('无本仓打印任务时不返回外仓或无仓的任务和状态', async () => {
      await print(pending, b, 4)
      await print(pending, null, 4)
      const result = await read()
      assert.deepEqual([details(result.list), result.awaitingPrintTotal], [[[barcode, null, null]], 0])
    })
    await t.test('待打印取当前仓最新任务，旧版数组和分页计数保持一致', async () => {
      await print(pending, a, 2)
      const id = await print(pending, a, 4)
      await print(pending, b, 2)
      const result = await read()
      const legacy = await inventory.listPendingConfirmContainersOp([a])
      const expected = [[barcode, id, 4]]
      assert.deepEqual([details(result.list), result.awaitingPrintTotal, details(legacy)], [expected, 1, expected])
      assert.deepEqual(await inventory.listPendingConfirmContainersOp([b], { pdaWarehouseId: a }), [])
    })
    await t.test('读取明细后另一设备确认新码并改变打印状态，本页的总数仍对应原清单', async () => {
      const id = await pendingBox('SECOND', a, productId, 4)
      await print(id, a, 4)
      await print(pending, a, 4)
      const first = await interleave(/AS parent_barcode/i, read, async () => {
        await pool.query('UPDATE inventory_containers SET status=1 WHERE id=?', [id])
        await print(pending, a, 2)
      })
      assert.deepEqual([first.list.map(row => row.containerId), first.total, first.awaitingPrintTotal], [[id], 2, 2])
      const second = await read()
      assert.deepEqual([second.list.map(row => row.containerId), second.total, second.awaitingPrintTotal], [[pending], 1, 0])
      const last = await read(2)
      assert.deepEqual([last.list, last.total, last.awaitingPrintTotal], [[], 1, 0])
    })
    await t.test('两页总数相同也能识别条码替换、重排、重打及任务换态，不混入外仓', async () => {
      const snapshot = (page = 1) => inventory.listPendingConfirmContainersOp([a, b], {
        pdaWarehouseId: a, page, pageSize: 1, includeRevision: 1,
      })
      const second = await pendingBox('REV', a, productId, 4)
      const latest = await print(pending, a, 4)
      await print(second, a, 3)
      const first = await snapshot()
      assert.match(first.revision, /^[A-F0-9]{64}$/)
      assert.deepEqual([first.total, first.awaitingPrintTotal, first.list[0].containerId], [2, 1, second])
      assert.equal((await snapshot(2)).revision, first.revision)
      assert.equal((await snapshot(3)).revision, first.revision)
      assert.equal((await read()).revision, undefined)
      await pendingBox('REVOTHER', b, productId, 4)
      await print(pending, b, 3)
      assert.equal((await snapshot(2)).revision, first.revision)
      await pool.query('UPDATE print_jobs SET status=3 WHERE id=?', [latest])
      const previousJob = await print(second, a, 4)
      const changed = await snapshot(2)
      assert.deepEqual([changed.total, changed.awaitingPrintTotal], [2, 1])
      assert.notEqual(changed.revision, first.revision)
      await print(second, a, 4)
      const rerouted = await snapshot()
      assert.notEqual(rerouted.revision, changed.revision)
      await pool.query('UPDATE print_jobs SET status=2 WHERE id=?', [previousJob])
      assert.equal((await snapshot()).revision, rerouted.revision)
      await pool.query('UPDATE inventory_containers SET status=1 WHERE id=?', [pending])
      const replacement = await pendingBox('NEW', a, productId, 4)
      const failedJob = await print(replacement, a, 3)
      const replaced = await snapshot(2)
      assert.deepEqual([replaced.total, replaced.awaitingPrintTotal], [2, 1])
      assert.notEqual(replaced.revision, rerouted.revision)
      await pool.query('UPDATE print_jobs SET status=2 WHERE id=?', [failedJob])
      const printed = await snapshot(2)
      assert.deepEqual([printed.total, printed.awaitingPrintTotal], [2, 1])
      assert.notEqual(printed.revision, replaced.revision)
      await pool.query('UPDATE inventory_containers SET remaining_qty=0.75 WHERE id=?', [replacement])
      assert.notEqual((await snapshot(2)).revision, printed.revision)
      await pool.query('UPDATE inventory_containers SET status=4 WHERE id=?', [pending])
    })
  } finally {
    if (jobs.length) await pool.query('DELETE FROM print_jobs WHERE id IN (?)', [jobs])
    await parent(null)
    if (extra.length) await pool.query('DELETE FROM inventory_containers WHERE id IN (?)', [extra])
    await pool.query('DELETE FROM product_items WHERE id=?', [product])
  }
}
