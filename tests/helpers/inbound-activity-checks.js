'use strict'

const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const bcrypt = require('../../backend/node_modules/bcryptjs')
const { PERMISSIONS: P } = require('../../backend/src/constants/permissions')
const { login } = require('./smokeTestKit')

// 使用往返调拨的同一实物。只补已结束或待人工处理的历史行，不发送打印指令。
async function prepareInboundActivityChecks(ctx, { warehouseId, second, taskId, boxId, barcode, quantity, cleanup }) {
  const { pool, http } = ctx
  const suffix = randomBytes(6).toString('hex')
  const insert = async (sql, args) => (await pool.query(sql, args))[0].insertId
  const scope = [warehouseId, second.warehouseId]
  const roleId = await insert('INSERT INTO sys_roles(code,name) VALUES(?,?)', ['TRACE' + suffix, '收货历史复核' + suffix])
  const users = [], jobs = []
  let printer
  cleanup.push(async () => {
    if (jobs.length) await pool.query('DELETE FROM print_jobs WHERE id IN (?) AND ref_type=? AND ref_id=?', [jobs, 'inventory_container', boxId])
    if (printer) await pool.query('DELETE FROM printers WHERE id=? AND code=?', [printer, 'PB' + suffix])
    if (users.length) {
      await pool.query('DELETE FROM user_warehouse_scope WHERE user_id IN (?)', [users])
      await pool.query('DELETE FROM sys_users WHERE id IN (?) AND role_id=?', [users, roleId])
    }
    await pool.query('DELETE FROM sys_role_permissions WHERE role_id=?', [roleId])
    await pool.query('DELETE FROM sys_roles WHERE id=? AND code=?', [roleId, 'TRACE' + suffix])
  })
  await pool.query('INSERT INTO sys_role_permissions(role_id,permission) VALUES ?', [
    [P.INBOUND_ORDER_VIEW, P.PRINT_JOB_VIEW, P.PURCHASE_ORDER_VIEW].map(p => [roleId, p]),
  ])
  const reader = async warehouses => {
    const username = 'TR' + suffix + users.length
    const secret = randomBytes(18).toString('base64url') + '#5c'
    const id = await insert('INSERT INTO sys_users(username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,?,?,1)',
      [username, await bcrypt.hash(secret, 4), '历史读取复核', roleId, '收货历史复核'])
    users.push(id)
    await pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES ?', [warehouses.map(w => [id, w])])
    const { token } = await login(http, username, secret)
    assert.ok(token, '合成的限仓账号应能登录')
    return async (path, status = 200) => {
      const result = await http.get('/api/' + path + (path.startsWith('print-jobs') ? '' : '/' + taskId), { token })
      assert.equal(result.status, status, path)
      return result.data?.data
    }
  }
  const origin = await reader([warehouseId]), foreign = await reader([second.warehouseId]), both = await reader(scope)
  const activity = 'document-activity/inbound', detail = 'inbound-tasks'
  const [[location]] = await pool.query('SELECT code FROM warehouse_locations WHERE id=?', [second.locationId])
  const name = '改仓打印机' + suffix
  printer = await insert('INSERT INTO printers(name,code,type,warehouse_id,status) VALUES(?,?,1,?,1)', [name, 'PB' + suffix, warehouseId])
  const job = async (wh, status, message, reason) => {
    const id = await insert(
      "INSERT INTO print_jobs(printer_id,warehouse_id,job_type,title,content,ref_type,ref_id,status,error_message,dispatch_reason) VALUES(?,?,1,?,'','inventory_container',?,?,?,?)",
      [printer, wh, '模拟历史任务', boxId, status, message, reason])
    jobs.push(id)
    return id
  }
  const oldError = '原打印机错误' + suffix
  const originalFailure = await job(warehouseId, 3, oldError, '原仓历史')
  const original = await job(warehouseId, 2, null, '原仓成功')
  const recordFailure = id => require('../../backend/src/modules/print-jobs/print-jobs.helpers').appendInboundPrintEventByJob(
    { id, refType: 'inventory_container', refId: boxId }, 'print_failed', '打印失败',
    id === originalFailure ? oldError : error, { printJobId: id, barcode },
  )
  const label = '异仓补打' + suffix
  const error = '异仓异常' + suffix
  const history = get => get(activity).then(view => {
    const find = group => view.sections.find(s => s.group === group)?.rows || []
    const box = find('containers').find(v => Number(v.id) === boxId)
    assert.equal(box?.barcode, barcode)
    assert.equal(Number(box.initialQty), quantity)
    assert.ok(find('progress').length)
    return { box, prints: find('print'), view }
  })
  await recordFailure(originalFailure)
  const initial = await origin(detail)
  assert.ok(initial.timeline.some(item => item.description === oldError))
  assert.equal(initial.printSummary.success, 1)
  assert.equal(initial.recentPrintJobs.find(j => j.id === originalFailure)?.errorMessage, oldError)
  assert.ok((await history(origin)).prints.some(j => j.printerName === name))
  const current = async (stage, get, authorized, onSite) => {
    const { box, prints, view } = await history(get)
    const data = await get(detail)
    if (onSite) {
      assert.equal(Number(box.remainingQty), quantity, stage)
    } else {
      assert.equal(box.remainingQty, null, stage)
      assert.equal(box.status, null, stage)
      assert.equal(box.locationCode, null, stage)
      assert.equal(box.state, '历史记录')
    }
    assert.equal(data.receiptStatus.key, initial.receiptStatus.key)
    assert.ok(data.recentPrintJobs.some(j => j.id === original))
    const real = data.recentPrintJobs.find(j => j.id === original)
    assert.equal(real.qty, onSite ? quantity : null, stage)
    if (authorized) {
      assert.ok(prints.some(j => j.id === jobs[2]))
      assert.ok(data.recentPrintJobs.some(j => j.errorMessage === error && j.printerName === name))
      if (stage === '已调出') assert.equal(box.locationCode, location.code)
    } else {
      for (const secret of [name, 'PB' + suffix, oldError, error, label]) {
        assert.equal(JSON.stringify([view, data]).includes(secret), false, stage)
      }
      assert.equal(data.printSummary.success, 1, stage)
      assert.equal(data.printSummary.failed, 0, stage)
      assert.equal(data.printSummary.awaitingPrint, 0, stage)
      assert.ok(prints.some(j => j.id === original))
      assert.ok(![...prints, ...data.recentPrintJobs].some(j => jobs.slice(2).includes(Number(j.id))))
    }
    assert.ok(!data.awaitingPrintJobIds.some(id => jobs.slice(2).includes(Number(id))))
    return { remaining: box.remainingQty, printCount: prints.filter(j => jobs.includes(j.id)).length }
  }
  return {
    async afterArrival() {
      await pool.query('UPDATE printers SET warehouse_id=? WHERE id=?', [second.warehouseId, printer])
      await job(second.warehouseId, 4, null, label)
      const failure = await job(second.warehouseId, 3, error, label)
      await recordFailure(failure)
      for (const path of [detail, activity]) {
        const history = JSON.stringify(await both(path))
        assert.ok(history.includes(error) && history.includes(oldError))
        const restricted = JSON.stringify(await origin(path))
        assert.ok(!restricted.includes(error) && !restricted.includes(oldError))
      }
      const old = await origin('print-jobs/' + originalFailure)
      assert.equal(old.status, 3)
      for (const key of ['printerId','printerCode','printerName','errorMessage','dispatchReason']) assert.equal(old[key], null)
      assert.equal((await both('print-jobs/' + originalFailure)).printerName, name)
      assert.equal((await origin('print-jobs?printerId=' + printer)).pagination.total, 0)
      assert.equal((await both('print-jobs?printerId=' + printer)).pagination.total, 4)
      await origin('print-jobs/' + failure, 403)
      await foreign(activity, 403)
      await foreign(detail, 403)
      return { origin: await current('已调出', origin, false, false), both: await current('已调出', both, true, true) }
    },
    async afterReturn() {
      const url = 'print-jobs/barcodes?category=inbound&keyword=' + encodeURIComponent(barcode)
      const last = await origin(url)
      assert.equal(last.pagination.total, 1)
      assert.equal(last.list[0].latestJob.id, original)
      assert.equal(last.list[0].latestJob.printerId, null)
      assert.equal((await origin(url + '&status=failed')).pagination.total, 0)
      assert.equal((await origin(url + '&status=success')).pagination.total, 1)
      assert.equal((await origin(url + '&recovery=1')).pagination.total, 0)
      assert.equal((await foreign(url)).pagination.total, 0)
      assert.equal((await both(url)).list[0].latestJob.id, jobs[3])
      return { origin: await current('已调回', origin, false, true), both: await current('已调回', both, true, true) }
    },
  }
}

module.exports = { prepareInboundActivityChecks }
