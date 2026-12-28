const AppError = require('../../utils/AppError')
const { assertBoundWarehouseInScope } = require('../../utils/warehouseScope')
const { CONTAINER_STATUS } = require('../../engine/containerEngine')
const { printJobType } = require('../packages/package-label')
const { STATUS, EXPIRE_MESSAGE } = require('./print-jobs.status')

const isLive = row => row?.status === STATUS.PENDING || row?.status === STATUS.PRINTING
const SUPERSEDED = 'superseded'
const keyOf = row => JSON.stringify([row.ref_type, row.ref_id, printJobType(row), row.warehouse_id])

// 业务对象已经加锁。按同一顺序锁定各来源的打印历史，面单直接以其打印记录串行。
// 仍在排队或已领取的任务优先，其余只认最新记录。无来源任务始终独立处理。
async function lockCurrentJobs(conn, refs) {
  const pairs = refs.filter(r => r.ref_type && r.ref_id && printJobType(r)).map(r => [r.ref_type, r.ref_id])
  const groups = new Map()
  if (pairs.length) {
    const [rows] = await conn.query(
      `SELECT id,status,ref_type,ref_id,job_type,warehouse_id,dispatch_reason FROM print_jobs
       WHERE (ref_type,ref_id) IN (?) AND package_label_invalidated_at IS NULL ORDER BY ref_type,ref_id,id FOR UPDATE`, [pairs])
    for (const row of rows) {
      const key = keyOf(row)
      const group = groups.get(key) || { recoverableIds: [] }
      if (isLive(row) || !isLive(group)) Object.assign(group, row)
      if (row.dispatch_reason !== SUPERSEDED && [STATUS.AWAITING_PRINT, STATUS.FAILED].includes(row.status)) {
        group.recoverableIds.push(row.id)
      }
      groups.set(key, group)
    }
  }
  return row => groups.get(keyOf(row))
}

// 只终止已被实际入队任务覆盖的旧记录。保留原失败原因及领取证据，后继清理后也不能再次放行。
async function retireReplacedJobs(conn, queued) {
  const ids = new Set()
  for (const job of queued) {
    for (const id of job?.recoverableIds || []) if (id < job.id) ids.add(id)
  }
  if (!ids.size) return
  await conn.query(
    `UPDATE print_jobs SET status=?,dispatch_reason=?,error_message=COALESCE(error_message,'已由后续打印任务替代')
     WHERE id IN (?) AND status IN (?,?)`,
    [STATUS.FAILED, SUPERSEDED, [...ids], STATUS.AWAITING_PRINT, STATUS.FAILED])
}

