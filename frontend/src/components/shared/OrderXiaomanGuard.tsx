import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { checkOrderHabitsApi, type OrderHabitCheckItemInput } from '@/api/assistant'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useXiaomanPetStore } from '@/store/xiaomanPetStore'

export interface OrderXiaomanGuardProps {
  orderType: 'sale' | 'purchase'
  partyId?: number | string | null
  warehouseId?: number | string | null
  carrier?: string | null
  items: OrderHabitCheckItemInput[]
  enabled?: boolean
}

/**
 * 人工做单实时巡检桥接器（无界面占位）：
 * - 监听销售单/采购单当前客户/供应商、仓库、承运商与明细行，450ms 防抖静默调用 POST /api/assistant/order-check；
 * - 将巡检发现同步到全局桌面小满伴侣（XiaomanDesktopPet），展开时显示状态和只读引用，不插入表单或破坏表格布局；
 * - 切换工作区标签或组件卸载时自动清理本标签的提醒。
 */
export function OrderXiaomanGuard({
  orderType,
  partyId,
  warehouseId,
  carrier,
  items,
  enabled = true,
}: OrderXiaomanGuardProps) {
  const { can } = usePermission()
  const tabPath = useContext(TabPathContext)
  const isTabActive = useActiveWorkspaceTab()
  const hasAssistantPerm = can(PERMISSIONS.ASSISTANT_USE)
  const sourceKey = `${orderType}:${tabPath || 'default'}`

  const setSourceAlerts = useXiaomanPetStore(s => s.setSourceAlerts)
  const clearSourceAlerts = useXiaomanPetStore(s => s.clearSourceAlerts)
  const resetPartyState = useXiaomanPetStore(s => s.resetPartyState)

  const numericPartyId = Number(partyId) > 0 ? Number(partyId) : null
  const numericWarehouseId = Number(warehouseId) > 0 ? Number(warehouseId) : null
  const trimmedCarrier = String(carrier || '').trim()

  const normalizedItems = useMemo(
    () => items
      .filter(it => Number(it.productId) > 0)
      .map(it => ({
        productId: Number(it.productId),
        productName: String(it.productName || ''),
        kind: it.kind,
        unit: it.unit,
        entryUnit: it.entryUnit,
        conversionRate: it.conversionRate,
        quantity: it.quantity === '' || it.quantity == null ? null : Number(it.quantity),
        unitPrice: it.unitPrice === '' || it.unitPrice == null ? null : Number(it.unitPrice),
        ...(Number(it.warehouseId) > 0 ? { warehouseId: Number(it.warehouseId) } : {}),
      })),
    [items],
  )

  const requestPayload = useMemo(() => {
    if (!enabled || !isTabActive || !hasAssistantPerm) return null
    if (!numericPartyId && normalizedItems.length === 0) return null
    return {
      orderType,
      partyId: numericPartyId,
      warehouseId: numericWarehouseId,
      carrier: trimmedCarrier || undefined,
      items: normalizedItems,
    }
  }, [enabled, isTabActive, hasAssistantPerm, orderType, numericPartyId, numericWarehouseId, trimmedCarrier, normalizedItems])

  const payloadKey = useMemo(() => (requestPayload ? JSON.stringify(requestPayload) : ''), [requestPayload])
  const [retry, setRetry] = useState(0)
  const lastPartyRef = useRef<number | null>(numericPartyId)

  useEffect(() => {
    if (lastPartyRef.current !== numericPartyId) {
      lastPartyRef.current = numericPartyId
      resetPartyState(sourceKey)
    }
  }, [numericPartyId, resetPartyState, sourceKey])

  useEffect(() => {
    if (!isTabActive) {
      clearSourceAlerts(sourceKey)
      return
    }
    if (!payloadKey || !requestPayload) {
      setSourceAlerts({ sourceKey, orderType, partyId: numericPartyId, alerts: [] })
      return
    }
    const source = { sourceKey, orderType, partyId: numericPartyId }
    const details = {
      warehouseId: numericWarehouseId,
      lines: requestPayload.items.map((it, i) => ({
        line: i + 1, productId: it.productId, productName: it.productName.slice(0, 48),
        quantity: it.quantity, unit: String(it.entryUnit || it.unit || '').slice(0, 12),
        warehouseId: it.warehouseId,
      })),
      retry: () => setRetry(value => value + 1),
    }
    setSourceAlerts({ ...source, alerts: [], inspection: { ...details, status: 'checking' } })
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void checkOrderHabitsApi(requestPayload, controller.signal)
        .then(res => {
          if (controller.signal.aborted) return
          if (!Array.isArray(res?.alerts)) throw new Error('未取得巡检结果')
          setSourceAlerts({ ...source, alerts: res.alerts, inspection: { ...details, status: res.inspectionStatus ?? 'checked' } })
        })
        .catch(() => {
          if (!controller.signal.aborted) setSourceAlerts({ ...source, alerts: [], inspection: { ...details, status: 'failed' } })
        })
    }, 450)
    // payloadKey 已包含完整请求及仓库。直接依赖 requestPayload 的引用，会在父表单重建同值明细时反复取消巡检并重置防抖。
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [retry, isTabActive, payloadKey, sourceKey, orderType, numericPartyId, setSourceAlerts, clearSourceAlerts]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    clearSourceAlerts(sourceKey)
  }, [clearSourceAlerts, sourceKey])

  return null
}
