'use strict'
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { STATUS } = require('../../backend/src/utils/operationRequest')
const { lockStockDimension, syncStockFromContainers } = require('../../backend/src/engine/containerEngine')
const { PERMISSIONS } = require('../../backend/src/constants/permissions')

module.exports = async function checkCaseReceipts({ pool, req, insert, scoped, scopedA, scopedB, multi, ref, a, b, product }) {
  await pool.query('INSERT INTO sys_role_permissions (role_id,permission) SELECT role_id,? FROM sys_users WHERE id=?', [PERMISSIONS.INVENTORY_CONTAINER_MOVE, scoped.id])
  const locationId = await insert('INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES(?,?,?)', [a, ref+'L', ref])
  const conn = await pool.getConnection()
  let sourceId
  try {
    await conn.beginTransaction()
    await lockStockDimension(conn, product, a)
    const [row] = await conn.query(
      'INSERT INTO inventory_containers(barcode,container_type,product_id,warehouse_id,initial_qty,remaining_qty,status,unit) VALUES (?,1,?,?,8,8,1,?)',
      ['I'+ref+'CASE', product, a, '个'],
    )
    sourceId = row.insertId
    await syncStockFromContainers(conn, product, a)
    await conn.commit()
  } catch (error) { await conn.rollback(); throw error } finally { conn.release() }

  const rows = []
  const write = async (suffix, action, path, body) => {
    const key = ref + suffix
    const send = () => req('POST', '/api/inventory/containers/' + path, scoped, body, scopedA, { 'X-Request-Key': key })
    const first = await send()
    assert.equal(first.status, 200, action + ' ' + first.body.message)
    const retry = await send()
    assert.equal(retry.status, 200, action + ' ' + retry.body.message)
    assert.deepEqual(retry.body.data, first.body.data)
    rows.push({ key, action, data: first.body.data })
    return first.body.data
  }
  await write('MOVE', 'inventory.batch-move.' + locationId, 'batch-move', { locationId, containerIds: [sourceId] })
  const split = await write('CUT', 'inventory.container.split-cases.' + sourceId, sourceId + '/split-cases', { items: [3, 5], printLabel: false })
  const ids = split.created.map(c => c.containerId).sort((x,y) => y-x)
  assert.equal(ids.length, 2)
  const firstBox = split.created[0]
  const expectedContainer = { containerId: firstBox.containerId, productId: product, qty: firstBox.qty }
  const expectedLocation = { code: ref + 'L', scan: ref + 'L' }
  const activate = delta => req('POST', '/api/inventory/containers/confirm-barcode', scoped, {
    barcode: firstBox.barcode, locationId, expectedLocation, expectedContainer, ...delta,
  }, scopedA)
  for (const delta of [
    { expectedContainer: { containerId: '1' } }, { expectedContainer: { ...expectedContainer, qty: 0.001 } },
    { expectedContainer: { ...expectedContainer, productId: 0 } }, { expectedLocation: { code: ref, scan: '' } },
    { expectedLocation: { scan: ref } }, { locationId: null },
  ]) {
    assert.equal((await activate(delta)).status, 400)
  }
  const wrongBox = await activate({ expectedContainer: { ...expectedContainer, containerId: split.created[1].containerId } })
  assert.deepEqual([wrongBox.status, wrongBox.body.code], [409, 'SPLIT_CONTAINER_CHANGED'])
  const wrongPlace = await activate({ expectedLocation: { code: ref + 'L', scan: 'other' } })
  assert.deepEqual([wrongPlace.status, wrongPlace.body.code], [409, 'SPLIT_TARGET_CHANGED'])
  const accepted = await activate({})
  assert.deepEqual([accepted.status, accepted.body.data?.alreadyConfirmed], [200, false])
  assert.equal((await activate({})).body.data.alreadyConfirmed, true)
  const confirm = async barcode => {
    const result = await req('POST', '/api/inventory/containers/confirm-barcode', scoped, { barcode, locationId }, scopedA)
    assert.equal(result.status, 200, result.body.message)
  }
  for (const part of split.created) await confirm(part.barcode)
  const merged = await write('JOIN', 'inventory.container.merge-cases.' + Math.min(...ids), 'merge-cases', { sourceContainerIds: ids, printLabel: false })
  assert.equal(merged.totalQty, 8)
  await confirm(merged.newBarcode)

  // 50 个 64 字条码加分隔符应同时保留在容器和流水，不能在原箱已扣清后因备注截断而失败。
  const longProduct = await insert("INSERT INTO product_items (code,name,unit) VALUES (?,?,'个')", [ref+'CAP', ref+'合箱'])
  const codes = Array.from({ length: 50 }, (_, i) => ('I' + ref + 'CAP' + String(i).padStart(2, '0')).padEnd(64, '0'))
  assert.ok(codes.every(code => code.length === 64))
  const seed = await pool.getConnection()
  try {
    await seed.beginTransaction()
    await lockStockDimension(seed, longProduct, a)
    await seed.query(
      'INSERT INTO inventory_containers(barcode,container_type,product_id,warehouse_id,location_id,initial_qty,remaining_qty,status,unit) VALUES ?',
      [codes.map(code => [code, 1, longProduct, a, locationId, 2, 2, 1, '个'])],
    )
    await syncStockFromContainers(seed, longProduct, a)
    await seed.commit()
  } catch (error) { await seed.rollback(); throw error } finally { seed.release() }
  const [sources] = await pool.query('SELECT id,barcode FROM inventory_containers WHERE product_id=? ORDER BY id DESC', [longProduct])
  const longIds = sources.map(s => Number(s.id))
  assert.equal(longIds.length, 50)
  const combined = await write('LONG', 'inventory.container.merge-cases.' + Math.min(...longIds), 'merge-cases', {
    sourceContainerIds: longIds, printLabel: false,
  })
  assert.equal(combined.totalQty, 100)
  const combinedText = '由 ' + sources.map(s => s.barcode).join('、') + ' 合并'
  const [[longBox]] = await pool.query('SELECT remark FROM inventory_containers WHERE id=?', [combined.newContainerId])
  const [log] = await pool.query('SELECT remark FROM inventory_logs WHERE container_id=? AND ref_type=?', [combined.newContainerId, 'container_merge'])
  assert.equal(longBox.remark, combinedText)
  assert.deepEqual(log.map(r => r.remark), [combinedText + '为 100'])
  await confirm(combined.newBarcode)
  const note = '现场复核'.repeat(125)
  const cut = await write('NOTES', 'inventory.container.split-cases.' + combined.newContainerId, combined.newContainerId + '/split-cases',
    { items: [40, 60], remark: note, printLabel: false })
  const [parts] = await pool.query('SELECT remark FROM inventory_containers WHERE id IN (?)', [cut.created.map(part => part.containerId)])
  assert.deepEqual(parts.map(part => part.remark), [note, note])
  for (const part of cut.created) await confirm(part.barcode)
  const [[balance]] = await pool.query(
    'SELECT quantity, (SELECT SUM(remaining_qty) FROM inventory_containers WHERE product_id=? AND warehouse_id=? AND status=1 AND deleted_at IS NULL) AS active FROM inventory_stock WHERE product_id=? AND warehouse_id=?',
    [longProduct, a, longProduct, a],
  )
  assert.equal(Number(balance.quantity), 100)
  assert.equal(Number(balance.active), 100)

  // 合成历史配置和原始打印回执。没有发送打印指令，打印任务直接创建为终态。
  const snapshot = async (key, action, type, id, data) => {
    await insert('INSERT INTO operation_requests(request_key,action,user_id,status,response_json,resource_type,resource_id) VALUES(?,?,?,?,?,?,?)',
      [key, action, scoped.id, STATUS.SUCCESS, JSON.stringify(data), type, id])
    rows.push({ key, action, data })
  }
  const hash = () => crypto.randomBytes(32).toString('hex')
  const area = await insert('INSERT INTO warehouse_areas(warehouse_id,name) VALUES(?,?)', [a, ref])
  await snapshot(ref+'AREA', 'area.create.'+a, null, area, { fingerprint: hash(), result: { id: area, warehouseId: a } })
  const printer = await insert('INSERT INTO printers(name,code,type,warehouse_id,status) VALUES(?,?,1,?,1)', [ref, ref, a])
  await snapshot(ref+'BIND', 'printer.uses.'+printer, null, printer, { fingerprint: hash(), warehouseId: a, result: { id: printer } })
  const key = 'raw:' + hash(), payloadHash = hash(), jobUniqueKey = 'raw:' + scoped.id + ':' + key.slice(4) + ':' + payloadHash
  const jobId = await insert("INSERT INTO print_jobs(printer_id,warehouse_id,created_by,job_unique_key,title,content,job_type,status) VALUES(?,?,?,?,?,'',1,2)", [printer, a, scoped.id, jobUniqueKey, ref])
  await snapshot(key, 'print.raw.create', 'print_job', jobId, { jobId, payloadHash, jobUniqueKey })

  const facts = async () => {
    const [[state]] = await pool.query(
      `SELECT s.quantity,
       (SELECT SUM(remaining_qty) FROM inventory_containers WHERE product_id=? AND warehouse_id=? AND status=1 AND deleted_at IS NULL) AS active,
       (SELECT COUNT(*) FROM inventory_logs WHERE product_id=?) AS logs,
       (SELECT COUNT(*) FROM print_jobs WHERE created_by=?) AS jobs,
       (SELECT COUNT(*) FROM operation_requests WHERE user_id=?) AS receipts
       FROM inventory_stock s WHERE s.product_id=? AND s.warehouse_id=?`,
      [product, a, product, scoped.id, scoped.id, product, a],
    )
    assert.equal(Number(state.quantity), Number(state.active))
    return state
  }
  for (const suffix of ['CUT', 'JOIN']) {
    const row = rows.find(x => x.key === ref + suffix)
    const id = Number(row.action.split('.').pop())
    await snapshot(row.key + 'fixed', row.action.slice(0, row.action.lastIndexOf('.')), 'inventory_container', id, row.data)
    await snapshot(row.key + 'old', row.action, 'inventory_container', id, row.data)
  }
  const changedLocation = await insert('INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES(?,?,?)', [a, ref+'M', ref+'M'])
  const before = await facts()
  for (const [suffix, path, original, same, changes] of [
    ['CUT', sourceId + '/split-cases', split, { items: [3, 5], remark: '自 ' + split.sourceBarcode + ' 拆箱' },
      [{ remark: '  ' }, { items: [5, 3] }]],
    ['JOIN', 'merge-cases', merged, { sourceContainerIds: ids, printLabel: true },
      [{ locationId: changedLocation }, { remark: '改后' }, { sourceContainerIds: ids.slice().reverse() }]],
  ]) {
    const row = rows.find(x => x.key === ref + suffix)
    for (const style of ['new', 'fixed', 'old']) {
      const key = style === 'new' ? row.key : row.key + style
      const send = body => req('POST', '/api/inventory/containers/' + path, scoped, body, scopedA, { 'X-Request-Key': key })
      const retry = await send(same)
      assert.equal(retry.status, 200, suffix + style + ' ' + retry.body.message)
      assert.deepEqual(retry.body.data, original)
      for (const delta of changes) {
        const denied = await send({ ...same, ...delta })
        assert.equal(denied.status, 409, suffix + style + ' ' + Object.keys(delta))
        assert.ok(!denied.body.data)
        assert.equal(denied.body.code, style !== 'new' && delta.items ? 'WAREHOUSE_WORK_RECEIPT_INVALID' : 'REQUEST_BODY_CONFLICT')
      }
    }
  }
  const changed = await req('POST', '/api/inventory/containers/batch-move', scoped,
    { locationId, containerIds: [merged.newContainerId] }, scopedA, { 'X-Request-Key': rows[0].key })
  assert.equal(changed.status, 409)
  assert.equal(changed.body.code, 'WAREHOUSE_WORK_RECEIPT_INVALID')
  const read = (row, user, device, action = row.action) => req('GET',
    '/api/system/request-status/' + encodeURIComponent(row.key) + '?action=' + encodeURIComponent(action), user, undefined, device)
  const errors = []
  for (const row of rows) {
    const own = await read(row, scoped, scopedA)
    assert.equal(own.status, 200, row.action + ' ' + own.body.message)
    assert.deepEqual(own.body.data.data, row.data, row.action)
    assert.equal((await read(row, multi)).body.data.status, 'not_found')
    const wrong = await read(row, scoped, scopedB, row.action.split('.')[0])
    if (wrong.status !== 403 || wrong.body.data?.data) errors.push(row.action + ' 设备错仓')
  }
  await pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=? AND warehouse_id=?', [b, scoped.id, a])
  try {
    for (const row of rows) {
      const revoked = await read(row, scoped)
      if (revoked.status !== 403 || revoked.body.data?.data) errors.push(row.action + ' 账号撤仓')
    }
  } finally {
    await pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=? AND warehouse_id=?', [a, scoped.id, b])
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(await facts(), before, '换箱重试、查回与拒绝不可更改库存、流水和任务')
}
