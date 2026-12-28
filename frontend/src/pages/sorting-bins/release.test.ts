import { beforeEach, expect, test, vi } from 'vitest'
import { createRelease, releaseAndCheck } from './release'
import { useAuthStore } from '@/store/authStore'

const api = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }))
vi.mock('@/api/sorting-bins', () => ({ releaseSortingBinApi: api.post }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: api.get }))

const bin = { id: 7, code: 'A 02', currentTaskId: 81, currentTaskNo: 'WT081', warehouseId: 2 }
const original = { binId: 7, taskId: 81 }
const receipt = { status: 'success', resourceType: 'sorting_bin', resourceId: 7, data: original }
const interrupted = Object.assign(new Error('断网'), { code: 'NETWORK_ERROR' })
beforeEach(() => { api.post.mockReset(); api.get.mockReset() })

test('原请求确认后丢包只核对原格原任务，不发第二次写入', async () => {
  const attempt = createRelease(bin)
  api.post.mockRejectedValueOnce(interrupted)
  api.get.mockResolvedValueOnce(receipt)
  expect(await releaseAndCheck(attempt)).toEqual({ ...original, replayed: true })
  expect(api.post).toHaveBeenCalledWith(7, 81, attempt.key)
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(api.get).toHaveBeenCalledWith(attempt.key, 'warehouse.releaseSortingBin.7')
})

test.each([
  { status: 'not_found' }, { status: 'pending' }, { ...receipt, resourceType: 'warehouse_task' },
  { ...receipt, resourceId: 9 }, { ...receipt, data: { ...original, taskId: 82 } },
  { ...receipt, data: { ...original, binId: 9 } },
])('不确定或不相符的原回执不算成功，手动重试仍使用原键 %j', async value => {
  const attempt = createRelease(bin)
  api.post.mockRejectedValueOnce(interrupted).mockResolvedValueOnce({ ...original, replayed: true })
  api.get.mockResolvedValueOnce(value)
  await expect(releaseAndCheck(attempt)).rejects.toThrow(/原请求/)
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(await releaseAndCheck(attempt)).toMatchObject({ replayed: true })
  expect(api.post.mock.calls).toEqual([[7, 81, attempt.key], [7, 81, attempt.key]])
})

test('确认弹窗冻结任务，拒绝目标缺失与跨登录操作', async () => {
  expect(() => createRelease({ ...bin, currentTaskId: null })).toThrow(/刷新/)
  const mutable = { ...bin }
  const attempt = createRelease(mutable)
  mutable.currentTaskId = 82
  api.post.mockRejectedValueOnce(Object.assign(new Error('占用任务已变化'), { status: 409 }))
  await expect(releaseAndCheck(attempt)).rejects.toThrow(/已变化/)
  expect(api.post).toHaveBeenCalledWith(7, 81, attempt.key)
  const generation = useAuthStore.getState().sessionGeneration
  try {
    useAuthStore.setState({ sessionGeneration: generation + 1 })
    await expect(releaseAndCheck(attempt)).rejects.toThrow(/刷新/)
  } finally { useAuthStore.setState({ sessionGeneration: generation }) }
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(api.get).not.toHaveBeenCalled()
})