// 普通释放、明确重试与面单补打先定位来源，再锁业务对象，最后锁打印任务并复核身份。
// 不可先锁旧打印记录再等容器，否则会和补打、撤收反向等待。
async function lockPrintJobs(conn, ids, scopeWarehouseIds, pdaWarehouseId = null, { readSortingBin = false } = {}) {
  const [peek] = await conn.query(
    'SELECT id,ref_type,ref_id,job_type,warehouse_id FROM print_jobs WHERE id IN (?)', [ids])
  if (!peek.length) return []
  const expected = new Map()
  for (const row of peek) {
    assertBoundWarehouseInScope(scopeWarehouseIds, row.warehouse_id, '打印任务')
    if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(row.warehouse_id)) {
      throw new AppError('设备绑定仓库与打印任务仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    expected.set(row.id, keyOf(row))
  }
  const sourceIds = type => peek.filter(r => r.ref_type === type && r.ref_id).map(r => r.ref_id)
  const containers = sourceIds('inventory_container')
  const packages = sourceIds('package')
  // 混合批次也按任务 → 来源 → 打印历史取锁。先定位，拿到箱锁后复查所属任务。
  const [packageRefs] = packages.length ? await conn.query(
    'SELECT id,warehouse_task_id FROM packages WHERE id IN (?)', [packages]) : [[]]
  const [tasks] = packageRefs.length ? await conn.query(
    'SELECT id,warehouse_id FROM warehouse_tasks WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR UPDATE',
    [packageRefs.map(row => row.warehouse_task_id)]) : [[]]
  const [containerRows] = containers.length ? await conn.query(
    'SELECT id,status,warehouse_id,inbound_task_id,source_ref_type FROM inventory_containers WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR UPDATE',
    [containers]) : [[]]
  const [packageRows] = packages.length ? await conn.query(
    'SELECT id,status,warehouse_task_id FROM packages WHERE id IN (?) ORDER BY id FOR UPDATE', [packages]) : [[]]
  const taskById = new Map(tasks.map(task => [task.id, task]))
  const taskBeforeLock = new Map(packageRefs.map(ref => [ref.id, ref.warehouse_task_id]))
  const packageById = new Map(packageRows.map(pkg => [pkg.id, pkg]))
  for (const pkg of packageRows) {
    const task = taskById.get(pkg.warehouse_task_id)
    if (!task || taskBeforeLock.get(pkg.id) !== pkg.warehouse_task_id) {
      throw new AppError('箱子所属任务已变化，请刷新后重试', 409, 'PRINT_JOB_STATE_CONFLICT')
    }
    assertBoundWarehouseInScope(scopeWarehouseIds, task.warehouse_id, '箱贴来源')
  }
  // 仅明确新重试时读取原格号。先锁来源，再锁打印历史，已有排队任务与原回执不受影响。
  const bins = readSortingBin ? sourceIds('sorting_bin') : []
  const [binRows] = bins.length ? await conn.query(
    'SELECT id,code,warehouse_id FROM sorting_bins WHERE id IN (?) ORDER BY id FOR SHARE', [bins]) : [[]]
  const current = await lockCurrentJobs(conn, peek)
  const [rows] = await conn.query(
    `SELECT id,printer_id,job_type,warehouse_id,status,content_type,content,error_message,
            ref_type,ref_id,ref_code,dispatch_reason,dispatch_batch,claimed_client_id,dispatched_at,package_label_invalidated_at
     FROM print_jobs WHERE id IN (?) ORDER BY id FOR UPDATE`, [[...expected.keys()]])
  for (const row of rows) {
    if (expected.get(row.id) !== keyOf(row)) {
      throw new AppError('打印任务来源已变化，请刷新后重试', 409, 'PRINT_JOB_STATE_CONFLICT')
    }
    // 仅在确认来源之后归一早期箱贴的用途，避免按通用商品标签放行。
    row.job_type = printJobType(row)
    row.current = current(row)
    if (readSortingBin && row.ref_type === 'sorting_bin') {
      const bin = binRows.find(b => Number(b.id) === Number(row.ref_id))
      if (bin) {
        assertBoundWarehouseInScope(scopeWarehouseIds, bin.warehouse_id, '分拣格')
        if (Number(bin.warehouse_id) !== Number(row.warehouse_id)) {
          throw new AppError('分拣格所在仓库与打印任务不一致', 403, 'PRINT_WAREHOUSE_MISMATCH')
        }
        row.sortingBinCode = bin.code
      }
    }
    if (row.ref_type === 'inventory_container') {
      row.source = containerRows.find(c => c.id === row.ref_id)
      if (row.source) {
        const currentWarehouse = row.source.warehouse_id
        assertBoundWarehouseInScope(scopeWarehouseIds, currentWarehouse, '库存条码')
        if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(currentWarehouse)) {
          throw new AppError('设备绑定仓库与库存条码所在仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
        }
        if (Number(currentWarehouse) !== Number(row.warehouse_id)) {
          throw new AppError('库存条码已换仓，请按当前仓库重新补打', 403, 'PRINT_WAREHOUSE_MISMATCH')
        }
      }
    }
    if (row.ref_type === 'package') {
      row.source = packageById.get(row.ref_id)
      if (row.source && Number(taskById.get(row.source.warehouse_task_id).warehouse_id) !== Number(row.warehouse_id)) {
        throw new AppError('箱子所属仓库与打印任务不一致', 403, 'PRINT_WAREHOUSE_MISMATCH')
      }
    }
  }
  return rows
}

// 盘盈明细只保存初次登记的任务号。补打也缺机时，只允许这个原号指向同一容器最新的未派发补打。
// 调用方已锁定容器和打印历史。盘点取消、贴标先锁单头，反向核实时不能等它们释放锁。
async function resolveSurplusReleaseTargets(conn, rows) {
  const requested = new Set(rows.map(row => row.id))
  const unassigned = row => row?.status === STATUS.FAILED && row.dispatch_reason === 'no_printer'
  const candidates = rows.filter(row => row.job_type === 'container_label' && row.source?.source_ref_type === 'stockcheck_surplus'
    && unassigned(row) && unassigned(row.current) && row.current.id > row.id && !requested.has(row.current.id))
  if (!candidates.length) return rows
  const [history] = await conn.query(
    `SELECT e.print_job_id, e.check_id, j.id, j.ref_id, j.job_unique_key, j.request_purpose,
            (j.warehouse_id=c.warehouse_id AND j.ref_code=c.barcode AND j.status=? AND j.dispatch_reason='no_printer'
             AND j.error_message=? AND j.printer_id IS NULL AND j.dispatch_batch IS NULL AND j.retry_count=0
             AND j.claimed_client_id IS NULL AND j.claimed_credential_hash IS NULL AND j.ack_token IS NULL
             AND j.dispatched_at IS NULL AND j.acknowledged_at IS NULL
             AND j.copies=1 AND j.content_type='zpl' AND OCTET_LENGTH(j.content)=0) AS never_sent
     FROM inventory_check_surplus_entries e
     JOIN inventory_containers c ON c.id=e.container_id AND c.source_ref_type='stockcheck_surplus'
       AND c.source_ref_id=e.check_id AND c.status=? AND c.deleted_at IS NULL AND c.barcode=e.barcode
       AND c.product_id=e.product_id AND c.location_id=e.location_id AND c.remaining_qty=e.qty
     JOIN inventory_checks h ON h.id=e.check_id AND h.warehouse_id=c.warehouse_id AND h.status=1 AND h.deleted_at IS NULL
     JOIN print_jobs j ON j.ref_type='inventory_container' AND j.ref_id=c.id AND j.job_type='container_label'
     WHERE e.container_id IN (?) AND e.label_confirmed_at IS NULL ORDER BY j.id FOR SHARE OF e,h SKIP LOCKED`,
    [STATUS.FAILED, EXPIRE_MESSAGE, CONTAINER_STATUS.PENDING_PUTAWAY, candidates.map(row => row.ref_id)])
  const byContainer = new Map()
  for (const job of history) {
    if (!byContainer.has(job.ref_id)) byContainer.set(job.ref_id, [])
    byContainer.get(job.ref_id).push(job)
  }
  return rows.map(row => {
    const jobs = byContainer.get(row.ref_id)
    if (!jobs || jobs[0].print_job_id !== row.id || jobs[0].id !== row.id || jobs.at(-1).id !== row.current.id) return row
    if (!jobs.every(job => job.never_sent && (job.id === row.id
      ? job.request_purpose === 'initial' && job.job_unique_key === `stockcheck_surplus_new_${job.check_id}_${job.ref_id}`
      : job.request_purpose === 'reprint' && /^manual_reprint:[1-9]\d*:[1-9]\d*$/.test(job.job_unique_key)
        && job.job_unique_key.endsWith(`:${job.ref_id}`)))) return row
    // 以上字段已逐条证实一致，保留同一个 current，入队时一并终止旧任务。
    return { ...row, id: row.current.id }
  })
}

module.exports = { SUPERSEDED, isLive, lockCurrentJobs, lockPrintJobs, retireReplacedJobs, resolveSurplusReleaseTargets }
