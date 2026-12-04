import { create } from 'zustand'

export const DEFAULT_MAINTENANCE_MESSAGE = '系统正在升级维护，预计数分钟内恢复'
const MIN_POLL_SECONDS = 5
const MAX_POLL_SECONDS = 30
const DEFAULT_POLL_SECONDS = 8

function clampRetrySeconds(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return DEFAULT_POLL_SECONDS
  return Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, Math.round(raw)))
}

export interface MaintenanceState {
  active: boolean
  message: string
  retryAfterSeconds: number
  startedAt: number | null
  checking: boolean
  lastCheckedAt: number | null
  enterMaintenance: (opts?: { message?: string; retryAfterSeconds?: number | null }) => void
  setChecking: (checking: boolean) => void
  markChecked: () => void
  clearMaintenance: () => void
}

export const useMaintenanceStore = create<MaintenanceState>((set) => ({
  active: false,
  message: DEFAULT_MAINTENANCE_MESSAGE,
  retryAfterSeconds: DEFAULT_POLL_SECONDS,
  startedAt: null,
  checking: false,
  lastCheckedAt: null,
  enterMaintenance: (opts) => set((state) => ({
    active: true,
    message: opts?.message?.trim() || state.message || DEFAULT_MAINTENANCE_MESSAGE,
    retryAfterSeconds: clampRetrySeconds(opts?.retryAfterSeconds),
    startedAt: state.active && state.startedAt != null ? state.startedAt : Date.now(),
  })),
  setChecking: (checking) => set({ checking }),
  markChecked: () => set({ lastCheckedAt: Date.now() }),
  clearMaintenance: () => set((state) => (
    state.active || state.checking
      ? {
          active: false,
          message: DEFAULT_MAINTENANCE_MESSAGE,
          retryAfterSeconds: DEFAULT_POLL_SECONDS,
          startedAt: null,
          checking: false,
          lastCheckedAt: null,
        }
      : state
  )),
}))
