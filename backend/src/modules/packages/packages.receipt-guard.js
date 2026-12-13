const AppError = require('../../utils/AppError')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { assertTaskScope } = require('../warehouse-tasks/warehouse-tasks.helpers')

const PRINT_LABEL_BASE_ACTION = 'package.print-label'
const CREATE_PACKAGE_ACTION = 'package.create'
const WORK_RECEIPT_ACTION = /^(package\.(?:add|remove-item|void|finish|print-label))(?:[.:]([1-9]\d*))?$/
const requireDevice = pdaSessionRequired()
const optionalDevice = pdaSessionOptional()

/** 从 base / scoped action 取回 base（`package.print-label.12` → `package.print-label`） */
function baseActionOf(action) {
  const m = /^(.*)\.([1-9]\d*)$/.exec(String(action ?? ''))
  return m ? m[1] : String(action ?? '')
}

/**
 * 箱贴（`package.print-label`）**已确认成功**回执的自洽校验 —— 纯函数，不改任何状态。
 *
 * 背景：修复「同一个 `X-Request-Key` 被用到另一只箱上」之前落库的成功回执，可能是
 * 「**B 箱的资源 id + A 箱的 job**」（`jobUniqueKey` 当时只带 requestKey，createRecord
 * 命中前一箱的活跃 job 就原样返回）。这类历史行**既不能原键重放、也不能当查询结果交给前端**：
 * 前端一看到 `status === 'success'` 就会清掉待确认记录并当作本次成功，之后再没有任何地方校验。
 *
 * 只对箱贴动作、且 `status === 'success'` 时生效；`noPrinter`（`queued=false`、无 job）放行。
 * 不一致时抛 409 要求**人工核对原打印** —— 既不改写历史行，也不自动补打一张（重复出纸同样是事故）。
 */
function assertPrintLabelReceiptConsistent(action, receipt, warehouseId) {
  if (baseActionOf(action) !== PRINT_LABEL_BASE_ACTION) return
  if (!receipt || receipt.status !== 'success') return

  const job = receipt.data?.job
  if (!job) {
    // `queued=true` 却没有 job 信息 ⇒ 无法判定这批箱贴是不是本箱的，只提示人工核对，不猜成新打印
    if (receipt.data?.queued !== false) {
      throw new AppError(
        '箱贴打印结果缺少可核对的打印任务信息，请人工核对打印记录后再操作',
        409,
        'PACKAGE_LABEL_RECEIPT_UNVERIFIED',
      )
    }
    return
  }

  const resourceId = receipt.resourceId
  if (receipt.data?.queued !== true || !Number.isSafeInteger(Number(job.id)) || Number(job.id) <= 0
      || !Number.isSafeInteger(Number(resourceId)) || Number(resourceId) <= 0 || job.refType !== 'package'
      || Number(job.refId) !== Number(resourceId) || (job.jobType != null && job.jobType !== 'package_label')
      || (warehouseId != null && job.warehouseId != null && Number(job.warehouseId) !== Number(warehouseId))) {
    throw new AppError(
      `上次箱贴打印的结果指向的是其它箱子（打印任务 #${job.id ?? '未知'} → 箱 ${job.refId ?? '未知'}），`
      + '请先在打印记录页核对原打印，再决定是否重打',
      409,
      'PACKAGE_LABEL_RECEIPT_MISMATCH',
    )
  }
}

function assertFinishReceiptConsistent(data, packageId, taskId) {
  if (Number(data?.id) !== Number(packageId) || Number(data?.warehouseTaskId) !== Number(taskId)
      || (data.printJob?.jobType != null && data.printJob.jobType !== 'package_label')
      || (data.printJob?.id != null && Number(data.printJob.id) !== Number(data.printJobId))) {
    throw new AppError('封箱结果与箱子或原任务不一致，请保留记录并核对', 409, 'PACKAGE_FINISH_RECEIPT_INVALID')
  }
}

