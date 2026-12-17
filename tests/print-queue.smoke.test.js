'use strict'

// 只在显式回环独立测试库验证队列；虚拟打印机没有任何真实消费客户端。
const assert = require('node:assert/strict')
const { prepareSmokeContext, login, randomRef } = require('./helpers/smokeTestKit')
const command = require('../backend/src/modules/print-jobs/print-jobs.command')
const dispatch = require('../backend/src/modules/print-jobs/print-jobs.dispatch')
const labels = require('../backend/src/modules/print-jobs/print-jobs.label-command')
const { pool: appPool } = require('../backend/src/config/db')

async function main() {
  const ctx = await prepareSmokeContext()
  const { pool, http } = ctx
  let failed = 0
  let passed = 0
  const check = async (title, fn) => {
    try { await fn(); passed++; console.log(`[PASS] ${title}`) }
    catch (e) { failed++; console.error(`[FAIL] ${title}: ${e.message}`) }
  }
  const code = randomRef('PRINT-Q')
  const clientId = `test-${code}`
  const originalEnvCode = process.env.INBOUND_LABEL_PRINTER_CODE
  const printerIds = []
  let warehouseId
  const [[smokePrinter]] = await pool.query('SELECT warehouse_id FROM printers WHERE id=?', [ctx.printer.id])
  try {
    await pool.query('UPDATE printers SET warehouse_id=? WHERE id=?', [ctx.warehouse.id, ctx.printer.id])
    const [w] = await pool.query('INSERT INTO inventory_warehouses (name, code) VALUES (?, ?)', ['打印队列专用仓', code])
    warehouseId = w.insertId
    const [p] = await pool.query('INSERT INTO printers (name,code,type,warehouse_id,client_id,status) VALUES (?,?,1,?,?,1)', ['虚拟标签机', code, warehouseId, clientId])
    printerIds.push(p.insertId)
    const printClient = await require('./helpers/printClientIdentity').provisionTestPrintClient(pool, { clientId, warehouseId })
    const { token, user } = await login(http, 'smoke_admin', 'SmokeAdmin123!')
    assert.ok(token, '测试账号应登录成功')
    const post = (route, json) => http.post(route, { token, headers: printClient.headers, json })
    const createJob = (extra = {}) => command.create({ printerId: p.insertId, warehouseId, jobType: 'product_label', title: '队列测试', contentType: 'zpl', content: '^XA^FDTEST^FS^XZ', ...extra })
    const claim = () => dispatch.claimClientJobs({ identity: printClient.identity, limit: 10 })
    const state = async id => (await pool.query('SELECT status,ack_token FROM print_jobs WHERE id=?', [id]))[0][0]

    await check('打印任务详情、重试和所有回执入口拒绝无效任务编号', async () => {
      const invalid = ['NaN', '0', '-1', '1.5', '1e2', '9007199254740992', '0x10']
      const actions = ['', '/retry', '/complete-local', '/complete-client', '/complete', '/fail-client', '/fail']
      for (const [i, action] of actions.entries()) {
        const url = `/api/print-jobs/${invalid[i]}${action}`
        const result = action ? await post(url, {}) : await http.get(url, { token })
        assert.equal(result.status, 400, action || 'detail')
        assert.equal(result.data.code, 'INVALID_ID', action || 'detail')
      }
    })

    await check('领取内容读取失败时仍可重领，提交后被回收的任务不下发', async () => {
      const first = await createJob()
      const second = await createJob()
      const acquire = appPool.getConnection
      let injectReadFailure = true
      appPool.getConnection = async (...args) => {
        const conn = await acquire.apply(appPool, args)
        let readBatch = false
        return new Proxy(conn, { get(target, key) {
          if (key === 'query') return async (sql, params) => {
            if (String(sql).includes('SELECT j.*') && params?.includes(first.id)) {
              readBatch = true
              if (injectReadFailure) throw new Error('injected print content read failure')
            }
            return target.query(sql, params)
          }
          if (key === 'commit') return async () => {
            await target.commit()
            if (readBatch) {
              // 模拟刚解除事务锁时，另一条连接已经将本批第一件收回。
              const [result] = await pool.query(
                'UPDATE print_jobs SET status=3, ack_token=NULL WHERE id=? AND status=1', [first.id],
              )
              assert.equal(result.affectedRows, 1)
            }
          }
          return typeof target[key] === 'function' ? target[key].bind(target) : target[key]
        } })
      }
      try {
        await assert.rejects(claim(), /injected print content read failure/)
        for (const { id } of [first, second]) {
          const row = await state(id)
          assert.equal(row.status, 0)
          assert.equal(row.ack_token, null)
        }
        injectReadFailure = false
        const batch = await claim()
        assert.equal((await state(first.id)).status, 3)
        assert.ok(!batch.some(j => j.id === first.id))
        const retained = batch.find(j => j.id === second.id)
        assert.ok(retained?.ackToken)
        assert.equal((await state(second.id)).ack_token, retained.ackToken)
        assert.equal((await post(`/api/print-jobs/${second.id}/complete-client`, { ackToken: retained.ackToken })).status, 200)
        assert.equal((await state(second.id)).status, 2)
      } finally {
        appPool.getConnection = acquire
      }
    })

    await check('缺少本次令牌的失败回执拒绝，正确令牌可失败并重试', async () => {
      const job = await createJob(); const a = (await claim()).find(j => j.id === job.id)
      const missing = await post(`/api/print-jobs/${job.id}/fail-client`, { errorMessage: 'missing token' })
      assert.equal(missing.status, 400)
      assert.equal((await state(job.id)).status, 1)
      assert.equal((await post(`/api/print-jobs/${job.id}/fail-client`, { ackToken: a.ackToken, errorMessage: 'failed A' })).status, 200)
      assert.equal((await post(`/api/print-jobs/${job.id}/retry`, {})).status, 200)
    })

    await check('旧失败回执不得覆盖新领取，新令牌仍可完成', async () => {
      const job = await createJob(); const a = (await claim()).find(j => j.id === job.id)
      assert.equal((await post(`/api/print-jobs/${job.id}/fail`, { ackToken: a.ackToken, errorMessage: 'failed A' })).status, 200)
      await command.retry(job.id)
      const b = (await claim()).find(j => j.id === job.id)
      assert.notEqual(a.ackToken, b.ackToken)
      assert.equal((await post(`/api/print-jobs/${job.id}/fail-client`, { ackToken: a.ackToken, errorMessage: 'late A' })).status, 409)
      assert.equal((await state(job.id)).ack_token, b.ackToken)
      assert.equal((await post(`/api/print-jobs/${job.id}/complete-client`, { ackToken: b.ackToken })).status, 200)
      assert.equal((await state(job.id)).status, 2)
      assert.equal((await post(`/api/print-jobs/${job.id}/fail-client`, { ackToken: b.ackToken, errorMessage: 'late B' })).status, 409)
    })

    await check('过期任务不能领取，新任务可领取且过期任务由扫描器处理', async () => {
      const old = await createJob(); const fresh = await createJob()
      await pool.query('UPDATE print_jobs SET expires_at=DATE_SUB(NOW(),INTERVAL 1 MINUTE) WHERE id=?', [old.id])
      const jobs = await claim()
      assert.ok(!jobs.some(j => j.id === old.id))
      assert.ok(jobs.some(j => j.id === fresh.id))
      await dispatch.expireStaleJobs()
      assert.equal((await state(old.id)).status, 3)
    })

    await check('并发客户端领取不会重复返回同一个任务', async () => {
      const jobs = await Promise.all(Array.from({ length: 4 }, () => createJob()))
      const batches = await Promise.all([claim(), claim()])
      const ids = batches.flat().map(j => j.id)
      assert.equal(ids.length, new Set(ids).size)
      assert.ok(jobs.every(j => ids.includes(j.id)))
    })

    await check('无面单绑定时不回退，专用绑定后可入队', async () => {
      const payload = { waybillId: Date.now(), warehouseId, content: '^XA^FDWAYBILL^FS^XZ' }
      // 2026-09-14：没有面单机绑定时不再静默丢弃，而是留一条「无打印机」记录
      // （打印记录页可见、绑定后可补打）；关键不变量仍是**不回退**到普通标签机。
      const noBinding = await labels.enqueueWaybillLabelJob(payload)
      assert.equal(noBinding.printerId, null)
      assert.equal(noBinding.unprintable, true)
      const [p2] = await pool.query('INSERT INTO printers (name,code,type,warehouse_id,client_id,status) VALUES (?,?,2,?,?,1)', ['虚拟面单机', `${code}-W`, warehouseId, clientId])
      printerIds.push(p2.insertId)
      await pool.query('INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code) VALUES (?, ?, ?, ?)', [warehouseId, 'waybill', p2.insertId, `${code}-W`])
      assert.equal((await labels.enqueueWaybillLabelJob(payload)).printerId, p2.insertId)
    })

    await check('指定仓无设备时拒绝跨仓环境兜底，同仓容器标签仍可入队', async () => {
      const [other] = await pool.query('INSERT INTO inventory_warehouses (name,code) VALUES (?,?)', ['无设备仓', `${code}-EMPTY`])
      try {
        process.env.INBOUND_LABEL_PRINTER_CODE = code
        const payload = { containerId: Date.now(), data: { container_code: 'C-TEST', product_name: '测试', qty: 1 } }
        // 2026-09-14：无设备仓不再静默丢弃，而是留一条「无打印机」记录；
        // 关键不变量是不能跨仓兜底到别的仓的打印机。
        const noDevice = await labels.enqueueContainerLabelJob({ ...payload, warehouseId: other.insertId })
        assert.equal(noDevice.printerId, null)
        assert.equal(noDevice.unprintable, true)
        await pool.query("INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code) VALUES (?,'container_label',?,?)", [warehouseId, p.insertId, code])
        assert.equal((await labels.enqueueContainerLabelJob({ ...payload, warehouseId })).printerId, p.insertId)
      } finally {
        await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [other.insertId])
      }
    })

    await check('入队只接受1–100整数份数，合法份数完整保存', async () => {
      for (const copies of [0, -1, 1.5, 101, '3', 'abc', true, {}, null]) {
        const res = await post('/api/print-jobs', { printerId: p.insertId, title: 'invalid copies', contentType: 'zpl', content: '^XA^XZ', copies })
        assert.equal(res.status, 400, `copies=${JSON.stringify(copies)}`)
      }
      assert.equal((await createJob({ copies: 3 })).copies, 3)
      assert.equal((await createJob({ copies: 100 })).copies, 100)
      assert.equal((await createJob()).copies, 1)
    })

    await check('事务回滚不会留下可领取打印任务', async () => {
      const conn = await pool.getConnection(); let id
      try {
        await conn.beginTransaction()
        const job = await command.createWithinTransaction(conn, { printerId: p.insertId, title: 'rollback', contentType: 'zpl', content: '^XA^XZ' })
        id = job.id; await conn.rollback()
      } finally { conn.release() }
      assert.equal(await state(id), undefined)
    })

    // 2026-09-14：补打中心不该给「从未进过打印队列」的塑料盒凭空造任务。
    // 塑料盒（container_type=2 / B 码）的条码由现场人工处理，只有真的打过任务的
    // （PDA 拆分勾选「打印新塑料盒条码」那种）才保留补打入口。
    const inboundQuery = require('../backend/src/modules/print-jobs/print-jobs.query')
    const fixtureIds = []
    const packageIds = []
    const taskIds = []
    const inboundList = async () => {
      const res = await inboundQuery.findBarcodeRecords({ category: 'inbound', pageSize: 200 })
      return (res.list ?? []).filter(r => fixtureIds.includes(r.recordId))
    }
    const addContainer = async (barcode, containerType, sourceRefType = null, targetWarehouseId = warehouseId) => {
      const [r] = await pool.query(
        'INSERT INTO inventory_containers (barcode,container_type,product_id,warehouse_id,status,initial_qty,remaining_qty,source_type,source_ref_type,is_legacy) VALUES (?,?,?,?,1,0,0,?,?,0)',
        [barcode, containerType, ctx.product.id, targetWarehouseId, sourceRefType ? 'container_split' : 'manual', sourceRefType],
      )
      fixtureIds.push(r.insertId)
      return r.insertId
    }
    const addJob = async (containerId, barcode) => {
      const [r] = await pool.query(
        "INSERT INTO print_jobs (printer_id,title,content_type,content,copies,priority,job_type,job_unique_key,ref_type,ref_id,ref_code,status) VALUES (?,?,'zpl','^XA^XZ',1,0,'container_label',?,'inventory_container',?,?,2)",
        [p.insertId, 'sut', `sut:${barcode}`, containerId, barcode],
      )
      return r.insertId
    }
    await require('./helpers/packageLabelLifecycle')({
      check, ctx, code, printerId: p.insertId, warehouseId, printClient, adminId: user.id, token,
    })
    await checkLabelRecovery({
      check, ctx, code, addContainer, fixtureIds, warehouseId, printerId: p.insertId, printClient, adminId: user.id,
    })
    // 2026-09-14 用户决定：补打中心 = 打印记录，只列**真的生成过打印任务**的对象。
    // 从未打印过的容器（含塑料盒）不再出现，其打印入口在业务单据本身（收货订单详情补打）。
    await check('补打中心=唯一码的打印记录：空盒不进，散货/库存条码要有记录才进', async () => {
      // 可复用空盒（塑料盒自身的码）：即使打过标签也不进（非唯一码）
      const reusable = await addContainer(`BP${code}`, 2, 'plastic_box_create')
      await addJob(reusable, `BP${code}`)
      // 拆分产生的散货（同为 B 码，但每次新建、唯一）：有打印记录就该进
      const splitBox = await addContainer(`BS${code}`, 2, 'container_split')
      await addJob(splitBox, `BS${code}`)
      const boxNever = await addContainer(`BT${code}`, 2, 'container_split')
      const invNever = await addContainer(`IT${code}`, 1)
      const invWithJob = await addContainer(`IJ${code}`, 1)
      await addJob(invWithJob, `IJ${code}`)
      const ids = (await inboundList()).map(r => r.recordId)
      assert.ok(!ids.includes(reusable), '可复用空盒（非唯一码）即使有打印记录也不应出现')
      assert.ok(!ids.includes(boxNever), '从未打印过的散货不应出现')
      assert.ok(!ids.includes(invNever), '从未打印过的库存容器不应出现（补打中心=打印记录）')
      assert.ok(ids.includes(splitBox), '有打印记录的拆分散货应保留（唯一码）')
      assert.ok(ids.includes(invWithJob), '有打印记录的库存容器应保留')
    })
    await check('补打接口只接受有打印记录的对象', async () => {
      const boxNever = await addContainer(`BX${code}`, 2, 'container_split')
      const reusable = await addContainer(`BZ${code}`, 2, 'plastic_box_create')
      await addJob(reusable, `BZ${code}`)
      const invNever = await addContainer(`IX${code}`, 1)
      const invWithJob = await addContainer(`IY${code}`, 1)
      await addJob(invWithJob, `IY${code}`)
      for (const id of [boxNever, invNever]) {
        await assert.rejects(
          () => labels.reprintBarcodeRecord({ category: 'inbound', recordId: id, createdBy: 1, requestKey: `reprint-v2-${Date.now()}-${randomRef('manual-reprint')}` }),
          (e) => e.code === 'PRINT_BARCODE_NO_PRINT_RECORD',
        )
      }
      // 非唯一码（可复用空盒）即使有打印记录也从这里拒绝，指向塑料盒功能
      await assert.rejects(
        () => labels.reprintBarcodeRecord({ category: 'inbound', recordId: reusable, createdBy: 1, requestKey: `reprint-v2-${Date.now()}-${randomRef('manual-reprint')}` }),
        (e) => e.code === 'PRINT_BARCODE_NOT_UNIQUE',
      )
      assert.ok((await labels.reprintBarcodeRecord({ category: 'inbound', recordId: invWithJob, createdBy: 1, requestKey: `reprint-v2-${Date.now()}-${randomRef('manual-reprint')}` }))?.id, '有打印记录的容器应能补打')
    })
    await check('可复用空盒不进打印记录，但在「塑料盒」功能里可重复打印', async () => {
      const box = await addContainer(`BH${code}`, 2, 'plastic_box_create')
      const boxSvc = require('../backend/src/modules/plastic-boxes/plastic-boxes.service')
      const job = await boxSvc.printLabel(box, { userId: null, scopeWarehouseIds: null })
      assert.ok(job?.id, '塑料盒页面重打应生成打印任务')
      const ids = (await inboundList()).map(r => r.recordId)
      assert.ok(!ids.includes(box), '即使这次打印产生了任务，可复用空盒也不应出现在打印记录页')
    })
    // 2026-09-14 用户决定（方案 A）：没有可用打印机时也要留打印记录，
    // 对象因此出现在打印记录页，绑定打印机后可以从那里补打。
    await check('没有可用打印机时也留打印记录，对象因此可被找到', async () => {
      const [npWh] = await pool.query('INSERT INTO inventory_warehouses (name,code) VALUES (?,?)', ['无标签机仓', `${code}-NP`])
      try {
        const cid = await addContainer(`IP${code}`, 1, null, npWh.insertId)
        const job = await labels.enqueueContainerLabelJob({
          containerId: cid,
          warehouseId: npWh.insertId,
          data: { container_code: `IP${code}`, product_name: '测试', qty: 1 },
          createdBy: null,
          jobUniqueKey: `sut-noprinter:${code}`,
        })
        assert.equal(job.printerId, null, '没有可用打印机时不应绑定打印机')
        assert.equal(job.unprintable, true, '应标记为只留记录')
        const ids = (await inboundList()).map(r => r.recordId)
        assert.ok(ids.includes(cid), '有打印记录的容器（即使没打成）应出现在打印记录页')
      } finally {
        await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [npWh.insertId])
      }
    })
    await check('出库箱贴同样只列有打印记录的对象', async () => {
      const [wt] = await pool.query(
        'INSERT INTO warehouse_tasks (task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name) VALUES (?,0,?,?,?,?,?)',
        [`SUT${code}`, `SO${code}`, ctx.customer.id, ctx.customer.name, ctx.warehouse.id, ctx.warehouse.name],
      )
      taskIds.push(wt.insertId)
      const makePkg = async (barcode) => {
        const [r] = await pool.query('INSERT INTO packages (barcode,warehouse_task_id,status) VALUES (?,?,1)', [barcode, wt.insertId])
        packageIds.push(r.insertId)
        return r.insertId
      }
      const never = await makePkg(`LB${code}`)
      const withJob = await makePkg(`LJ${code}`)
      await pool.query(
        "INSERT INTO print_jobs (printer_id,title,content_type,content,copies,priority,job_type,job_unique_key,ref_type,ref_id,ref_code,status) VALUES (?,?,'zpl','^XA^XZ',1,0,'package_label',?,'package',?,?,2)",
        [p.insertId, 'sut', `sut-pkg:${code}`, withJob, `LJ${code}`],
      )
      const listed = await inboundQuery.findBarcodeRecords({ category: 'outbound', pageSize: 200 })
      const ids = (listed.list ?? []).filter(r => packageIds.includes(r.recordId)).map(r => r.recordId)
      assert.ok(!ids.includes(never), '从未打印过的箱贴不应出现')
      assert.ok(ids.includes(withJob), '有打印记录的箱贴应保留')
      // 出库计数查询原先把最新任务子查询别名写成 j，而状态条件按 pj 拼——一带状态筛选就报
      // Unknown column 'pj.status'。这里同时钉住别名已统一。
      const filtered = await inboundQuery.findBarcodeRecords({ category: 'outbound', status: 'success', pageSize: 200 })
      assert.ok((filtered.list ?? []).some(r => r.recordId === withJob), '出库带状态筛选应能正常查询并命中已打印记录')
      await assert.rejects(
        () => labels.reprintBarcodeRecord({ category: 'outbound', recordId: never, createdBy: 1, requestKey: `reprint-v2-${Date.now()}-${randomRef('manual-reprint')}` }),
        (e) => e.code === 'PRINT_BARCODE_NO_PRINT_RECORD',
      )
    })
    await check('三类打印记录 HTTP 筛选与计数区分未配置、TTL、失联和普通失败', async () => {
      const [task] = await pool.query(
        'INSERT INTO warehouse_tasks (task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name) VALUES (?,0,?,?,?,?,?)',
        [`STAT${code}`, `SO${code}`, ctx.customer.id, ctx.customer.name, ctx.warehouse.id, ctx.warehouse.name],
      )
      let containerId, packageId, inboundTaskId
      const jobIds = []
      try {
        const barcode = `STAT${code}`
        containerId = await addContainer(barcode, 1)
        const [inboundTask] = await pool.query('INSERT INTO inbound_tasks (task_no,warehouse_id,status,submitted_at) VALUES (?,?,2,NOW())', [barcode, ctx.warehouse.id])
        inboundTaskId = inboundTask.insertId
        await pool.query('UPDATE inventory_containers SET inbound_task_id=? WHERE id=?', [inboundTaskId, containerId])
        const [pkg] = await pool.query('INSERT INTO packages (barcode,warehouse_task_id,status) VALUES (?,?,1)', [barcode, task.insertId])
        packageId = pkg.insertId
        for (const [category, refType, refId] of [['inbound', 'inventory_container', containerId], ['outbound', 'package', packageId], ['logistics', 'waybill', task.insertId]]) {
          const [job] = await pool.query(
            "INSERT INTO print_jobs (printer_id,warehouse_id,title,content_type,content,job_type,ref_type,ref_id,ref_code,status,error_message) VALUES (NULL,?,?,'zpl','^XA^XZ',?,?,?, ?,3,'no printer available')",
            [ctx.warehouse.id, barcode, { inbound: 'container_label', outbound: 'package_label', logistics: 'waybill' }[category], refType, refId, barcode],
          )
          jobIds.push(job.insertId)
          const samples = [
            { printerId: null, error: 'no printer available', status: 'unassigned' },
            { printerId: p.insertId, error: 'no printer available', status: 'timeout' },
            { printerId: p.insertId, error: 'print client went offline', status: 'timeout' },
            { printerId: null, error: 'label render failed: LABEL_RENDER_INVALID', status: 'failed' },
          ]
          for (const sample of samples) {
            await pool.query('UPDATE print_jobs SET printer_id=?,error_message=? WHERE id=?', [sample.printerId, sample.error, job.insertId])
            if (category === 'inbound') {
              const response = await http.get(`/api/inbound-tasks/${inboundTaskId}`, { token })
              assert.equal(response.status, 200)
              const detail = response.data.data
              assert.equal(detail.printSummary[sample.status], 1)
              assert.equal(detail.printSummary.timeout, sample.status === 'timeout' ? 1 : 0)
              assert.equal(detail.printStatus.key, sample.status)
              assert.equal(detail.recentPrintJobs[0].statusKey, sample.status)
            }
            for (const status of ['unassigned', 'timeout', 'failed']) {
              const response = await http.get(`/api/print-jobs/barcodes?category=${category}&keyword=${encodeURIComponent(barcode)}&status=${status}`, { token })
              assert.equal(response.status, 200)
              const result = response.data.data
              const expectedCount = sample.status === status ? 1 : 0
              assert.equal(result.list.length, expectedCount, `${category}/${sample.error}/${status}: list`)
              assert.equal(Number(result.pagination.total), expectedCount, `${category}/${sample.error}/${status}: count`)
              if (expectedCount) assert.equal(result.list[0].latestJob.statusKey, status, `${category}: derived state agrees with SQL`)
            }
          }
          if (category === 'inbound') {
            for (const [raw, key] of [[0, 'queued'], [1, 'printing'], [2, 'success']]) {
              await pool.query('UPDATE print_jobs SET printer_id=?,status=?,error_message=NULL,updated_at=NOW() WHERE id=?', [p.insertId, raw, job.insertId])
              const response = await http.get(`/api/inbound-tasks/${inboundTaskId}`, { token })
              assert.equal(response.status, 200)
              assert.equal(response.data.data.printSummary[key], 1)
              assert.equal(response.data.data.printSummary.timeout, 0)
              assert.equal(response.data.data.recentPrintJobs[0].statusKey, key)
            }
          }
        }
      } finally {
        if (jobIds.length) {
          await pool.query('DELETE FROM print_jobs WHERE id IN (?)', [jobIds])
          const [[{ remaining }]] = await pool.query('SELECT COUNT(*) AS remaining FROM print_jobs WHERE id IN (?)', [jobIds])
          assert.equal(Number(remaining), 0)
        }
        if (containerId) await pool.query('DELETE FROM inventory_containers WHERE id=?', [containerId])
        if (inboundTaskId) await pool.query('DELETE FROM inbound_tasks WHERE id=?', [inboundTaskId])
        if (packageId) await pool.query('DELETE FROM packages WHERE id=?', [packageId])
        await pool.query('DELETE FROM warehouse_tasks WHERE id=?', [task.insertId])
      }
    })
    await pool.query('DELETE FROM print_jobs WHERE ref_type=? AND ref_id IN (?)', ['inventory_container', fixtureIds])
    await pool.query('DELETE FROM inventory_containers WHERE id IN (?)', [fixtureIds])
    if (packageIds.length) {
      await pool.query("DELETE FROM print_jobs WHERE ref_type='package' AND ref_id IN (?)", [packageIds])
      await pool.query('DELETE FROM packages WHERE id IN (?)', [packageIds])
    }
    if (taskIds.length) await pool.query('DELETE FROM warehouse_tasks WHERE id IN (?)', [taskIds])
  } finally {
    if (originalEnvCode === undefined) delete process.env.INBOUND_LABEL_PRINTER_CODE
    else process.env.INBOUND_LABEL_PRINTER_CODE = originalEnvCode
    if (printerIds.length) {
      await pool.query('DELETE FROM print_jobs WHERE printer_id IN (?)', [printerIds])
      await pool.query('DELETE FROM printer_health_stats WHERE printer_id IN (?)', [printerIds])
      await pool.query('DELETE FROM printer_bindings WHERE printer_id IN (?)', [printerIds])
      await pool.query('DELETE FROM printers WHERE id IN (?)', [printerIds])
    }
    await pool.query('DELETE FROM print_clients WHERE client_id=?', [clientId])
    if (warehouseId) await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [warehouseId])
    await pool.query('UPDATE printers SET warehouse_id=? WHERE id=?', [smokePrinter.warehouse_id, ctx.printer.id])
    await ctx.close(); await appPool.end()
  }
  console.log(`${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
async function checkLabelRecovery({ check, ctx, code, addContainer, fixtureIds, warehouseId, printerId, printClient, adminId }) {
  const { pool, product } = ctx
  const scope = [warehouseId]
  const operator = { userId: ctx.warehouseUser.id, realName: '测试作业员' }
  const keys = []
  const key = () => {
    const value = `reprint-v2-${Date.now()}-${randomRef('queue')}`
    keys.push(value)
    return value
  }
  const release = ids => labels.releaseManualPrintJobs(ids, { scopeWarehouseIds: scope, pdaWarehouseId: warehouseId })
  const reprint = (recordId, requestKey = key(), createdBy = adminId) =>
    labels.reprintBarcodeRecord({ category: 'inbound', recordId, createdBy, scopeWarehouseIds: scope, requestKey })
  const hold = async (cid, barcode) => labels.enqueueContainerLabelJob({
    containerId: cid, warehouseId, manualHold: true, data: { container_code: barcode, qty: 1 }, jobUniqueKey: randomRef('hold'),
  })
  const original = async () => {
    const barcode = randomRef('IQ')
    const cid = await addContainer(barcode, 1)
    const job = await hold(cid, barcode)
    assert.equal(job.status, 4)
    return { cid, id: job.id, barcode }
  }
  const withoutPrinter = async fn => {
    await pool.query('UPDATE printers SET status=0 WHERE id=?', [printerId])
    try { return await fn() } finally { await pool.query('UPDATE printers SET status=1 WHERE id=?', [printerId]) }
  }
  const failedRelease = async () => {
    const source = await original()
    const failed = await withoutPrinter(() => release([source.id]))
    assert.deepEqual(failed.failedIds, [source.id])
    assert.equal(failed.noPrinterCount, 1)
    return source
  }
  const claim = (client = printClient, limit = 10) => dispatch.claimClientJobs({ identity: client.identity, scopeWarehouseIds: scope, limit })
  const claimFor = async cid => (await claim()).filter(j => j.refType === 'inventory_container' && j.refId === cid)
  const complete = (j, client = printClient) => command.complete(j.id, { ackToken: j.ackToken }, scope, client.identity)
  const fail = j => command.fail(j.id, { ackToken: j.ackToken, errorMessage: '合成失败' }, scope, printClient.identity)
  const jobsFor = async cid => (await pool.query(
    "SELECT id,status FROM print_jobs WHERE warehouse_id=? AND ref_type='inventory_container' AND ref_id=? ORDER BY id",
    [warehouseId, cid]))[0]
  // 只临时隔离本例已结束的后继记录，模拟保留期届满，不调用全库清理。
  const withoutFinished = async (ids, run, refType = 'inventory_container') => {
    const [hidden] = await pool.query(
      "UPDATE print_jobs SET ref_type='test_finished' WHERE id IN (?) AND ref_type=? AND status IN (2,3)", [ids, refType])
    try {
      assert.equal(hidden.affectedRows, ids.length)
      await run()
    } finally {
      await pool.query("UPDATE print_jobs SET ref_type=? WHERE id IN (?) AND ref_type='test_finished'", [refType, ids])
    }
  }
  try {
    await check('无机释放失败后补打，旧释放在排队、领取和完成后均只认原补打任务', async () => {
      const { cid, id } = await failedRelease()
      const requestKey = key()
      const queued = await reprint(cid, requestKey)
      const before = await release([id])
      const claimed = await claimFor(cid)
      assert.deepEqual(claimed.map(j => j.id), [queued.id])
      assert.deepEqual(before.releasedIds, [])
      assert.deepEqual((await release([id])).releasedIds, [])
      await complete(claimed[0])
      assert.deepEqual((await release([id])).releasedIds, [])
      assert.deepEqual(await reprint(cid, requestKey), JSON.parse(JSON.stringify(queued)))
      assert.deepEqual(await claimFor(cid), [])
      const extra = await reprint(cid)
      assert.notEqual(extra.id, queued.id)
      const [again] = await claimFor(cid)
      assert.equal(again.id, extra.id)
      await complete(again)
    })
    await check('补打完成后才首次重放旧释放，也不能再领取', async () => {
      const { cid, id } = await failedRelease()
      await reprint(cid)
      await complete((await claimFor(cid))[0])
      await release([id])
      assert.deepEqual((await claimFor(cid)).map(j => j.id), [])
    })
    await check('已领取失败只能明确重试，补打后旧重试不得恢复第二份', async () => {
      const { cid, id } = await original()
      await release([id])
      await fail((await claimFor(cid))[0])
      assert.deepEqual((await release([id])).failedIds, [id])
      assert.equal((await command.retry(id, scope)).id, id)
      await fail((await claimFor(cid))[0])
      const next = await reprint(cid)
      const [[old]] = await pool.query('SELECT error_message,claimed_client_id FROM print_jobs WHERE id=?', [id])
      assert.equal(old.error_message, '合成失败')
      assert.equal(old.claimed_client_id, printClient.clientId)
      const blocked = () => assert.rejects(command.retry(id, scope), { code: 'PRINT_JOB_STATE_CONFLICT' })
      await blocked()
      const claimed = await claimFor(cid)
      assert.deepEqual(claimed.map(j => j.id), [next.id])
      await blocked()
      await complete(claimed[0])
      await blocked()
      await withoutFinished([next.id], blocked)
      assert.deepEqual(await claimFor(cid), [])
    })
    await check('原待手动、无机补打失败、恢复补打同时存在，混合释放只领一张', async () => {
      const { cid, id } = await original()
      const offline = await withoutPrinter(() => reprint(cid))
      assert.equal(offline.queued, false)
      assert.deepEqual(await jobsFor(cid), [{ id, status: 4 }, { id: offline.jobId, status: 3 }])
      const fresh = await reprint(cid)
      assert.deepEqual(await jobsFor(cid), [{ id, status: 3 }, { id: offline.jobId, status: 3 }, { id: fresh.id, status: 0 }])
      await release([fresh.id, offline.jobId, id])
      const claimed = await claimFor(cid)
      assert.deepEqual(claimed.map(j => j.id), [fresh.id])
      await complete(claimed[0])
      await release([id, offline.jobId])
      await withoutFinished([fresh.id], async () => {
        assert.deepEqual((await release([offline.jobId])).releasedIds, [])
      })
      await withoutFinished([fresh.id, offline.jobId], async () => {
        await release([id])
        assert.deepEqual((await claimFor(cid)).map(j => j.id), [])
        await assert.rejects(command.retry(id, scope), { code: 'PRINT_JOB_STATE_CONFLICT' })
      })
      assert.deepEqual(await jobsFor(cid), [{ id, status: 3 }, { id: offline.jobId, status: 3 }, { id: fresh.id, status: 2 }])
      assert.deepEqual(await claimFor(cid), [])
    })
    await check('中心原地释放待打印记录时，终止更早的待打印任务', async () => {
      const { cid, id, barcode } = await original()
      const later = await hold(cid, barcode)
      assert.equal((await reprint(cid)).id, later.id)
      await complete((await claimFor(cid))[0])
      await withoutFinished([later.id], async () => {
        await release([id])
        assert.deepEqual((await claimFor(cid)).map(j => j.id), [])
      })
    })
    await check('人工确认后重试较新失败记录，旧待打印任务也不能在保留期后恢复', async () => {
      const { cid, id } = await original()
      const newer = await command.create({ refType: 'inventory_container', refId: cid, warehouseId, printerId,
        title: '合成历史记录', jobType: 'container_label', contentType: 'zpl', content: '^XA^XZ' })
      await fail((await claimFor(cid))[0])
      await command.retry(newer.id, scope)
      await complete((await claimFor(cid))[0])
      await withoutFinished([newer.id], async () => {
        assert.deepEqual((await release([id])).releasedIds, [])
        await assert.rejects(command.retry(id, scope), { code: 'PRINT_JOB_STATE_CONFLICT' })
      })
    })
    await check('活跃任务后又登记待打印标签，补打不能跳过仍在排队的任务', async () => {
      const { cid, id, barcode } = await original()
      await release([id])
      const later = await hold(cid, barcode)
      const result = await reprint(cid)
      assert.equal(result.id, id)
      const [queued] = await claimFor(cid)
      await complete(queued)
      assert.deepEqual((await release([later.id])).releasedIds, [later.id])
      await complete((await claimFor(cid))[0])
    })
    await check('同源多条尚未入队时只释放最新一条，不受其他仓库和用途影响', async () => {
      const { cid, id, barcode } = await original()
      const latest = await hold(cid, barcode)
      const other = { manualHold: true, refType: 'inventory_container', refId: cid, title: '其他用途', contentType: 'zpl', content: '^XA^XZ' }
      await command.create({ ...other, warehouseId, jobType: 'pick_label' })
      const elsewhere = await command.create({ ...other, warehouseId: ctx.warehouse.id, jobType: 'container_label' })
      await assert.rejects(release([id, elsewhere.id]), { code: 'WAREHOUSE_SCOPE_DENIED' })
      const result = await release([latest.id, id])
      assert.deepEqual(result.releasedIds, [latest.id])
      assert.deepEqual(result.failedIds, [])
      const claimed = await claimFor(cid)
      assert.deepEqual(claimed.map(j => j.id), [latest.id])
      await complete(claimed[0])
      await withoutFinished([latest.id], async () => assert.deepEqual((await release([id])).releasedIds, []))
      assert.deepEqual((await release([id])).releasedIds, [])
    })
    await check('已换仓的容器不允许原仓释放，双仓账号也须按现仓补打', async () => {
      const { cid, id } = await original()
      const both = [warehouseId, ctx.warehouse.id]
      await pool.query('UPDATE inventory_containers SET warehouse_id=? WHERE id=?', [ctx.warehouse.id, cid])
      await assert.rejects(release([id]), { code: 'WAREHOUSE_SCOPE_DENIED' })
      await assert.rejects(labels.releaseManualPrintJobs([id], { scopeWarehouseIds: both, pdaWarehouseId: warehouseId }),
        { code: 'PDA_WAREHOUSE_MISMATCH' })
      await assert.rejects(labels.releaseManualPrintJobs([id], { scopeWarehouseIds: both }), { code: 'PRINT_WAREHOUSE_MISMATCH' })
      assert.deepEqual(await jobsFor(cid), [{ id, status: 4 }])
      assert.deepEqual(await claimFor(cid), [])
    })
    await check('换仓后旧失败任务不能重试，现仓新请求能打印并回放', async () => {
      const { cid, id } = await original()
      await release([id])
      await fail((await claimFor(cid))[0])
      await pool.query('UPDATE inventory_containers SET warehouse_id=? WHERE id=?', [ctx.warehouse.id, cid])
      await assert.rejects(command.retry(id, scope), { code: 'WAREHOUSE_SCOPE_DENIED' })
      await assert.rejects(command.retry(id, [warehouseId, ctx.warehouse.id]), { code: 'PRINT_WAREHOUSE_MISMATCH' })
      assert.deepEqual(await claimFor(cid), [])
      const barcode = randomRef('IM')
      const moved = await addContainer(barcode, 1, null, ctx.warehouse.id)
      const old = await command.create({ refType: 'inventory_container', refId: moved, warehouseId: ctx.warehouse.id,
        title: '迁入前', jobType: 'container_label', manualHold: true })
      await pool.query('UPDATE inventory_containers SET warehouse_id=? WHERE id=?', [warehouseId, moved])
      const requestKey = key(), fresh = await reprint(moved, requestKey)
      assert.notEqual(fresh.id, old.id)
      const [[prior]] = await pool.query('SELECT status,warehouse_id FROM print_jobs WHERE id=?', [old.id])
      assert.deepEqual(prior, { status: 4, warehouse_id: ctx.warehouse.id })
      const [claimed] = await claimFor(moved)
      assert.equal(claimed.id, fresh.id)
      await complete(claimed)
      assert.deepEqual(await reprint(moved, requestKey), JSON.parse(JSON.stringify(fresh)))
      assert.deepEqual(await claimFor(moved), [])
    })
    await check('同一面单的旧待打印记录不能越过已排队补打', async () => {
      const waybillId = Date.now()
      const payload = { waybillId, warehouseId, content: '^XA^FDWAYBILL^FS^XZ', manualHold: true }
      const first = await labels.enqueueWaybillLabelJob(payload)
      const latest = await labels.enqueueWaybillLabelJob({ ...payload, jobUniqueKey: randomRef('waybill') })
      await release([latest.id])
      const result = await labels.reprintBarcodeRecord({ category: 'logistics', recordId: first.id,
        createdBy: adminId, scopeWarehouseIds: scope, requestKey: key() })
      assert.equal(result.id, latest.id)
      const claimed = (await claim()).filter(j => j.refType === 'waybill' && j.refId === waybillId)
      assert.deepEqual(claimed.map(j => j.id), [latest.id])
      await complete(claimed[0])
    })
    await check('面单原地释放及失败后克隆均终止旧记录，保留来源和补打回执', async () => {
      const waybillId = Date.now()
      const holdWaybill = () => labels.enqueueWaybillLabelJob({ waybillId, warehouseId, content: '^XA^FDTEST^FS^XZ',
        manualHold: true, jobUniqueKey: randomRef('waybill') })
      const first = await holdWaybill(), later = await holdWaybill()
      const center = (recordId, requestKey) => labels.reprintBarcodeRecord({
        category: 'logistics', recordId, createdBy: adminId, scopeWarehouseIds: scope, requestKey })
      const firstKey = key(), nextKey = key()
      const queued = await center(later.id, firstKey)
      assert.equal(queued.id, later.id)
      const byId = async (id) => (await claim()).find(j => j.id === id)
      await fail(await byId(later.id))
      const clone = await center(later.id, nextKey)
      assert.notEqual(clone.id, later.id)
      assert.equal(clone.sourcePrintJobId, later.id)
      assert.equal((await center(first.id, key())).id, clone.id)
      await complete(await byId(clone.id))
      assert.deepEqual(await center(later.id, firstKey), JSON.parse(JSON.stringify(queued)))
      assert.deepEqual(await center(later.id, nextKey), JSON.parse(JSON.stringify(clone)))
      await withoutFinished([clone.id], async () => {
        await assert.rejects(command.retry(later.id, scope), { code: 'PRINT_JOB_STATE_CONFLICT' })
      }, 'waybill')
      await withoutFinished([later.id, clone.id], async () => {
        assert.deepEqual((await release([first.id])).releasedIds, [])
      }, 'waybill')
    })
    await check('已作废来源不因释放、重试或补打重入打印队列', async () => {
      const { cid, id } = await original()
      await pool.query('UPDATE inventory_containers SET status=3 WHERE id=?', [cid])
      assert.deepEqual((await release([id])).voidedIds, [id])
      await assert.rejects(command.retry(id, scope), { code: 'PRINT_BARCODE_CONTAINER_VOID' })
      await assert.rejects(reprint(cid), { code: 'PRINT_BARCODE_CONTAINER_VOID' })
      assert.deepEqual(await jobsFor(cid), [{ id, status: 3 }])
      assert.deepEqual(await claimFor(cid), [])
    })
    await check('两账号不同意图和旧释放并发只留一份，各键重放均返回原任务', async () => {
      const { cid, id } = await failedRelease()
      const first = key(), second = key()
      const [a, b] = await Promise.all([reprint(cid, first), reprint(cid, second, operator.userId), release([id])])
      assert.equal(a.id, b.id)
      const claimed = await claimFor(cid)
      assert.deepEqual(claimed.map(j => j.id), [a.id])
      await complete(claimed[0])
      assert.deepEqual(await reprint(cid, first), JSON.parse(JSON.stringify(a)))
      assert.deepEqual(await reprint(cid, second, operator.userId), JSON.parse(JSON.stringify(b)))
      assert.deepEqual(await claimFor(cid), [])
    })
    await check('新补打和旧失败重试并发只领取一份，核对后的明确重试不受普通释放替代', async () => {
      const { cid, id } = await original()
      await release([id])
      await fail((await claimFor(cid))[0])
      const [center, retry] = await Promise.all([
        reprint(cid), command.retry(id, scope).catch(e => {
          assert.equal(e.code, 'PRINT_JOB_STATE_CONFLICT')
          return null
        }),
      ])
      if (retry) assert.equal(retry.id, center.id)
      const claimed = await claimFor(cid)
      assert.deepEqual(claimed.map(j => j.id), [center.id])
      await complete(claimed[0])
    })
    const checkSurplus = (title, run) => check(title, async () => {
      const stockcheck = require('../backend/src/modules/stockcheck/stockcheck.service')
      const [loc] = await pool.query('INSERT INTO warehouse_locations (warehouse_id,code) VALUES (?,?)', [warehouseId, code])
      const [head] = await pool.query("INSERT INTO inventory_checks (check_no,warehouse_id,warehouse_name,operator_id,operator_name,status) VALUES (?,?,'合成仓',?,'测试',1)", [code, warehouseId, operator.userId])
      const [line] = await pool.query('INSERT INTO inventory_check_items (check_id,product_id,product_code,product_name,unit,book_qty) VALUES (?,?,?,?,?,0)', [head.insertId, product.id, product.code, product.name, product.unit])
      try {
        const register = async requestKey => {
          const entry = await stockcheck.registerSurplusEntry(head.insertId, line.insertId,
            { locationId: loc.insertId, qty: 1 }, operator, scope, warehouseId, requestKey)
          if (!fixtureIds.includes(entry.containerId)) fixtureIds.push(entry.containerId)
          return entry
        }
        const missedTwice = () => withoutPrinter(async () => {
          const entry = await register(key())
          const requestKey = key()
          const missed = await reprint(entry.containerId, requestKey)
          assert.equal(missed.queued, false)
          return { entry, requestKey, missed }
        })
        await run({ stockcheck, register, checkId: head.insertId, missedTwice })
      } finally {
        await pool.query('DELETE FROM inventory_check_surplus_entries WHERE check_id=?', [head.insertId])
        await pool.query('DELETE FROM inventory_check_items WHERE check_id=?', [head.insertId])
        await pool.query('DELETE FROM inventory_checks WHERE id=?', [head.insertId])
        await pool.query('DELETE FROM warehouse_locations WHERE id=?', [loc.insertId])
      }
    })
    await checkSurplus('无机盘盈在回执和明细保留任务号，补绑可重试并与补打竞争，普通接口不虚报可打印数', async ({ stockcheck, register, checkId }) => {
      const requestKey = key()
      const [one, two] = await withoutPrinter(async () => {
        const barcode = randomRef('INP'), cid = await addContainer(barcode, 1)
        const summary = await labels.enqueueQtyChangedContainerLabels({ warehouseId, containers: [{ containerId: cid, barcode, qty: 1 }] })
        assert.equal(summary.noPrinterCount, 1)
        assert.deepEqual(summary.printJobIds, [])
        assert.deepEqual(summary.printJobByContainerId, {})
        return [await register(requestKey), await register(key())]
      })
      const detail = await stockcheck.getScanItems(checkId, scope)
      for (const entry of [one, two]) {
        const [row] = await jobsFor(entry.containerId)
        assert.equal(row.status, 3)
        assert.equal(entry.printJobId, row.id)
        assert.equal(detail.items[0].surplusEntries.find(s => s.id === entry.surplusId).printJobId, row.id)
      }
      assert.deepEqual(await register(requestKey), one)
      assert.deepEqual((await release([one.printJobId])).releasedIds, [one.printJobId])
      assert.deepEqual((await release([one.printJobId])).alreadyQueuedIds, [one.printJobId])
      const [recovered] = await claimFor(one.containerId)
      assert.ok(recovered.content)
      await complete(recovered)
      const [center] = await Promise.all([reprint(two.containerId), release([two.printJobId])])
      const claimed = await claimFor(two.containerId)
      assert.deepEqual(claimed.map(j => j.id), [center.id])
      await complete(claimed[0])
      assert.deepEqual((await release([two.printJobId])).releasedIds, [])
    })
    await checkSurplus('取消盘点只终止本单盘盈未领取任务，保留已领取、已完成和其他来源', async ({ stockcheck, register, checkId }) => {
      const done = await register(key())
      await release([done.printJobId])
      await complete((await claimFor(done.containerId))[0])
      const held = await register(key())
      await release([held.printJobId])
      const [printing] = await claimFor(held.containerId)
      const pending = await register(key())
      const waiting = await register(key())
      const other = await original()
      await release([pending.printJobId, other.id])
      const box = await command.create({
        warehouseId, refType: 'package', refId: pending.containerId, jobType: 'package_label', title: '同号箱贴', manualHold: true,
      })
      try {
        await stockcheck.cancel(checkId, scope, { pdaWarehouseId: warehouseId })
        const [[sameId]] = await pool.query('SELECT status FROM print_jobs WHERE id=?', [box.id])
        assert.equal(sameId.status, 4)
      } finally {
        await pool.query("DELETE FROM print_jobs WHERE id=? AND ref_type='package'", [box.id])
      }
      const status = await Promise.all([done, held, pending, waiting].map(async entry => (await jobsFor(entry.containerId))[0].status))
      const jobs = await claim()
      const received = jobs.map(job => job.id)
      await complete(printing)
      for (const job of jobs) await complete(job)
      assert.deepEqual(received, [other.id], `取消后仍可领取，本单排队 ${pending.printJobId}，其他任务 ${other.id}，领取 ${received}，完成/已领/排队/待释放状态 ${status}`)
      assert.deepEqual(status, [2, 1, 3, 3])
      assert.deepEqual((await release([pending.printJobId, waiting.printJobId])).voidedIds, [pending.printJobId, waiting.printJobId])
    })
    await checkSurplus('盘盈登记和同源补打都缺机，恢复绑定后原任务号只释放一次', async ({ stockcheck, checkId, missedTwice }) => {
      const { entry, requestKey, missed } = await missedTwice()
      const oldId = entry.printJobId
      const detail = await stockcheck.getScanItems(checkId, scope)
      assert.equal(detail.items[0].surplusEntries[0].printJobId, oldId)
      assert.deepEqual(await jobsFor(entry.containerId), [{ id: oldId, status: 3 }, { id: missed.jobId, status: 3 }])
      assert.deepEqual((await labels.releaseManualPrintJobs([oldId], { scopeWarehouseIds: scope })).failedIds, [oldId])
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        await conn.query('SELECT id FROM inventory_checks WHERE id=? FOR UPDATE', [checkId])
        assert.deepEqual((await release([oldId])).failedIds, [oldId])
      } finally {
        await conn.rollback()
        conn.release()
      }
      const result = await release([oldId])
      assert.deepEqual(result.releasedIds, [missed.jobId], JSON.stringify(result))
      assert.deepEqual(result.failedIds, [])
      assert.deepEqual((await release([oldId])).alreadyQueuedIds, [missed.jobId])
      const claimed = await claimFor(entry.containerId)
      assert.deepEqual(claimed.map(j => j.id), [missed.jobId])
      assert.deepEqual((await release([oldId])).alreadyQueuedIds, [missed.jobId])
      await complete(claimed[0])
      assert.equal((await stockcheck.getScanItems(checkId, scope)).items[0].surplusEntries[0].printJobId, oldId)
      assert.deepEqual(await reprint(entry.containerId, requestKey), JSON.parse(JSON.stringify(missed)))
      assert.deepEqual((await release([oldId])).releasedIds, [])
      await withoutFinished([missed.jobId], async () => {
        assert.deepEqual((await release([oldId])).failedIds, [oldId])
        assert.deepEqual(await claimFor(entry.containerId), [])
      })
      const extra = await reprint(entry.containerId)
      assert.notEqual(extra.id, missed.jobId)
      const [additional] = await claimFor(entry.containerId)
      assert.equal(additional.id, extra.id)
      await complete(additional)
    })
    await checkSurplus('原盘盈和最新缺机补打混入同批、并发补打或重复点击都只能领取一次', async ({ missedTwice }) => {
      const a = await missedTwice(), b = await missedTwice()
      const batchIds = [a.missed.jobId, b.missed.jobId]
      const result = await release([a.entry.printJobId, b.entry.printJobId, b.missed.jobId])
      const claimed = await claim()
      for (const job of claimed) await complete(job)
      assert.deepEqual(result.releasedIds, batchIds)
      assert.deepEqual(result.failedIds, [])
      assert.deepEqual(claimed.map(job => job.id).sort((x, y) => x - y), batchIds)
      const [batch] = await pool.query('SELECT DISTINCT dispatch_batch FROM print_jobs WHERE id IN (?)', [batchIds])
      assert.equal(batch.length, 1)
      assert.ok(batch[0].dispatch_batch)
      const { entry } = await missedTwice()
      const [first, second, center] = await Promise.all([release([entry.printJobId]), release([entry.printJobId]), reprint(entry.containerId)])
      assert.deepEqual([...first.failedIds, ...second.failedIds], [])
      const jobs = await claimFor(entry.containerId)
      assert.deepEqual(jobs.map(job => job.id), [center.id])
      await complete(jobs[0])
    })
    await checkSurplus('盘盈旧号遇到中间领取证据、渲染失败或已贴标不能跟随缺机任务，普通容器也不能套用', async ({ missedTwice }) => {
      const { entry, missed } = await missedTwice()
      const latest = await withoutPrinter(() => reprint(entry.containerId))
      await pool.query('UPDATE print_jobs SET claimed_client_id=? WHERE id=?', [printClient.clientId, missed.jobId])
      assert.deepEqual((await release([entry.printJobId])).failedIds, [entry.printJobId])
      assert.deepEqual((await release([missed.jobId])).failedIds, [missed.jobId])
      const render = await missedTwice()
      await pool.query("UPDATE print_jobs SET error_message='label render failed: TEST' WHERE id=?", [render.missed.jobId])
      const confirmed = await missedTwice()
      await pool.query('UPDATE inventory_check_surplus_entries SET label_confirmed_at=NOW() WHERE id=?', [confirmed.entry.surplusId])
      const other = await failedRelease()
      await withoutPrinter(() => reprint(other.cid))
      const ids = [render.entry.printJobId, confirmed.entry.printJobId, other.id]
      assert.deepEqual((await release(ids)).failedIds, ids)
      assert.equal((await jobsFor(entry.containerId)).find(row => row.id === latest.jobId).status, 3)
      assert.deepEqual(await claim(), [])
    })
    await check('整单补打为当次释放的旧单分批，保留已排队单，领取一张后余张不改派', async () => {
      const inbound = require('../backend/src/modules/inbound-tasks/inbound-tasks.command')
      const [head] = await pool.query('INSERT INTO inbound_tasks (task_no,warehouse_id,status,submitted_at) VALUES (?,?,2,NOW())', [code, warehouseId])
      const other = await require('./helpers/printClientIdentity').provisionTestPrintClient(pool, { warehouseId, clientId: code + '-2' })
      const [second] = await pool.query("INSERT INTO printers (name,code,type,warehouse_id,client_id,status) VALUES ('第二台',?,1,?,?,1)", [code + '-2', warehouseId, other.clientId])
      const rows = async ids => (await pool.query('SELECT id,printer_id,dispatch_batch FROM print_jobs WHERE id IN (?) ORDER BY id', [ids]))[0]
      const online = client => pool.query('UPDATE print_clients SET last_seen=IF(client_id=?,NOW(),DATE_SUB(NOW(),INTERVAL 2 MINUTE)) WHERE client_id IN (?)', [client.clientId, [printClient.clientId, other.clientId]])
      const whole = requestKey => inbound.reprint(head.insertId, { mode: 'task' }, operator, scope, { requestKey })
      try {
        await pool.query("INSERT INTO inbound_task_items(task_id,product_id,product_name,ordered_qty,received_qty) VALUES (?,?,'合成商品',3,3)", [head.insertId, product.id])
        const items = [await original(), await original(), await original()]
        const ids = items.map(i => i.id)
        await pool.query("INSERT INTO warehouse_areas (warehouse_id,name) VALUES (?, '甲'), (?, '乙')", [warehouseId, warehouseId])
        const [[east, west]] = await pool.query('SELECT id FROM warehouse_areas WHERE warehouse_id=? ORDER BY id', [warehouseId])
        await pool.query("INSERT INTO warehouse_racks (warehouse_id,code,area_id) VALUES (?,'E',?), (?,'W',?)", [warehouseId, east.id, warehouseId, west.id])
        await pool.query("INSERT INTO warehouse_locations (warehouse_id,code,rack) VALUES (?,'E1','E'), (?,'W1','W')", [warehouseId, warehouseId])
        const [[left, right]] = await pool.query('SELECT id FROM warehouse_locations WHERE warehouse_id=? ORDER BY id', [warehouseId])
        await pool.query('UPDATE inventory_containers SET inbound_task_id=?,location_id=IF(id=?, ?, ?) WHERE id IN (?)',
          [head.insertId, items[0].cid, left.id, right.id, items.map(i => i.cid)])
        await pool.query('UPDATE printer_bindings SET area_ids=JSON_ARRAY(?) WHERE printer_id=?', [east.id, printerId])
        await pool.query("INSERT INTO printer_bindings (warehouse_id,print_type,printer_id,printer_code,area_ids) VALUES (?,'container_label',?,?,JSON_ARRAY(?))",
          [warehouseId, second.insertId, code + '-2', west.id])
        await release([ids[0]])
        const [first] = await rows(ids)
        assert.ok(first.dispatch_batch)
        assert.equal(first.printer_id, printerId)
        await online(other)
        const requestKey = key(), batch = await whole(requestKey)
        assert.deepEqual(batch.jobIds, ids)
        assert.deepEqual(batch.failedJobIds, [])
        const assigned = await rows(ids)
        assert.deepEqual(assigned[0], first)
        assert.equal(assigned[1].printer_id, second.insertId)
        assert.equal(assigned[2].printer_id, second.insertId)
        assert.ok(assigned[1].dispatch_batch)
        assert.notEqual(assigned[1].dispatch_batch, first.dispatch_batch)
        assert.equal(assigned[2].dispatch_batch, assigned[1].dispatch_batch)
        const [claimed] = await claim(other, 1)
        assert.equal(claimed.id, ids[1])
        await online(printClient)
        await dispatch.rerouteWaitingJobs()
        assert.deepEqual(await rows(ids), assigned)
        assert.deepEqual((await whole(key())).jobIds, ids)
        assert.deepEqual(await rows(ids), assigned)
        await complete(claimed, other)
        await complete((await claim(other, 1))[0], other)
        await fail((await claimFor(items[0].cid))[0])
        const { getRefreshStats } = require('../backend/src/modules/fulfillment/fulfillment.refresh')
        const beforeRetry = getRefreshStats().merged
        await command.retry(ids[0], scope)
        assert.equal(getRefreshStats().merged, beforeRetry + 1, '补打重试提交后应通知收货履约刷新')
        await complete((await claimFor(items[0].cid))[0])
        // 甲乙均需再次补打，当前不存在同时覆盖两区的机器，不允许拆批。
        const mixed = await whole(key())
        assert.equal(mixed.count, 0)
        assert.equal(mixed.failedJobIds.length, 3)
        const [a, b, c] = mixed.failedJobIds
        assert.deepEqual((await release([a])).releasedIds, [a])
        const [prior] = await rows([a])
        const pinned = await labels.releaseManualPrintJobs([b], { scopeWarehouseIds: scope, batchAnchorId: a })
        assert.deepEqual(pinned.failedIds, [b], '显式续片不得跨区域改投别的机器')
        const remainder = await release([a, b, c])
        assert.deepEqual(remainder.releasedIds, [b, c])
        assert.deepEqual(remainder.alreadyQueuedIds, [a])
        const [kept, x, y] = await rows([a, b, c])
        assert.deepEqual(kept, prior)
        assert.notEqual(x.dispatch_batch, kept.dispatch_batch)
        assert.equal(x.dispatch_batch, y.dispatch_batch)
        assert.deepEqual([x.printer_id, y.printer_id], [second.insertId, second.insertId])
        await complete((await claimFor(items[0].cid))[0])
        const last = await claim(other)
        assert.deepEqual(last.map(j => j.id), [b, c])
        await complete(last[0], other)
        await complete(last[1], other)
        await pool.query('UPDATE printer_bindings SET area_ids=NULL WHERE printer_id=?', [printerId])
        const fresh = await whole(key())
        assert.equal(fresh.jobIds.length, 3)
        assert.ok(fresh.jobIds.every(id => !ids.includes(id)))
        const newRows = await rows(fresh.jobIds)
        assert.ok(newRows[0].dispatch_batch)
        assert.ok(newRows.every(r => r.dispatch_batch === newRows[0].dispatch_batch && r.printer_id === newRows[0].printer_id))
        assert.deepEqual(await whole(requestKey), batch)
        assert.deepEqual(await rows(ids), assigned)
        assert.deepEqual(await rows(fresh.jobIds), newRows)
      } finally {
        await online(printClient)
        await pool.query('DELETE FROM print_jobs WHERE printer_id=?', [second.insertId])
        await pool.query('DELETE FROM printer_health_stats WHERE printer_id=?', [second.insertId])
        await pool.query('DELETE FROM printer_bindings WHERE printer_id=?', [second.insertId])
        await pool.query('DELETE FROM printers WHERE id=?', [second.insertId])
        await pool.query('DELETE FROM print_clients WHERE client_id=?', [other.clientId])
        await pool.query('DELETE FROM inbound_task_events WHERE task_id=?', [head.insertId])
        await pool.query('UPDATE inventory_containers SET inbound_task_id=NULL,location_id=NULL WHERE inbound_task_id=?', [head.insertId])
        await pool.query('UPDATE printer_bindings SET area_ids=NULL WHERE printer_id=?', [printerId])
        await pool.query('DELETE FROM warehouse_locations WHERE warehouse_id=?', [warehouseId])
        await pool.query('DELETE FROM warehouse_racks WHERE warehouse_id=?', [warehouseId])
        await pool.query('DELETE FROM warehouse_areas WHERE warehouse_id=?', [warehouseId])
        await pool.query('DELETE FROM inbound_task_items WHERE task_id=?', [head.insertId])
        await pool.query('DELETE FROM inbound_tasks WHERE id=?', [head.insertId])
      }
    })
  } finally {
    if (keys.length) await pool.query('DELETE FROM operation_requests WHERE request_key IN (?)', [keys])
  }
}

main().catch(e => { console.error(e); process.exit(1) })
