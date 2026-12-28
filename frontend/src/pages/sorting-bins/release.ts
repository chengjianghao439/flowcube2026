import { getApiClientBaseRevision } from '@/api/client'
import { getOperationRequestStatusApi } from '@/api/operation-requests'
import { releaseSortingBinApi, type SortingBin, type SortingBinRelease } from '@/api/sorting-bins'
import { createRequestKey } from '@/lib/requestKey'
import { useAuthStore } from '@/store/authStore'

function context() {
  const { user, sessionGeneration } = useAuthStore.getState()
  return JSON.stringify([sessionGeneration, user?.id, user?.roleId, user?.permissions, getApiClientBaseRevision()])
}

export class ReleaseUnconfirmed extends Error {
  constructor() {
    super('暂时无法确认释放结果，请先核对现场。本页再次确认相同格位和任务时将沿用原请求。')
  }
}

type Source = Pick<SortingBin, 'id' | 'code' | 'currentTaskId' | 'currentTaskNo' | 'warehouseId'>

export function createRelease(bin: Source) {
  const taskId = bin.currentTaskId
  if (taskId == null || !Number.isSafeInteger(taskId) || taskId <= 0) throw new Error('缺少原占用任务，请刷新列表核对')
  const owner = context()
  return {
    binId: bin.id, code: bin.code, taskId, taskNo: bin.currentTaskNo || String(taskId),
    key: createRequestKey('sorting-bin-release'),
    slot: JSON.stringify([owner, bin.warehouseId, bin.id, taskId]),
    isCurrent: () => owner === context(),
  }
}

export type ReleaseTarget = ReturnType<typeof createRelease>

function matches(value: unknown, target: ReleaseTarget): value is SortingBinRelease {
  const row = value as Partial<SortingBinRelease> | null
  return row?.taskId === target.taskId && row.binId === target.binId
}

export async function releaseAndCheck(target: ReleaseTarget): Promise<SortingBinRelease> {
  const { binId, taskId, key, isCurrent } = target
  if (!isCurrent()) throw new Error('登录上下文已变更，请刷新后重新确认')
  try {
    const result = await releaseSortingBinApi(binId, taskId, key)
    if (matches(result, target)) return result
  } catch (error) {
    const { status, code } = (error ?? {}) as { status?: number; code?: string }
    if (status && status >= 400 && status < 500 && status !== 408 && status !== 499 && code !== 'REQUEST_IN_PROGRESS') throw error
  }
  // 丢回包只读原请求，不能把当前格位空闲或已有别人占用当作操作成功。
  if (isCurrent()) {
    const ack = await getOperationRequestStatusApi(key, `warehouse.releaseSortingBin.${binId}`).catch(() => null)
    if (isCurrent() && ack?.status === 'success' && ack.resourceType === 'sorting_bin'
      && ack.resourceId === binId && matches(ack.data, target)) {
      return { binId, taskId, replayed: true }
    }
  }
  throw new ReleaseUnconfirmed()
}
