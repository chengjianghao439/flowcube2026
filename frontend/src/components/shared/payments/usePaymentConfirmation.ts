import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useMutation } from '@tanstack/react-query'
import type { AxiosRequestConfig } from 'axios'
import { getApiClientBaseRevision } from '@/api/clientBase'
import type { PaymentRecord } from '@/api/payments'
import { usePermission } from '@/hooks/usePermission'
import { money } from '@/lib/format'
import { getDeviceBindingGeneration, subscribeDeviceBinding } from '@/lib/pdaDeviceBinding'
import { PERMISSIONS } from '@/lib/permission-codes'
import { saleEntryEpoch, subscribeSaleEntry } from '@/lib/saleEntryOwner'
import { toast } from '@/lib/toast'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'

export function confirmationFor(row: PaymentRecord) {
  const preview = row.confirmationPreview
  if (row.type !== 1 || row.confirmStatus !== 0 || !Number.isSafeInteger(row.id) || row.id <= 0 || !preview
    || typeof preview.totalAmount !== 'string' || !/^-?\d{1,20}\.\d{4}$/.test(preview.totalAmount)
    || Number(preview.totalAmount) !== row.totalAmount || typeof preview.version !== 'string'
    || !/^[a-f0-9]{64}$/.test(preview.version)) return null
  return { totalAmount: preview.totalAmount, version: preview.version }
}

export function confirmationAmount(row: PaymentRecord) {
  const preview = confirmationFor(row)
  if (!preview) return money(row.totalAmount)
  // 旧账可能含分以下精度。显示与确认同一份十进制原值。
  const [whole, fraction] = preview.totalAmount.split('.')
  return '¥' + whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + (fraction.endsWith('00') ? fraction.slice(0, 2) : fraction)
}

type Action = {
  submit: (config: AxiosRequestConfig) => Promise<string>
  completed: () => void
  refresh: () => void
}

// 账款口径是全局的。账套、登录、服务器、设备或页面变化只使当前确认失效，不附加业务范围。
export function usePaymentConfirmation(active: boolean, target: string) {
  const { can } = usePermission()
  const epoch = useSyncExternalStore(subscribeSaleEntry, saleEntryEpoch)
  const binding = useSyncExternalStore(subscribeDeviceBinding, getDeviceBindingGeneration)
  const company = useCompanyStore(state => state.companyId)
  const session = useAuthStore(state => state.sessionGeneration)
  const user = useAuthStore(state => state.user?.id)
  const revision = getApiClientBaseRevision()
  const owner = JSON.stringify([revision, session, user, company, binding])
  const scope = [owner, epoch]
  const allowed = active && can(PERMISSIONS.PAYMENT_VIEW) && can(PERMISSIONS.PAYMENT_CONFIRM)
  const page = useMemo(() => ({ owner, epoch, allowed, target }), [owner, epoch, allowed, target])
  const visible = useRef<typeof page | null>(null)
  const inFlight = useRef<typeof page | null>(null)
  useLayoutEffect(() => {
    visible.current = page
    return () => { visible.current = null }
  }, [page])
  const current = () => page.allowed && visible.current === page && saleEntryEpoch() === epoch
    && getDeviceBindingGeneration() === binding && useCompanyStore.getState().companyId === company
  const request = useMutation({
    networkMode: 'always',
    retry: false,
    mutationFn: async (intent: Action & { page: typeof page; current: () => boolean }) => {
      if (!intent.current()) return
      return intent.submit({ _authSessionGeneration: session, _apiBaseRevision: revision, _pdaBindingGeneration: binding, skipGlobalError: true })
    },
    onSuccess: (message, intent) => {
      if (!message || !intent.current()) return
      intent.completed()
      toast.success(message)
    },
    onError: (error, intent) => {
      if (!intent.current()) return
      toast.error(error.message || '结算结果待核对，请刷新后查看')
      intent.refresh()
    },
    onSettled: (_data, _error, intent) => {
      if (inFlight.current === intent.page) inFlight.current = null
    },
  })
  function confirm(action: Action) {
    if (!current() || inFlight.current === page) return
    inFlight.current = page
    request.mutate({ ...action, page, current })
  }
  return { owner, scope, allowed, confirm, pending: request.isPending && request.variables?.page === page }
}
