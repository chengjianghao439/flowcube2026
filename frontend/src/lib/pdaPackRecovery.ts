import type { AxiosRequestConfig } from 'axios'
import { getOperationRequestStatusApi, type OperationRequestStatus } from '@/api/operation-requests'
import type { PendingRequestRecord } from '@/hooks/usePendingRequests'

const PACKAGE_SCOPED_BASES = new Set([
  'package.add',
  'package.remove-item',
  'package.void',
  'package.finish',
  'package.print-label',
])

const LEGACY_TASK_SCOPED_RE = /^(?:package\.(?:finish|print|add|remove-item|void)|warehouse\.pack-done)\.(none|\d+)$/

export interface PackPendingRecoverySpec {
  queryAction: string
  expectedPackageId?: number
  expectedTaskId?: number
  blockedMessage?: string
}

export function legacyPackBaseAction(action: string): string | null {
  if (/^package\.finish\.\d+$/.test(action)) return 'package.finish'
  if (/^package\.print\.(?:\d+|none)$/.test(action)) return 'package.print-label'
  if (/^warehouse\.pack-done\.(?:\d+|none)$/.test(action)) return 'warehouse.pack-done'
  return null
}

export function isPackManagedAction(record: PendingRequestRecord): boolean {
  const base = record.requestAction || legacyPackBaseAction(record.action) || record.action
  return PACKAGE_SCOPED_BASES.has(base) || base === 'warehouse.pack-done' || base === 'package.create'
}

/**
 * 打包页（pack.tsx）与全局待核页（pending-requests.tsx）共用同一套原任务/原箱归属规则（F11）。
 * 任何归属未验证、缺少关键 ID、`.none` 占位后缀，或动作后缀 taskId 与 metadata.taskId 冲突的记录，
 * 一律阻断自动确认，保留人工核对。
 */
export function resolvePackPendingSpec(
  record: PendingRequestRecord,
  fallbackBase?: string,
): PackPendingRecoverySpec | null {
  const original = legacyPackBaseAction(record.action || '') || record.action || fallbackBase || ''
  const base = record.requestAction || original
  if (isPackageReceiptRecord(record) && original !== base) {
    return { queryAction: '', blockedMessage: '打包操作与原记录不一致，请保留记录并人工核对' }
  }
  const isPackageScoped = PACKAGE_SCOPED_BASES.has(base)
  const isPackDone = base === 'warehouse.pack-done'
  if (!isPackageScoped && !isPackDone) return null

  if (record.unverifiedOwner) {
    return { queryAction: '', blockedMessage: '该历史打包记录归属未验证，无法自动确认，请前往原打包页人工核对' }
  }

  const scopedMatch = LEGACY_TASK_SCOPED_RE.exec(String(record.action || ''))
  if (scopedMatch) {
    if (scopedMatch[1] === 'none') {
      return { queryAction: '', blockedMessage: '该历史打包记录缺少原任务编号，无法自动确认归属，请前往原打包页人工核对' }
    }
    const actionTaskId = Number(scopedMatch[1])
    const metaTaskId = Number(record.metadata?.taskId)
    if (!Number.isSafeInteger(metaTaskId) || metaTaskId <= 0 || metaTaskId !== actionTaskId) {
      return { queryAction: '', blockedMessage: '该历史打包记录的任务编号存在冲突或缺失，无法自动确认归属，请前往原打包页人工核对' }
    }
  }

  if (isPackageScoped) {
    const pkgId = Number(record.metadata?.packageId ?? 0)
    if (!Number.isSafeInteger(pkgId) || pkgId <= 0) {
      return { queryAction: '', blockedMessage: '该历史打包记录缺少箱号定位，无法自动确认归属，请前往原打包页人工核对' }
    }
    const metaTaskId = Number(record.metadata?.taskId ?? 0)
    return {
      queryAction: `${base}.${pkgId}`,
      expectedPackageId: pkgId,
      ...(Number.isSafeInteger(metaTaskId) && metaTaskId > 0 ? { expectedTaskId: metaTaskId } : {}),
    }
  }

  const tid = Number(record.metadata?.taskId ?? 0)
  if (!Number.isSafeInteger(tid) || tid <= 0) {
    return { queryAction: '', blockedMessage: '该历史打包完成记录缺少任务定位，无法自动确认归属，请前往原打包页人工核对' }
  }
  return {
    queryAction: `warehouse.pack-done.${tid}`,
    expectedTaskId: tid,
  }
}

