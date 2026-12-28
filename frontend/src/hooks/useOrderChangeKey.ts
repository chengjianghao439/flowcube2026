import { useRef } from 'react'
import { createRequestKey } from '@/lib/requestKey'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { isUncertainError } from '@/components/shared/payments/useIdempotentSubmit'
import { toast } from '@/lib/toast'

export function showOrderChangeError(error: unknown, label: string, scope: string) {
  if (isUncertainError(error)) {
    toast.warning(`${label}结果尚未确认。请用相同内容重试，或刷新订单核对。`, undefined, scope)
  } else {
    toast.error(error instanceof Error ? error.message : `${label}失败`, undefined, scope)
  }
}

/** 只保留当前表单最近一次尚未收到成功响应的操作。 */
export function useOrderChangeKey(prefix: 'sale-urgent' | 'purchase-date') {
  const current = useRef<{ signature: string; key: string } | null>(null)
  return async function submit<T>(id: number, values: readonly (string | boolean | null)[], send: (key: string) => Promise<T>) {
    const { user, sessionGeneration } = useAuthStore.getState()
    const signature = JSON.stringify([sessionGeneration, user?.id, useCompanyStore.getState().companyId, id, ...values])
    if (current.current?.signature !== signature) current.current = { signature, key: createRequestKey(prefix) }
    const intent = current.current
    const result = await send(intent.key)
    // 另一笔操作已发出时，上一笔的迟到响应不能清掉下一笔的重试键。
    if (current.current === intent) current.current = null
    return result
  }
}
