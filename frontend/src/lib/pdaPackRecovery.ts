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
  return PACKAGE_SCOPED_BASES.has(base) || base === 'warehouse.pack-done'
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
  const base = record.requestAction || legacyPackBaseAction(record.action || '') || record.action || fallbackBase || ''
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
    if (!Number.isInteger(metaTaskId) || metaTaskId <= 0 || metaTaskId !== actionTaskId) {
      return { queryAction: '', blockedMessage: '该历史打包记录的任务编号存在冲突或缺失，无法自动确认归属，请前往原打包页人工核对' }
    }
  }

  if (isPackageScoped) {
    const pkgId = Number(record.metadata?.packageId ?? 0)
    if (!Number.isInteger(pkgId) || pkgId <= 0) {
      return { queryAction: '', blockedMessage: '该历史打包记录缺少箱号定位，无法自动确认归属，请前往原打包页人工核对' }
    }
    const metaTaskId = Number(record.metadata?.taskId ?? 0)
    return {
      queryAction: `${base}.${pkgId}`,
      expectedPackageId: pkgId,
      ...(Number.isInteger(metaTaskId) && metaTaskId > 0 ? { expectedTaskId: metaTaskId } : {}),
    }
  }

  const tid = Number(record.metadata?.taskId ?? 0)
  if (!Number.isInteger(tid) || tid <= 0) {
    return { queryAction: '', blockedMessage: '该历史打包完成记录缺少任务定位，无法自动确认归属，请前往原打包页人工核对' }
  }
  return {
    queryAction: `warehouse.pack-done.${tid}`,
    expectedTaskId: tid,
  }
}