// 按实际命中的动作检查，兼容仅传基础动作的旧终端。回执只证明当时的结果，不要求箱子现在仍封好。
async function assertPackageWorkReceipt(conn, receipt, context, req, res) {
  const matched = WORK_RECEIPT_ACTION.exec(context.matchedAction)
  if (!matched || receipt.status !== 'success') return
  const { requirePermission, requirePdaExecution } = require('../../middleware/auth')
  const { PERMISSIONS } = require('../../constants/permissions')
  const run = middleware => new Promise((resolve, reject) => middleware(req, res, error => error ? reject(error) : resolve()))
  const isPrint = matched[1] === PRINT_LABEL_BASE_ACTION
  const isFinish = matched[1] === 'package.finish'
  if (isFinish) {
    await run(require('../../middleware/pdaOnly').pdaOnly)
    await run(requireDevice)
    await run(requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_PACK))
  } else {
    // 装入、移出、作废仍允许本人核对旧操作。只要经 PDA 查询，就要收窄至当前作业仓。
    await run(optionalDevice)
    if (isPrint) await run(requirePermission(PERMISSIONS.PRINT_JOB_REPRINT))
  }
  const { resourceId } = receipt
  const requested = WORK_RECEIPT_ACTION.exec(context.requestedAction)
  const invalid = () => new AppError('无法核对原箱或所属任务，请保留记录并核对', 409, 'PACKAGE_RECEIPT_INVALID')
  if (receipt.resourceType !== 'package' || !Number.isSafeInteger(resourceId) || resourceId <= 0
      || (matched[2] && Number(matched[2]) !== resourceId) || (requested?.[2] && Number(requested[2]) !== resourceId)) throw invalid()
  const [[task]] = await conn.query(
    `SELECT t.id, t.warehouse_id FROM packages p
     JOIN warehouse_tasks t ON t.id=p.warehouse_task_id AND t.deleted_at IS NULL
     WHERE p.id=?`, [resourceId])
  if (!task || task.warehouse_id == null) throw invalid()
  assertTaskScope(task, { scopeWarehouseIds: req.user?.warehouseIds, pdaWarehouseId: req.pda?.warehouseId })
  if (isPrint) assertPrintLabelReceiptConsistent(PRINT_LABEL_BASE_ACTION, receipt, task.warehouse_id)
  if (isFinish) assertFinishReceiptConsistent(receipt.data, resourceId, task.id)
  if (matched[1] === 'package.void' && (Number(receipt.data?.id) !== resourceId
      || Number(receipt.data?.warehouseTaskId) !== Number(task.id))) throw invalid()
}

async function assertCreatePackageReceipt(conn, receipt, context, req, res) {
  const { requestedAction, matchedAction } = context
  if (receipt.status !== 'success') return
  const { data, resourceType, resourceId } = receipt
  const scopedAction = `${CREATE_PACKAGE_ACTION}.${resourceId}`
  const invalid = () => new AppError('建箱结果与原任务或箱码不一致，请保留记录并核对', 409, 'PACKAGE_CREATE_RECEIPT_INVALID')
  if (matchedAction !== scopedAction || resourceType !== 'warehouse_task'
      || !Number.isSafeInteger(resourceId) || resourceId <= 0 || data?.warehouseTaskId !== resourceId
      || !Number.isSafeInteger(data?.id) || data.id <= 0 || !/^L\d+$/.test(data.barcode)
      || (baseActionOf(requestedAction) === CREATE_PACKAGE_ACTION
          && requestedAction !== CREATE_PACKAGE_ACTION && requestedAction !== scopedAction)) throw invalid()
  await new Promise((resolve, reject) => requireDevice(req, res, error => error ? reject(error) : resolve()))
  const [[task]] = await conn.query(
    `SELECT t.warehouse_id FROM packages p
     JOIN warehouse_tasks t ON t.id=p.warehouse_task_id AND t.deleted_at IS NULL
     WHERE p.id=? AND p.barcode=? AND t.id=?`,
    [data.id, data.barcode, resourceId],
  )
  if (!task) throw invalid()
  if (req.pda?.warehouseId == null) throw new AppError('设备尚未绑定仓库，无法核对建箱结果', 403, 'PDA_WAREHOUSE_REQUIRED')
  assertTaskScope(task, { scopeWarehouseIds: req.user?.warehouseIds ?? null, pdaWarehouseId: req.pda.warehouseId })
}

module.exports = {
  assertPrintLabelReceiptConsistent, assertFinishReceiptConsistent, assertPackageWorkReceipt,
  assertCreatePackageReceipt, CREATE_PACKAGE_ACTION,
}
