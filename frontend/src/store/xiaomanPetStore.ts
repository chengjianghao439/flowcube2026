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

interface XiaomanPetState {
  activeSourceKey: string | null
  orderType: 'sale' | 'purchase' | null
  partyId: number | null
  alerts: OrderHabitAlert[]
  dismissedBySource: Record<string, string[]>
  seenBySource: Record<string, string[]>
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
  orderType: null,
  partyId: null,
  alerts: [],
  dismissedBySource: {},
  seenBySource: {},
  panelOpen: false,
  petEnabled: readPetEnabled(),
  positionResetSeq: 0,
  pendingSessionId: null,
  pendingTaskId: null,

  setSourceAlerts: ({ sourceKey, orderType, partyId, alerts }) => {
    const state = get()
    const seen = new Set(state.seenBySource[sourceKey] || [])
    const dismissed = new Set(state.dismissedBySource[sourceKey] || [])
    const visible = alerts.filter(a => !dismissed.has(petAlertKey(a)))
    const hasBrandNew = visible.some(a => !seen.has(petAlertKey(a)))
    if (visible.length > 0 && hasBrandNew) {
      visible.forEach(a => seen.add(petAlertKey(a)))
    }
    set({
      activeSourceKey: sourceKey,
      orderType,
      partyId,
      alerts,
      seenBySource: { ...state.seenBySource, [sourceKey]: [...seen] },
      panelOpen: (visible.length > 0 && hasBrandNew) ? true : state.panelOpen,
    })
  },

  clearSourceAlerts: (sourceKey) => {
    const state = get()
    if (state.activeSourceKey !== sourceKey) return
    set({
      activeSourceKey: null,
      orderType: null,
      partyId: null,
      alerts: [],
    })
  },

  resetPartyState: (sourceKey) => {
    const state = get()
    const nextDismissed = { ...state.dismissedBySource }
    const nextSeen = { ...state.seenBySource }
    delete nextDismissed[sourceKey]
    delete nextSeen[sourceKey]
    set({ dismissedBySource: nextDismissed, seenBySource: nextSeen })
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