export function isPackageReceiptRecord(record: PendingRequestRecord) {
  const original = legacyPackBaseAction(record.action) || record.action
  return [original, record.requestAction].some(base => base === 'package.finish' || base === 'package.print-label')
}

function packageReceiptSpec(record: PendingRequestRecord) {
  const spec = resolvePackPendingSpec(record)
  if (!spec?.expectedPackageId || spec.blockedMessage) {
    throw Error(spec?.blockedMessage || '无法核对原箱子，请保留记录并核对')
  }
  return spec
}

// 直接响应没有回执信封。断线查询还须证明这条回执属于原箱，不能用另一箱的成功清除待核记录。
export function assertPackageReceipt(record: PendingRequestRecord, receipt: OperationRequestStatus, lookup: boolean) {
  const { expectedPackageId, expectedTaskId, queryAction } = packageReceiptSpec(record)
  if ((receipt.resourceId != null && receipt.resourceId !== expectedPackageId)
      || (receipt.resourceType != null && receipt.resourceType !== 'package')
      || (lookup && receipt.status === 'success' && receipt.resourceId == null)) {
    throw Error('返回结果与原箱子不一致，请保留记录并核对')
  }
  if (receipt.status !== 'success') return
  if (queryAction.startsWith('package.finish.')) {
    const data = receipt.data as { id?: number; warehouseTaskId?: number; printJobId?: number; printJob?: { id?: number; jobType?: string } } | null
    if (!data || data.id !== expectedPackageId || (expectedTaskId != null && data.warehouseTaskId !== expectedTaskId)
        || (data.printJob?.jobType != null && data.printJob.jobType !== 'package_label')
        || (data.printJob?.id != null && data.printJob.id !== data.printJobId)) {
      throw Error('封箱结果与原箱或原任务不一致，请保留记录并核对')
    }
    return
  }
  const data = receipt.data as { queued?: boolean; job?: { id?: number; refType?: string; refId?: number; jobType?: string } } | null
  const job = data?.job
  if (data?.queued === false && job == null) return
  if (data?.queued !== true || !job || !Number.isSafeInteger(job.id) || Number(job.id) <= 0
      || job.refType !== 'package' || job.refId !== expectedPackageId || (job.jobType != null && job.jobType !== 'package_label')) {
    throw Error('打印任务与原箱贴不一致，请保留记录并核对')
  }
}

// 历史回执只证明原操作的结果。期间箱子可能已经重新打开，当前标签是否有效须以最新列表为准。
export function packageReceiptNotice(action: string, payload: unknown) {
  if (/^package\.print-label(?:\.\d+)?$/.test(action)) {
    const data = payload as { queued?: boolean; renderFailed?: boolean; job?: { id?: number } }
    if (data?.queued !== true) {
      return { warning: true, text: data?.renderFailed
        ? '原箱贴生成失败，请检查标签模板后核对打印记录'
        : '原箱贴未进入打印队列，请核对打印机绑定和打印记录' }
    }
    return { warning: false, text: `已查到原箱贴打印记录（任务 #${data.job?.id ?? '—'}），打印结果以最新记录为准` }
  }
  if (!/^package\.finish(?:\.\d+)?$/.test(action)) return null
  const data = payload as {
    warehouseTaskId?: number; printQueued?: boolean; awaitingPrint?: boolean; printJobStatus?: number | null
    printJob?: { status?: number; renderFailed?: boolean }
  }
  const origin = Number(data?.warehouseTaskId)
  const title = Number.isSafeInteger(origin) && origin > 0 ? `已查到原封箱记录（原任务 #${origin}）` : '已查到原封箱记录'
  const status = data?.printJobStatus ?? data?.printJob?.status
  if (data?.printJob?.renderFailed) return { warning: true, text: `${title}，箱贴生成失败，请核对打印记录` }
  if (status === 3 || status === 5 || (status !== 4 && !data?.awaitingPrint && data?.printQueued === false)) {
    return { warning: true, text: `${title}，箱贴未进入打印队列，请核对打印记录` }
  }
  return { warning: false, text: `${title}，当前箱子状态以最新列表为准` }
}

export async function readPackageReceipt(record: PendingRequestRecord, config?: AxiosRequestConfig) {
  const { queryAction } = packageReceiptSpec(record)
  const status = await getOperationRequestStatusApi(record.requestKey, queryAction, config)
  assertPackageReceipt(record, status, true)
  return status
}
