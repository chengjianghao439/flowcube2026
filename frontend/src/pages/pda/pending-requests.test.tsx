// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { resolveQuerySpec } from './pending-requests'
import { resolvePackPendingSpec } from '@/lib/pdaPackRecovery'
import type { PendingRequestRecord } from '@/hooks/usePendingRequests'

function makeRecord(overrides: Partial<PendingRequestRecord>): PendingRequestRecord {
  return {
    action: 'warehouse.pack-done',
    requestKey: 'req-001',
    label: '完成打包',
    createdAt: new Date().toISOString(),
    ...overrides,
  }
}

describe('pending-requests resolveQuerySpec', () => {
  it('缺少 packageId 的旧打包项记录禁止回退基础 action，必须阻断自动清成功并要求人工核对', () => {
    const spec = resolveQuerySpec(makeRecord({
      action: 'package.add',
      requestAction: 'package.add',
      metadata: {},
    }))
    expect(spec.queryAction).toBe('')
    expect(spec.blockedMessage).toContain('人工核对')
  })

  it('未验证归属的旧打包记录即使带 packageId 也不得自动回查清成功', () => {
    const spec = resolveQuerySpec(makeRecord({
      action: 'package.add',
      requestAction: 'package.add',
      unverifiedOwner: true,
      metadata: { packageId: 88 },
    }))
    expect(spec.queryAction).toBe('')
    expect(spec.blockedMessage).toContain('人工核对')
  })

  it('带合法 packageId 的打包记录按 packageId 精确拼接 action 并校验 expectedPackageId', () => {
    const spec = resolveQuerySpec(makeRecord({
      action: 'package.add',
      requestAction: 'package.add',
      metadata: { packageId: 88 },
    }))
    expect(spec.queryAction).toBe('package.add.88')
    expect(spec.expectedPackageId).toBe(88)
    expect(spec.blockedMessage).toBeUndefined()
  })

  it('缺少 taskId 的旧打包完成记录禁止回退基础 action，必须要求人工核对', () => {
    const spec = resolveQuerySpec(makeRecord({
      action: 'warehouse.pack-done',
      requestAction: 'warehouse.pack-done',
      metadata: {},
    }))
    expect(spec.queryAction).toBe('')
    expect(spec.blockedMessage).toContain('人工核对')
  })

  it('带合法 taskId 的打包完成记录按 taskId 精确拼接 action 并校验 expectedTaskId', () => {
    const spec = resolveQuerySpec(makeRecord({
      action: 'warehouse.pack-done',
      requestAction: 'warehouse.pack-done',
      metadata: { taskId: 42 },
    }))
    expect(spec.queryAction).toBe('warehouse.pack-done.42')
    expect(spec.expectedTaskId).toBe(42)
    expect(spec.blockedMessage).toBeUndefined()
  })

  it('F11: 旧打包记录动作后缀任务号(11)与元数据任务号(22)冲突时，待核页与打包页共用规则均阻断自动清成功', () => {
    const conflicted = makeRecord({
      action: 'package.finish.11',
      requestAction: 'package.finish',
      metadata: { taskId: 22, packageId: 33 },
    })
    const pendingSpec = resolveQuerySpec(conflicted)
    const packSpec = resolvePackPendingSpec(conflicted)
    expect(pendingSpec.queryAction).toBe('')
    expect(pendingSpec.blockedMessage).toContain('冲突')
    expect(packSpec?.queryAction).toBe('')
    expect(packSpec?.blockedMessage).toContain('冲突')

    const printConflict = makeRecord({
      action: 'package.print.11',
      requestAction: 'package.print-label',
      metadata: { taskId: 22, packageId: 33 },
    })
    expect(resolveQuerySpec(printConflict).queryAction).toBe('')
    expect(resolvePackPendingSpec(printConflict)?.queryAction).toBe('')

    const printNone = makeRecord({
      action: 'package.print.none',
      requestAction: 'package.print-label',
      metadata: { packageId: 33 },
    })
    expect(resolveQuerySpec(printNone).queryAction).toBe('')

    // 任务号一致且带合法 packageId 时正常放行
    const validLegacy = makeRecord({
      action: 'package.finish.11',
      requestAction: 'package.finish',
      metadata: { taskId: 11, packageId: 33 },
    })
    const okSpec = resolveQuerySpec(validLegacy)
    expect(okSpec.queryAction).toBe('package.finish.33')
    expect(okSpec.expectedPackageId).toBe(33)
    expect(okSpec.blockedMessage).toBeUndefined()
  })
})

describe('期初原键回查', () => {
  it.each(['stock_init.verify.7', 'stock_init.complete.7', 'stock_init.complete', 'stock_init.verify.bad'])(
    '残缺的 %s 不允许回退大类查询或直接核对', action => {
      const result = resolveQuerySpec(makeRecord({ action, requestAction: action }))
      expect(result.queryAction).toBe('')
      expect(result.blockedMessage).toContain('期初')
    },
  )
})
