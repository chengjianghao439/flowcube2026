import { expect, test, vi } from 'vitest'

const get = vi.hoisted(() => vi.fn().mockResolvedValue({ list: [], pagination: { page: 1, pageSize: 20, total: 0 } }))
const writes = vi.hoisted(() => ({ put: vi.fn(), post: vi.fn(), delete: vi.fn() }))
const rawGet = vi.hoisted(() => vi.fn())
vi.mock('./client', () => ({ default: { get: rawGet, defaults: { baseURL: '/api' } }, payloadClient: { get, ...writes } }))

import {
  getUsersApi, getUserOptionsApi, getMyWarehouseScopeApi,
  getMyInfoApi, updateMyProfileApi, uploadMyAvatarApi, removeMyAvatarApi, getMyAvatarBlobApi,
} from './users'

test('front-end user queries always request hidden development accounts', async () => {
  await getUsersApi({ page: 1, pageSize: 20 })
  expect(get).toHaveBeenCalledWith('/users', { params: { page: 1, pageSize: 20, hideDevelopment: '1' }, listMode: 'summary' })
  await getUserOptionsApi()
  expect(get).toHaveBeenCalledWith('/users/options', { params: { hideDevelopment: '1' } })
})

// Other consumers (approval-flow user pickers) retain the original single batch.
test('only the management list explicitly opts into bounded full collection', async () => {
  get.mockClear()
  await getUsersApi({ pageSize: 500, keyword: '' })
  expect(get).toHaveBeenLastCalledWith('/users', { params: { pageSize: 500, keyword: '', hideDevelopment: '1' }, listMode: 'summary' })
  await getUsersApi({ page: 1, pageSize: 200, keyword: '' }, 'all')
  expect(get).toHaveBeenLastCalledWith('/users', { params: { page: 1, pageSize: 200, keyword: '', hideDevelopment: '1' }, baseURL: '/api', _authSessionGeneration: expect.any(Number), _erpApiFallbackTried: true, listMode: 'paged' })
})

const own = {
  userId: 12, isAdmin: false, unrestricted: false, canGrantAll: false, reviewVersion: 'a'.repeat(64),
  warehouses: [{ warehouseId: 31, warehouseName: '仓库', isActive: true, deleted: false }],
}

test('个人资料按当前登录和原服务器查询明确的本人仓库范围', async () => {
  const signal = new AbortController().signal
  get.mockResolvedValueOnce(own)
  await expect(getMyWarehouseScopeApi(12, { signal, baseURL: '/first' })).resolves.toEqual(own.warehouses)
  expect(get).toHaveBeenLastCalledWith('/users/me/warehouse-scope', {
    signal, baseURL: '/first', params: { review: 1 }, skipGlobalError: true,
  })
  for (const isAdmin of [true, false]) {
    get.mockResolvedValueOnce({ ...own, isAdmin, unrestricted: true, canGrantAll: true, warehouses: [] })
    await expect(getMyWarehouseScopeApi(12)).resolves.toEqual([])
  }
})

test.each([
  { value: null }, { value: undefined }, { value: [] }, { value: own.warehouses },
  { value: { ...own, userId: 13 } },
  { value: { ...own, reviewVersion: '' } },
  { value: { ...own, unrestricted: true } },
  { value: { ...own, isAdmin: true } },
  { value: { ...own, canGrantAll: true } },
  { value: { ...own, warehouses: [] } },
  { value: { ...own, warehouses: [...own.warehouses, ...own.warehouses] } },
  ...[{ warehouseId: -1 }, { warehouseName: '' }, { isActive: 1 }, { deleted: true }].map(patch => ({
    value: { ...own, warehouses: [{ ...own.warehouses[0], ...patch }] },
  })),
])('个人资料遇到空值、旧格式、其他账号或矛盾状态时不得推断为不限仓 %#', async ({ value }) => {
  get.mockResolvedValueOnce(value)
  await expect(getMyWarehouseScopeApi(12)).rejects.toThrow(/仓库/)
})

test('个人资料和头像的读取、修改都绑定同一会话与服务器，写入不自动重放', async () => {
  const config = { baseURL: '/first', _apiBaseRevision: 3, _operatorAccessRevision: 4, _authSessionGeneration: 2 }
  const write = { ...config, automaticReplay: false, skipGlobalError: true }
  const signal = new AbortController().signal
  const avatar = new Blob(['demo'], { type: 'image/png' })
  rawGet.mockResolvedValueOnce({ data: avatar })
  expect(await getMyAvatarBlobApi('time', signal, config)).toBe(avatar)
  expect(rawGet).toHaveBeenLastCalledWith('/users/me/avatar', {
    ...config, signal, responseType: 'blob', params: { v: 'time' }, skipGlobalError: true,
  })
  await getMyInfoApi({ ...config, signal })
  expect(get).toHaveBeenLastCalledWith('/users/me', { ...config, signal, skipGlobalError: true })
  await updateMyProfileApi({ realName: '演示' }, config)
  expect(writes.put).toHaveBeenLastCalledWith('/users/me', { realName: '演示' }, write)
  await uploadMyAvatarApi(new File([avatar], 'demo.png'), config)
  expect(writes.post).toHaveBeenLastCalledWith('/users/me/avatar', expect.any(FormData), {
    ...write, headers: { 'Content-Type': 'multipart/form-data' },
  })
  await removeMyAvatarApi(config)
  expect(writes.delete).toHaveBeenLastCalledWith('/users/me/avatar', write)
})
