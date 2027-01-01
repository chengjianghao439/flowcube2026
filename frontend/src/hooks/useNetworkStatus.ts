/**
 * useNetworkStatus — 网络状态监测 Hook
 *
 * 监听 online/offline 事件 + 定期心跳探测，区分：
 *  - online：有网且服务器可达
 *  - offline：无网或服务器不可达
 */
import { useState, useEffect } from 'react'
import { Capacitor } from '@capacitor/core'
import { getApiHealthUrl, getRelativeApiHealthUrl } from '@/lib/apiOrigin'
import { IS_CAPACITOR_PDA } from '@/lib/platform'

type NetworkStatus = 'online' | 'offline'

const HEARTBEAT_INTERVAL = 10_000  // 10 秒探一次
const HEARTBEAT_TIMEOUT  = 5_000
const RETRY_CONFIRM_DELAY_MS = 1_500 // 仓库 AP 切换单次丢包抗抖动：首次失败后 1.5s 复探确认再判离线

// 初始以 online 起步，首个订阅者挂载时立刻触发一次异步真实探测，避免长达 10s 的离线盲窗。
let globalStatus: NetworkStatus = 'online'

/** 浏览器 online 早于服务端恢复，查询事件要读取心跳的当前结论。 */
export function isServerReachable() {
  return globalStatus === 'online'
}
let consecutiveFailures = 0
let confirmTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<(s: NetworkStatus) => void>()

function clearConfirmTimer() {
  if (confirmTimer) {
    clearTimeout(confirmTimer)
    confirmTimer = null
  }
}

function setGlobal(s: NetworkStatus) {
  if (s === 'online') {
    consecutiveFailures = 0
    clearConfirmTimer()
  }
  if (s === globalStatus) return
  globalStatus = s
  listeners.forEach(fn => fn(s))
}

let activeProbe: AbortController | null = null

function cancelProbe() {
  activeProbe?.abort()
  activeProbe = null
}

async function probe(ctrl: AbortController): Promise<boolean> {
  const timer = setTimeout(() => ctrl.abort(), HEARTBEAT_TIMEOUT)
  // 部分容器的 fetch 可能不立即响应取消。超时仍须结束本轮，允许按时复探。
  let onAbort!: () => void
  const aborted = new Promise<null>(resolve => { onAbort = () => resolve(null) })
  ctrl.signal.addEventListener('abort', onAbort, { once: true })
  try {
    // PDA 浏览器 dev（VITE_CAPACITOR 构建但非原生，即 Vite live 跑在浏览器）：心跳强制走相对 /api
    // （Vite 代理到本机后端），不依赖 apiClient.defaults.baseURL——baseURL 一旦被 ERP fallback
    // 改写成绝对地址，探测就会落到代理之外误报断网。真机 APK 无 Vite 代理，仍走 getApiHealthUrl。
    const url = IS_CAPACITOR_PDA && !Capacitor.isNativePlatform()
      ? getRelativeApiHealthUrl()
      : getApiHealthUrl()
    const res = await Promise.race([fetch(url, { signal: ctrl.signal, cache: 'no-store' }), aborted])
    return !ctrl.signal.aborted && res?.ok === true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    ctrl.signal.removeEventListener('abort', onAbort)
  }
}

// 全局心跳（2026-08-21 审计 C 修复）：改为引用计数管理——首个订阅者启动、
// 最后一个退订时清理。旧实现模块级直接 setInterval 永不清除，dev 热更新会叠加
// 多个定时器与监听器。
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let refCount = 0

async function runProbeCycle(immediate = false): Promise<boolean> {
  if (refCount <= 0) return globalStatus === 'online'
  if (!immediate && (activeProbe || confirmTimer || (typeof document !== 'undefined' && document.hidden))) {
    return globalStatus === 'online'
  }
  clearConfirmTimer()
  cancelProbe()
  const browserOffline = typeof navigator !== 'undefined' && !navigator.onLine
  const ctrl = new AbortController()
  activeProbe = ctrl
  const ok = await probe(ctrl)
  // 断网、重新探测或退出页面后，旧请求即使忽略取消信号也不能改变当前状态。
  if (activeProbe !== ctrl) return globalStatus === 'online'
  activeProbe = null
  if (browserOffline || ok) {
    setGlobal(ok ? 'online' : 'offline')
    return ok
  }
  consecutiveFailures += 1
  // 主动重连或已连续失败 2 次，或本就处于 offline，直接判离线；首次偶发超时先 1.5s 快速复探确认
  if (immediate || globalStatus === 'offline' || consecutiveFailures >= 2) {
    setGlobal('offline')
    return false
  }
  if (!confirmTimer) {
    confirmTimer = setTimeout(() => {
      confirmTimer = null
      void runProbeCycle(true)
    }, RETRY_CONFIRM_DELAY_MS)
  }
  return false
}

/** 供 PdaNetworkBar 离线条「重试连接」按钮主动触发，无需苦等下一个 10s 心跳周期 */
export async function recheckNetworkStatus(): Promise<boolean> {
  return runProbeCycle(true)
}

function onOnline() {
  void runProbeCycle(true)
}

function onOffline() {
  clearConfirmTimer()
  cancelProbe()
  setGlobal('offline')
}

function onVisibilityChange() {
  if (!document.hidden) void runProbeCycle()
}

function startHeartbeat() {
  if (heartbeatTimer) return
  // 首次挂载立即探测，消除长达 10 秒的弱网/断网盲窗（Vitest 环境下不自动发真实 fetch）
  if (import.meta.env.MODE !== 'test') {
    void runProbeCycle()
  }
  heartbeatTimer = setInterval(() => {
    void runProbeCycle()
  }, HEARTBEAT_INTERVAL)

  window.addEventListener('online', onOnline)
  window.addEventListener('offline', onOffline)
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange)
}

function stopHeartbeat() {
  clearConfirmTimer()
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  cancelProbe()
  consecutiveFailures = 0
  window.removeEventListener('online', onOnline)
  window.removeEventListener('offline', onOffline)
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
}

export function useNetworkStatus() {
  const [status, setStatus] = useState<NetworkStatus>(globalStatus)

  useEffect(() => {
    refCount += 1
    startHeartbeat()
    listeners.add(setStatus)
    // 同步首帧渲染与 useEffect 订阅间隙的全局状态变化
    setStatus(globalStatus)
    return () => {
      listeners.delete(setStatus)
      refCount -= 1
      if (refCount <= 0) stopHeartbeat()
    }
  }, [])

  return status
}
