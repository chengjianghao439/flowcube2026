import { create } from 'zustand'
import type { OrderHabitAlert } from '@/api/assistant'

const PET_ENABLED_STORAGE_KEY = 'flowcube:xiaoman-pet-enabled'
export const XIAOMAN_PET_POS_STORAGE_KEY = 'xiaoman_pet_pos_v1'
const LEGACY_PET_POS_STORAGE_KEY = 'flowcube:xiaoman-pet-pos-v1'

function readPetEnabled(): boolean {
  if (typeof window === 'undefined') return true
  try {
    const raw = window.localStorage.getItem(PET_ENABLED_STORAGE_KEY)
    return raw === '0' ? false : true
  } catch {
    return true
  }
}

export function petAlertKey(alert: OrderHabitAlert): string {
  return `${alert.code}:${alert.productId ?? ''}:${alert.lineIndex ?? ''}:${alert.noteId ?? ''}:${alert.detail}`
}

export interface OrderInspection {
  status: 'checking' | 'checked' | 'failed' | 'limited'
  warehouseId: number | null
  lines: { line: number; productId: number; productName: string; quantity: number | null; unit: string; warehouseId?: number }[]
  retry: () => void
}

interface XiaomanPetState {
  inspection: OrderInspection | null
  activeSourceKey: string | null
  orderType: 'sale' | 'purchase' | null
  partyId: number | null
  alerts: OrderHabitAlert[]
  dismissedBySource: Record<string, string[]>
  panelOpen: boolean
  petEnabled: boolean
  positionResetSeq: number
  pendingSessionId: string | null
  pendingTaskId: string | null
  setSourceAlerts: (params: {
    sourceKey: string
    orderType: 'sale' | 'purchase'
    partyId: number | null
    alerts: OrderHabitAlert[]
    inspection?: OrderInspection
  }) => void
  clearSourceAlerts: (sourceKey: string) => void
  resetPartyState: (sourceKey: string) => void
  dismissAlert: (alert: OrderHabitAlert) => void
  dismissAllAlerts: () => void
  setPanelOpen: (open: boolean) => void
  togglePanel: () => void
  setPetEnabled: (enabled: boolean) => void
  resetPetPosition: () => void
  setPendingSessionId: (sessionId: string | null) => void
  consumePendingSessionId: () => string | null
  setPendingTaskId: (taskId: string | null) => void
  consumePendingTaskId: () => string | null
}

export const useXiaomanPetStore = create<XiaomanPetState>((set, get) => ({
  activeSourceKey: null,
  inspection: null,
  orderType: null,
  partyId: null,
  alerts: [],
  dismissedBySource: {},
  panelOpen: false,
  petEnabled: readPetEnabled(),
  positionResetSeq: 0,
  pendingSessionId: null,
  pendingTaskId: null,

  setSourceAlerts: ({ sourceKey, orderType, partyId, alerts, inspection }) => {
    // 巡检可能在员工输入时返回。只更新当前单据的提醒，由用户主动展开聊天。
    set({ activeSourceKey: sourceKey, orderType, partyId, alerts, inspection: inspection ?? null })
  },

  clearSourceAlerts: (sourceKey) => {
    const state = get()
    if (state.activeSourceKey !== sourceKey) return
    set({
      activeSourceKey: null,
      inspection: null,
      orderType: null,
      partyId: null,
      alerts: [],
    })
  },

  resetPartyState: (sourceKey) => {
    const state = get()
    const nextDismissed = { ...state.dismissedBySource }
    delete nextDismissed[sourceKey]
    set({ dismissedBySource: nextDismissed })
  },

  dismissAlert: (alert) => {
    const state = get()
    const sourceKey = state.activeSourceKey
    if (!sourceKey) return
    const key = petAlertKey(alert)
    const prev = state.dismissedBySource[sourceKey] || []
    if (prev.includes(key)) return
    set({
      dismissedBySource: { ...state.dismissedBySource, [sourceKey]: [...prev, key] },
    })
  },

  dismissAllAlerts: () => {
    const state = get()
    const sourceKey = state.activeSourceKey
    if (!sourceKey) return
    const allKeys = new Set([
      ...(state.dismissedBySource[sourceKey] || []),
      ...state.alerts.map(petAlertKey),
    ])
    set({
      dismissedBySource: { ...state.dismissedBySource, [sourceKey]: [...allKeys] },
    })
  },

  setPanelOpen: (open) => set({ panelOpen: open }),
  togglePanel: () => set(s => ({ panelOpen: !s.panelOpen })),
  setPetEnabled: (enabled) => {
    try {
      window.localStorage.setItem(PET_ENABLED_STORAGE_KEY, enabled ? '1' : '0')
    } catch { /* ignore */ }
    set(s => ({ petEnabled: enabled, panelOpen: enabled ? s.panelOpen : false }))
  },
  resetPetPosition: () => {
    try {
      window.localStorage.removeItem(XIAOMAN_PET_POS_STORAGE_KEY)
      window.localStorage.removeItem(LEGACY_PET_POS_STORAGE_KEY)
    } catch { /* ignore */ }
    set(s => ({ positionResetSeq: s.positionResetSeq + 1 }))
  },
  setPendingSessionId: (sessionId) => set({ pendingSessionId: sessionId }),
  consumePendingSessionId: () => {
    const id = get().pendingSessionId
    if (id) set({ pendingSessionId: null })
    return id
  },
  setPendingTaskId: (taskId) => set({ pendingTaskId: taskId }),
  consumePendingTaskId: () => {
    const id = get().pendingTaskId
    if (id) set({ pendingTaskId: null })
    return id
  },
}))
