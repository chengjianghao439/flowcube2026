import { afterEach, expect, test, vi } from 'vitest'
import { getMyAvatarBlobApi } from '@/api/users'
import { clearUserAvatarCache, fetchSharedAvatarUrl, getCachedAvatarUrl } from './userAvatarCache'

vi.mock('@/api/users', () => ({ getMyAvatarBlobApi: vi.fn() }))
const blob = new Blob(['demo'], { type: 'image/png' })

afterEach(() => {
  clearUserAvatarCache()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

test('同一版本只请求一次，清理时释放已生成的对象地址', async () => {
  vi.mocked(getMyAvatarBlobApi).mockResolvedValue(blob)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:current')
  const release = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const read = () => fetchSharedAvatarUrl('one', 'v1')
  expect(await Promise.all([read(), read()])).toEqual(['blob:current', 'blob:current'])
  expect(await read()).toBe('blob:current')
  expect(getMyAvatarBlobApi).toHaveBeenCalledTimes(1)
  clearUserAvatarCache()
  expect(release).toHaveBeenCalledExactlyOnceWith('blob:current')
  expect(getCachedAvatarUrl('one')).toBeNull()
})

test.each([false, true])('清理后相同版本重读，旧请求成功或失败都不能污染新缓存 %s', async fail => {
  let settle!: () => void
  vi.mocked(getMyAvatarBlobApi).mockImplementationOnce(() => new Promise((resolve, reject) => {
    settle = () => fail ? reject(Error('已中断')) : resolve(blob)
  })).mockResolvedValue(blob)
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:second')
  const old = fetchSharedAvatarUrl('same', 'v1')
  clearUserAvatarCache()
  const next = await fetchSharedAvatarUrl('same', 'v1')
  settle()
  expect(await old).toBeNull()
  expect(next).toBe('blob:second')
  expect(getCachedAvatarUrl('same')).toBe(next)
  expect(create).toHaveBeenCalledTimes(1)
})
