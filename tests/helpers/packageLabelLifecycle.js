'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const boxes = require('../../backend/src/modules/packages/packages.service')
const labels = require('../../backend/src/modules/print-jobs/print-jobs.label-command')
const query = require('../../backend/src/modules/print-jobs/print-jobs.query')
const command = require('../../backend/src/modules/print-jobs/print-jobs.command')
const { claimClientJobs } = require('../../backend/src/modules/print-jobs/print-jobs.dispatch')
const { assertTaskPackagePrintClosure } = require('../../backend/src/modules/warehouse-tasks/warehouse-tasks.helpers')

// 复用队列套件的专属仓和虚拟电脑。装箱和打印走真实事务，不写共享商品库存。
module.exports = async function checkPackageLabels({ check, ctx, code, printerId, warehouseId, printClient, adminId, token }) {
  const { pool, customer, product } = ctx
  const scope = [warehouseId]
  const keys = []
  const key = () => {
    const value = `reprint-v2-${Date.now()}-${randomUUID()}`
    keys.push(value)
    return value
  }
  const work = (requestKey = key()) => ({ userId: adminId, createdBy: adminId, requestKey, pdaWarehouseId: warehouseId, scopeWarehouseIds: scope })
  const release = id => labels.releaseManualPrintJobs([id], { scopeWarehouseIds: scope, pdaWarehouseId: warehouseId })
  const claim = async id => (await claimClientJobs({ identity: printClient.identity, scopeWarehouseIds: scope, limit: 10 })).find(j => j.id === id)
  const complete = j => command.complete(j.id, { ackToken: j.ackToken }, scope, printClient.identity)
  const state = async id => (await pool.query('SELECT * FROM print_jobs WHERE id=?', [id]))[0][0]
  const boxIds = [], taskIds = []
  const prepare = async (taskWarehouseId = warehouseId) => {
    const localWork = k => ({ ...work(k), pdaWarehouseId: taskWarehouseId, scopeWarehouseIds: [taskWarehouseId] })
    const no = `LB${boxIds.length}${code}`
    const [task] = await pool.query(
      'INSERT INTO warehouse_tasks (task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,status) VALUES (?,0,?,?,?,?,?,5)',
      [no, no, customer.id, customer.name, taskWarehouseId, '箱贴专用仓'])
    const taskId = task.insertId
    taskIds.push(taskId)
    await pool.query(
      'INSERT INTO warehouse_task_items (task_id,product_id,product_code,product_name,unit,required_qty,picked_qty,checked_qty) VALUES (?,?,?,?,?,4,4,4)',
      [taskId, product.id, product.code, product.name, product.unit])
    const [box] = await pool.query('INSERT INTO packages (barcode,warehouse_task_id,status) VALUES (?,?,1)', [no, taskId])
    const id = box.insertId
    boxIds.push(id)
    const add = qty => boxes.addItem(id, { productCode: product.code, qty }, localWork())
    await add(2)
    const [[item]] = await pool.query('SELECT id FROM package_items WHERE package_id=?', [id])
    const remove = () => boxes.removeItem(id, { itemId: item.id, qty: 1 }, localWork())
    const finish = (k = key()) => boxes.finishPackage(id, localWork(k))
    const print = (k = key()) => boxes.printPackageLabel(id, localWork(k))
    const reprint = (requestKey = key(), scopeWarehouseIds = scope) => labels.reprintBarcodeRecord({
      category: 'outbound', recordId: id, createdBy: ctx.warehouseUser.id, requestKey, scopeWarehouseIds,
    })
    const records = async status => (await query.findBarcodeRecords({ category: 'outbound', keyword: no, status, scopeWarehouseIds: scope })).list.find(r => r.recordId === id)
    const history = async () => (await pool.query("SELECT id,status FROM print_jobs WHERE ref_type='package' AND ref_id=? ORDER BY id", [id]))[0]
    return { taskId, id, no, add, remove, finish, print, reprint, records, history }
  }

  const [binding] = await pool.query(
    "INSERT INTO printer_bindings (warehouse_id, print_type, printer_id, printer_code) VALUES (?, 'package_label', ?, ?)",
    [warehouseId, printerId, code])
  try {
    await check('不同任务同时首封时不会互锁，另一端稍后放行原任务不会多打一份', async () => {
      const first = await prepare()
      const second = await prepare()
      const jobs = require('../../backend/src/modules/print-jobs/print-jobs.service')
      const enqueue = jobs.enqueuePackageLabelJob
      const ready = Promise.withResolvers()
      const arrived = new Set()
      // 两笔真实事务都查完各自的空历史后再插入。若持有相邻空隙锁，会在创建箱贴时互等。
      const timer = setTimeout(() => ready.resolve(), 5000)
      jobs.enqueuePackageLabelJob = async options => {
        if (options.packageId === first.id || options.packageId === second.id) {
          arrived.add(options.packageId)
          if (arrived.size === 2) ready.resolve()
          await ready.promise
        }
        return enqueue(options)
      }
      let results
      try {
        results = await Promise.allSettled([first.finish(), second.finish()])
      } finally {
        clearTimeout(timer)
        jobs.enqueuePackageLabelJob = enqueue
      }
      for (const r of results) if (r.status === 'rejected') throw r.reason
      assert.equal(arrived.size, 2)
      for (const [i, box] of [first, second].entries()) {
        const id = results[i].value.printJobId
        assert.deepEqual(await box.history(), [{ id, status: 4 }])
        assert.deepEqual((await release(id)).releasedIds, [id])
        await complete(await claim(id))
        assert.deepEqual((await release(id)).alreadyQueuedIds, [id])
        assert.deepEqual(await box.history(), [{ id, status: 2 }])
        assert.equal(await claim(id), undefined)
      }
    })
    await check('同批含已清理的任务时只放行仍存在的标签，缺少的编号单独返回', async () => {
      const box = await prepare()
      const { printJobId: id } = await box.finish()
      const missing = Number.MAX_SAFE_INTEGER
      const opts = { scopeWarehouseIds: scope, pdaWarehouseId: warehouseId }
      const first = await labels.releaseManualPrintJobs([missing, id, missing], opts)
      assert.deepEqual(first.releasedIds, [id])
      await complete(await claim(id))
      assert.deepEqual(first.failedIds, [missing])
      const repeated = await labels.releaseManualPrintJobs([id, missing], opts)
      assert.deepEqual(repeated.alreadyQueuedIds, [id])
      assert.deepEqual(repeated.failedIds, [missing])
      assert.equal(await claim(id), undefined)
      await assert.rejects(release(missing), { code: 'PRINT_JOB_NOT_FOUND' })
    })
    for (const action of ['add', 'remove', 'void']) {
      await check(`箱贴 ${action} 后两个入口拒绝新补打，成功回执与历史不变`, async () => {
        const b = await prepare()
        const { printJobId: original } = await b.finish()
        const k1 = key(), k2 = key()
        const [pda, erp] = await Promise.all([b.print(k1), b.reprint(k2)])
        assert.equal(pda.data.job.id, original)
        assert.equal(erp.id, original)
        const taken = await claim(original)
        assert.ok(taken)
        await complete(taken)
        const before = await state(original)
        if (action === 'void') await boxes.voidPackage(b.id, work())
        else if (action === 'add') await b.add(1)
        else await b.remove()
        const after = await state(original)
        assert.equal(after.status, 2, '已确认打印不能变为失败')
        assert.deepEqual(after.acknowledged_at, before.acknowledged_at)
        assert.equal(after.job_unique_key, before.job_unique_key)
        assert.equal((await b.print(k1)).data.job.id, original)
        assert.equal((await b.reprint(k2)).id, original)
        await assert.rejects(b.reprint(k2, []), e => e.statusCode === 403 || e.status === 403)
        await assert.rejects(b.print(), { code: 'PACKAGE_NOT_FINISHED' })
        await assert.rejects(b.reprint(), { code: 'PACKAGE_NOT_FINISHED' })
        const record = await b.records('success')
        assert.equal(record.latestJob.statusKey, 'success')
        assert.equal(record.canReprint, false)
        assert.match(record.voidReason, /作废|封箱/)
        assert.ok((await b.records('voided')))
        assert.deepEqual(await b.history(), [{ id: original, status: 2 }])
        assert.deepEqual((await release(original)).voidedIds, [original])
        if (action === 'void') return
        const k = key()
        const [next, same] = await Promise.all([b.finish(k), b.finish()])
        assert.notEqual(next.printJobId, original)
        assert.equal(next.printJobId, same.printJobId)
        assert.equal((await b.finish(k)).printJobId, next.printJobId)
        assert.equal((await b.reprint(k2)).id, original)
        assert.equal((await b.history()).length, 2)
        await assert.rejects(assertTaskPackagePrintClosure(pool, b.taskId))
        const fresh = await b.reprint()
        assert.equal(fresh.id, next.printJobId)
        await complete(await claim(fresh.id))
        await assertTaskPackagePrintClosure(pool, b.taskId)
        const extra = await b.print()
        assert.notEqual(extra.data.job.id, fresh.id)
        await complete(await claim(extra.data.job.id))
      })
    }
    await check('已领取箱贴超时后打包页和打印记录均提示待核对，旧回报不再生效', async () => {
      const b = await prepare()
      const { printJobId: id } = await b.finish()
      await release(id)
      const claimed = await claim(id)
      assert.ok(claimed)
      const view = async () => (await boxes.listByTask(b.taskId, scope)).find(row => row.id === b.id).printStatus
      assert.equal((await view()).key, 'printing')
      const [expired] = await pool.query(
        'UPDATE print_jobs SET expires_at=DATE_SUB(NOW(), INTERVAL 2 SECOND) WHERE id=? AND status=1 AND printer_id=?',
        [id, printerId],
      )
      assert.equal(expired.affectedRows, 1)
      await require('../../backend/src/modules/print-jobs/print-jobs.dispatch').expireStaleJobs()
      const latest = (await b.records()).latestJob
      assert.equal(latest.statusKey, 'timeout')
      assert.deepEqual(await view(), {
        jobId: id, key: 'timeout', label: latest.printStateLabel, errorMessage: 'no printer available',
      })
      await assert.rejects(complete(claimed), { code: 'PRINT_JOB_STATE_CONFLICT' })
      assert.equal(await claim(id), undefined)
      assert.equal((await b.history()).length, 1)
    })
    for (const stage of ['held', 'pending', 'claimed', 'failed']) {
      await check(`开箱时 ${stage} 的旧箱贴不能重试、释放或占用新版任务`, async () => {
        const b = await prepare()
        const { printJobId: id } = await b.finish()
        if (stage !== 'held') await release(id)
        const oldClaim = ['claimed', 'failed'].includes(stage) ? await claim(id) : null
        if (stage === 'failed') await command.fail(id, { ackToken: oldClaim.ackToken, errorMessage: '缺纸' }, scope, printClient.identity)
        await b.remove()
        await assert.rejects(command.retry(id, scope), { code: 'PRINT_JOB_STATE_CONFLICT' })
        assert.deepEqual((await release(id)).voidedIds, [id])
        assert.equal(await claim(id), undefined)
        const record = await b.records()
        assert.equal(record.canReprint, false)
        if (stage === 'failed') {
          assert.equal(record.latestJob.statusKey, 'failed')
          assert.equal(record.latestJob.errorMessage, '缺纸')
        } else if (stage === 'claimed') {
          assert.equal(record.latestJob.statusKey, 'printing')
        } else {
          assert.equal(record.latestJob.statusKey, 'cancelled')
          assert.equal((await b.records('cancelled')).recordId, b.id)
          assert.equal(await b.records('failed'), undefined)
        }
        const fresh = await b.finish()
        assert.notEqual(fresh.printJobId, id)
        assert.equal((await b.reprint()).id, fresh.printJobId)
        if (stage === 'claimed') {
          await complete(oldClaim)
          assert.equal((await state(id)).status, 2)
          await assert.rejects(assertTaskPackagePrintClosure(pool, b.taskId))
        }
        assert.equal((await b.records()).canReprint, true)
        await assert.rejects(command.retry(id, scope), { code: 'PRINT_JOB_STATE_CONFLICT' })
        assert.deepEqual((await release(id)).voidedIds, [id])
        await complete(await claim(fresh.printJobId))
      })
    }
    const receipt = (k, action, headers, userToken = token) => ctx.http.get(
      `/api/system/request-status/${k}?action=${action}`, { token: userToken, headers })
    await check('封箱凭原设备仓和岗位恢复，补打允许有权限的电脑查，宽查询不可越仓', async () => {
      const local = await prepare(ctx.warehouse.id)
      const k = key()
      await local.finish(k)
      const exact = `package.finish.${local.id}`
      const owner = await receipt(k, exact, ctx.adminPdaHeaders())
      assert.equal(owner.status, 200)
      assert.equal(owner.data.data.data.id, local.id)
      const wrongRole = key()
      await boxes.finishPackage(local.id, { ...work(wrongRole), userId: ctx.warehouseUser.id, pdaWarehouseId: ctx.warehouse.id, scopeWarehouseIds: [ctx.warehouse.id] })
      const b = await prepare()
      const finishKey = key(), labelKey = key(), erpKey = key()
      const { printJobId: id } = await b.finish(finishKey)
      await b.print(labelKey)
      await labels.reprintBarcodeRecord({ category: 'outbound', recordId: b.id, createdBy: adminId, requestKey: erpKey, scopeWarehouseIds: scope })
      await complete(await claim(id))
      await b.remove()
      assert.equal((await receipt(labelKey, 'package.print-label')).status, 200)
      assert.equal((await receipt(erpKey, 'print.barcodeReprint')).status, 200)
      const denied = [
        await receipt(k, exact),
        await receipt(wrongRole, exact, ctx.pdaHeaders(), ctx.warehouseToken),
        await receipt(finishKey, 'package', ctx.adminPdaHeaders()),
        await receipt(labelKey, 'package.print-label', ctx.adminPdaHeaders()),
        await receipt(labelKey, 'package', ctx.adminPdaHeaders()),
        await receipt(erpKey, 'print', ctx.adminPdaHeaders()),
      ]
      assert.deepEqual(denied.map(r => r.status), [403, 403, 403, 403, 403, 403])
      assert.equal((await b.history()).length, 1)
    })
    await check('切仓的 PDA 不得补打、重放旧请求或重试原仓失败任务', async () => {
      const b = await prepare()
      const { printJobId: id } = await b.finish()
      const k = key()
      await labels.reprintBarcodeRecord({ category: 'outbound', recordId: b.id, createdBy: adminId, requestKey: k, scopeWarehouseIds: scope })
      const post = k => ctx.http.post('/api/print-jobs/barcodes/reprint', {
        token, headers: ctx.adminPdaHeaders({ 'X-Request-Key': k }), json: { category: 'outbound', recordId: b.id },
      })
      const replay = await post(k)
      const fresh = await post(key())
      const taken = await claim(id)
      await command.fail(id, { ackToken: taken.ackToken, errorMessage: '缺纸' }, scope, printClient.identity)
      const retry = await ctx.http.post(`/api/print-jobs/${id}/retry`, { token, headers: ctx.adminPdaHeaders(), json: {} })
      assert.deepEqual([replay.status, fresh.status, retry.status], [403, 403, 403])
      assert.deepEqual(await b.history(), [{ id, status: 3 }])
    })
    await check('账号撤销仓库后，两个补打入口的旧结果都不可读', async () => {
      const b = await prepare()
      const { printJobId: id } = await b.finish()
      const k = key(), erp = key()
      await boxes.printPackageLabel(b.id, { ...work(k), userId: ctx.warehouseUser.id })
      await b.reprint(erp)
      await complete(await claim(id))
      const read = () => Promise.all([receipt(k, 'package', {}, ctx.warehouseToken), receipt(erp, 'print', {}, ctx.warehouseToken)])
      assert.deepEqual((await read()).map(r => r.status), [200, 200])
      const worker = [ctx.warehouseUser.id, ctx.warehouse.id]
      await pool.query('INSERT INTO user_warehouse_scope (user_id,warehouse_id) VALUES (?,?)', worker)
      try {
        assert.deepEqual((await read()).map(r => r.status), [403, 403])
      } finally {
        await pool.query('DELETE FROM user_warehouse_scope WHERE user_id=? AND warehouse_id=?', worker)
      }
    })
    await check('装入、移出、作废仅原账号在当前仓库范围内可核对，每次查询都复查设备仓', async () => {
      const b = await prepare()
      const actor = ctx.warehouseUser.id
      const make = () => ({ ...work(), userId: actor })
      const add = make(), remove = make(), cancel = make()
      const entry = await boxes.addItem(b.id, { productCode: product.code, qty: 1 }, add)
      await boxes.removeItem(b.id, { itemId: entry.itemId, qty: 1 }, remove)
      await boxes.voidPackage(b.id, cancel)
      const actions = [
        [add.requestKey, 'package.add'],
        [remove.requestKey, `package.remove-item.${b.id}`],
        [cancel.requestKey, 'package'],
      ]
      const read = headers => Promise.all(actions.map(([k, a]) => receipt(k, a, headers, ctx.warehouseToken)))
      const original = await read({})
      assert.deepEqual(original.map(r => r.data.data?.resourceId), [b.id, b.id, b.id])
      const wrongDevice = await read(ctx.pdaHeaders())
      const worker = [actor, ctx.warehouse.id]
      await pool.query('INSERT INTO user_warehouse_scope (user_id,warehouse_id) VALUES (?,?)', worker)
      try {
        const revoked = await read({})
        for (const responses of [revoked, wrongDevice]) {
          assert.deepEqual(responses.map(r => r.status), [403, 403, 403])
          for (const response of responses) assert.equal(response.data.data?.data, undefined)
        }
      } finally {
        await pool.query('DELETE FROM user_warehouse_scope WHERE user_id=? AND warehouse_id=?', worker)
      }
      assert.deepEqual((await read({})).map(r => r.status), [200, 200, 200])
    })
    await check('早期箱贴缺少用途时仍按箱贴释放，两个入口共用在途记录', async () => {
      const b = await prepare()
      const { printJobId: id } = await b.finish()
      const original = await state(id)
      await pool.query("UPDATE print_jobs SET job_type=NULL,content='' WHERE id=?", [id])
      assert.deepEqual((await release(id)).releasedIds, [id])
      const released = await state(id)
      assert.equal(released.printer_id, printerId)
      assert.equal(released.job_type, 'package_label')
      assert.ok(released.content)
      assert.equal(released.content, original.content)
      await pool.query('UPDATE print_jobs SET job_type=NULL WHERE id=?', [id])
      const [pda, erp] = await Promise.all([b.print(), b.reprint()])
      assert.equal(pda.data.job.id, id)
      assert.equal(erp.id, id)
      const taken = await claim(id)
      await command.fail(id, { ackToken: taken.ackToken, errorMessage: '缺纸' }, scope, printClient.identity)
      await pool.query('UPDATE printers SET status=0 WHERE id=?', [printerId])
      try {
        await assert.rejects(command.retry(id, scope), { code: 'PRINT_JOB_UNPRINTABLE' })
      } finally { await pool.query('UPDATE printers SET status=1 WHERE id=?', [printerId]) }
      await command.retry(id, scope)
      assert.equal((await state(id)).job_type, 'package_label')
      await complete(await claim(id))
      assert.deepEqual(await b.history(), [{ id, status: 2 }])
    })
    await check('早期待释放箱贴从补打中心放行时补全用途，只交给箱贴打印机', async () => {
      const b = await prepare()
      const { printJobId: id } = await b.finish()
      await pool.query('UPDATE print_jobs SET job_type=NULL WHERE id=?', [id])
      const job = await b.reprint()
      assert.equal(job.id, id)
      const held = await state(id)
      await complete(await claim(id))
      assert.equal(held.job_type, 'package_label')
      assert.equal(held.printer_id, printerId)
      assert.deepEqual(await b.history(), [{ id, status: 2 }])
    })
    await check('同箱关联的物流面单和箱贴独立，失效箱贴不计入打包进度', async () => {
      const b = await prepare()
      const waybill = status => command.create({
        warehouseId, printerId, refType: 'package', refId: b.id, jobType: 'waybill',
        title: '同箱面单', contentType: 'zpl', content: '^XA^XZ', manualHold: status === 4,
      })
      const first = await waybill(4)
      assert.equal(await b.records(), undefined)
      await assert.rejects(b.reprint(), { code: 'PRINT_BARCODE_NO_PRINT_RECORD' })
      const { printJobId: label } = await b.finish()
      const later = await waybill(0)
      await complete(await claim(later.id))
      await assert.rejects(assertTaskPackagePrintClosure(pool, b.taskId))
      assert.equal((await b.records()).latestJob.id, label)
      await release(label)
      await complete(await claim(label))
      await b.add(1)
      assert.equal((await state(first.id)).status, 4)
      assert.equal((await state(later.id)).package_label_invalidated_at, null)
      const detail = await boxes.getByBarcode(b.no, scope)
      assert.equal(detail.printSummary.successCount, 0)
      assert.equal(detail.printSummary.noJobCount, 1)
      assert.ok(detail.waybillPrintJobIds.includes(first.id))
    })
    await check('本仓箱子仅有他仓箱贴记录时，补打中心不凭隐藏记录新建任务', async () => {
      const b = await prepare()
      const { printJobId: id } = await b.finish()
      assert.notEqual(warehouseId, ctx.warehouse.id)
      await pool.query('UPDATE print_jobs SET warehouse_id=?,status=2 WHERE id=?', [ctx.warehouse.id, id])
      const original = await b.history()
      assert.equal(await b.records(), undefined)
      await assert.rejects(b.reprint(), { code: 'PRINT_BARCODE_NO_PRINT_RECORD' })
      assert.deepEqual(await b.history(), original)
      await pool.query('UPDATE print_jobs SET warehouse_id=? WHERE id=?', [warehouseId, id])
      assert.equal((await b.records()).latestJob.id, id)
      const fresh = await b.reprint()
      assert.notEqual(fresh.id, id)
      await complete(await claim(fresh.id))
    })
    await check('不限仓账号在 PDA 封箱和单箱补打只分配本仓设备，电脑仍兼容无仓旧机', async () => {
      const b = await prepare()
      const [[printer]] = await pool.query('SELECT client_id FROM printers WHERE id=?', [printerId])
      const unrestricted = () => ({ ...work(), scopeWarehouseIds: null })
      try {
        await pool.query('UPDATE printer_bindings SET warehouse_id=0 WHERE id=?', [binding.insertId])
        await pool.query('UPDATE printers SET warehouse_id=NULL WHERE id=?', [printerId])
        await pool.query('UPDATE print_clients SET warehouse_id=NULL WHERE client_id=?', [printer.client_id])
        const result = await boxes.finishPackage(b.id, unrestricted())
        assert.equal(result.printJobStatus, 3, 'PDA 封箱不应发给无仓机')
        assert.equal((await state(result.printJobId)).printer_id, null)
        const pda = await boxes.printPackageLabel(b.id, unrestricted())
        assert.equal(pda.data.queued, false, '单箱补打不能绕过作业仓')
        const erp = await boxes.printPackageLabel(b.id, { ...unrestricted(), pdaWarehouseId: null })
        assert.equal(erp.data.queued, true)
        assert.equal((await state(erp.data.job.id)).printer_id, printerId)
        await boxes.voidPackage(b.id, work())
      } finally {
        await pool.query('UPDATE print_clients SET warehouse_id=? WHERE client_id=?', [warehouseId, printer.client_id])
        await pool.query('UPDATE printers SET warehouse_id=? WHERE id=?', [warehouseId, printerId])
        await pool.query('UPDATE printer_bindings SET warehouse_id=? WHERE id=?', [warehouseId, binding.insertId])
      }
    })
    await check('缺机封箱保留失败历史，不报告入队，恢复后只领取新任务', async () => {
      const b = await prepare()
      await pool.query('UPDATE printers SET status=0 WHERE id=?', [printerId])
      try {
        const result = await b.finish()
        assert.equal(result.printQueued, false)
        assert.equal(result.printJobStatus, 3)
        assert.equal((await b.finish()).printJobId, result.printJobId)
        assert.equal((await b.history()).length, 1)
        assert.equal((await b.reprint()).queued, false)
      } finally { await pool.query('UPDATE printers SET status=1 WHERE id=?', [printerId]) }
      const job = await b.reprint()
      await complete(await claim(job.id))
      assert.equal(await claim(job.id), undefined)
    })
  } finally {
    await pool.query('DELETE FROM printer_bindings WHERE id=? AND warehouse_id=? AND printer_id=?', [binding.insertId, warehouseId, printerId])
    if (keys.length) await pool.query('DELETE FROM operation_requests WHERE request_key IN (?)', [keys])
    if (boxIds.length) {
      await pool.query("DELETE FROM print_jobs WHERE ref_type='package' AND ref_id IN (?)", [boxIds])
      await pool.query('DELETE FROM package_items WHERE package_id IN (?)', [boxIds])
      await pool.query('DELETE FROM packages WHERE id IN (?)', [boxIds])
    }
    if (taskIds.length) {
      await pool.query('DELETE FROM warehouse_task_items WHERE task_id IN (?)', [taskIds])
      await pool.query('DELETE FROM warehouse_tasks WHERE id IN (?)', [taskIds])
    }
  }
}
