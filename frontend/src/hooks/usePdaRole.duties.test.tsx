// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import { usePdaRole } from './usePdaRole'
import { PERMISSIONS as P } from '@/lib/permission-codes'

const state = vi.hoisted(() => ({
  user: {
    roleId: 7, roleName: '复核员', roleCode: 'preset_warehouse_operator',
    permissions: ['pda.warehouse.execute', 'warehouse.task.view', 'warehouse.task.pick', 'warehouse.task.check',
      'warehouse.task.pack', 'warehouse.task.check_done', 'warehouse.task.pack_done', 'scan.log.create'],
  },
}))
vi.mock('@/store/authStore', () => ({ useAuthStore: (select: (s: typeof state) => unknown) => select(state) }))

test.each([
  [7, 'preset_warehouse_operator', true, false],
  [53, 'custom_reviewer_copy', true, false],
  [54, 'preset_warehouse_reviewer', false, true],
  [1, 'admin', true, true],
] as const)('同名、错误混授权限下仍按岗位编码隔离 %s %s', async (roleId, roleCode, pick, review) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Object.assign(state.user, { roleId, roleCode })
  const root = createRoot(document.createElement('div'))
  let access!: ReturnType<typeof usePdaRole>
  function Probe() {
    access = usePdaRole()
    return null
  }
  try {
    await act(async () => { root.render(<Probe />) })
    expect(access.can(P.WAREHOUSE_TASK_VIEW)).toBe(true)
    expect(access.can(P.WAREHOUSE_TASK_PICK)).toBe(pick)
    for (const code of [P.WAREHOUSE_TASK_CHECK, P.WAREHOUSE_TASK_CHECK_DONE, P.WAREHOUSE_TASK_PACK, P.WAREHOUSE_TASK_PACK_DONE]) {
      expect(access.can(code)).toBe(review)
    }
    expect(access.canAny([P.WAREHOUSE_TASK_CHECK, P.WAREHOUSE_TASK_PACK])).toBe(review)
    expect(access.canAll([P.WAREHOUSE_TASK_VIEW, P.WAREHOUSE_TASK_CHECK])).toBe(review)
  } finally {
    await act(async () => root.unmount())
  }
})
