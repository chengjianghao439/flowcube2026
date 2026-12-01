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

// 初始以 online 起步，首个订阅者挂载时立刻触发一次异步真实探测，避免长达 10s 的离线盲窗。
let globalStatus: NetworkStatus = 'online'
const listeners = new Set<(s: NetworkStatus) => void>()

function setGlobal(s: NetworkStatus) {
  if (s === globalStatus) return
  globalStatus = s
  listeners.forEach(fn => fn(s))
}

async function probe(): Promise<boolean> {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), HEARTBEAT_TIMEOUT)
    // PDA 浏览器 dev（VITE_CAPACITOR 构建但非原生，即 Vite live 跑在浏览器）：心跳强制走相对 /api
    // （Vite 代理到本机后端），不依赖 apiClient.defaults.baseURL——baseURL 一旦被 ERP fallback
    // 改写成绝对地址，探测就会落到代理之外误报断网。真机 APK 无 Vite 代理，仍走 getApiHealthUrl。
    const url = IS_CAPACITOR_PDA && !Capacitor.isNativePlatform()
      ? getRelativeApiHealthUrl()
      : getApiHealthUrl()
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' })
    clearTimeout(timer)
    return res.ok
  } catch {
    return false
  }
}

// 全局心跳（2026-08-21 审计 C 修复）：改为引用计数管理——首个订阅者启动、
// 最后一个退订时清理。旧实现模块级直接 setInterval 永不清除，dev 热更新会叠加
// 多个定时器与监听器。
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let eventHandlersBound = false
let refCount = 0

async function runProbeCycle() {
  if (typeof document !== 'undefined' && document.hidden) return
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    const ok = await probe()
    setGlobal(ok ? 'online' : 'offline')
    return
  }
  const ok = await probe()
  if (ok && globalStatus !== 'online') setGlobal('online')
  if (!ok) setGlobal('offline')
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

  if (!eventHandlersBound) {
    window.addEventListener('online',  async () => {
      const ok = await probe()
      setGlobal(ok ? 'online' : 'offline')
    })
    window.addEventListener('offline', () => setGlobal('offline'))
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', async () => {
        if (document.hidden || refCount <= 0) return
        const ok = await probe()
        setGlobal(ok ? 'online' : 'offline')
      })
    }
    eventHandlersBound = true
  }
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  // 事件监听器保留（绑定一次，模块生命周期内不重复）；interval 才是叠加源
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
