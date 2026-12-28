import { useContext, useEffect, useMemo, useRef } from 'react'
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
 * - 将巡检发现同步到全局桌面小满伴侣（XiaomanDesktopPet），由桌宠自动弹出提醒，不插入表单或破坏表格布局；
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
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void checkOrderHabitsApi(requestPayload, controller.signal)
        .then(res => {
          if (controller.signal.aborted) return
          const next = Array.isArray(res?.alerts) ? res.alerts : []
          setSourceAlerts({ sourceKey, orderType, partyId: numericPartyId, alerts: next })
        })
        .catch(() => {
          // 辅助巡检异常时静默，不打断做单
        })
    }, 450)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [isTabActive, payloadKey, sourceKey, orderType, numericPartyId, setSourceAlerts, clearSourceAlerts]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    clearSourceAlerts(sourceKey)
  }, [clearSourceAlerts, sourceKey])

  return null
}
