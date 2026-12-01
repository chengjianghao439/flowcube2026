// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { resolveQuerySpec } from './pending-requests'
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
})
