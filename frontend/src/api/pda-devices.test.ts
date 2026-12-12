import { expect, expectTypeOf, test, vi } from 'vitest'
import { payloadClient } from './client'
import { createPdaDeviceApi, updatePdaDeviceApi } from './pda-devices'

vi.mock('./client', () => ({ payloadClient: { post: vi.fn(), put: vi.fn() } }))

test('登记必须明确传仓库，编辑时省略仓库与传 null 是两种请求', async () => {
  expectTypeOf(createPdaDeviceApi).parameter(0).toEqualTypeOf<{ deviceName: string; warehouseId: number | null }>()
  expectTypeOf(updatePdaDeviceApi).parameter(1).toEqualTypeOf<{ deviceName?: string; warehouseId?: number | null }>()

  await createPdaDeviceApi({ deviceName: '甲', warehouseId: 8 })
  await createPdaDeviceApi({ deviceName: '乙', warehouseId: null })
  await updatePdaDeviceApi(5, { deviceName: '丙' })
  await updatePdaDeviceApi(5, { warehouseId: null })
  expect(vi.mocked(payloadClient.post).mock.calls).toStrictEqual([
    ['/pda-devices', { deviceName: '甲', warehouseId: 8 }],
    ['/pda-devices', { deviceName: '乙', warehouseId: null }],
  ])
  expect(vi.mocked(payloadClient.put).mock.calls).toStrictEqual([
    ['/pda-devices/5', { deviceName: '丙' }],
    ['/pda-devices/5', { warehouseId: null }],
  ])
})
