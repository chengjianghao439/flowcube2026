/**
 * 独立 APK：使用单一 API origin 规则（API_BASE_URL runtime override，否则回退到构建期默认）探测 /api/health。
 */
import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { Capacitor } from '@capacitor/core'
import { API_BASE_STORAGE_KEY } from '@/config/api'
import { getApiClientBaseRevision, subscribeApiClientBaseURL } from '@/api/client'
import { redirectReplaceToLogin, resetSessionForServerSwitch } from '@/lib/authSession'
import {
  applyPdaApiBaseFromStorage,
  checkPdaApiHealth,
  getResolvedPdaApiOrigin,
  isPdaViteLiveHost,
} from '@/lib/pdaRuntime'
import { Button } from '@/components/ui/button'
import PdaViewportFrame from '@/components/pda/PdaViewportFrame'

function initialGatePhase(): 'checking' | 'ok' | 'fail' {
  if (typeof window === 'undefined') return 'ok'
  if (!Capacitor.isNativePlatform() || isPdaViteLiveHost()) return 'ok'
  return 'checking'
}

export default function PdaConnectionGate({ children }: { children: React.ReactNode }) {
  const location = useLocation()
  const onLoginConfig = location.pathname.startsWith('/pda/login')
  const [phase, setPhase] = useState<'checking' | 'ok' | 'fail'>(initialGatePhase)
  const [probeSeq, setProbeSeq] = useState(0)
  const [apiBaseRev, setApiBaseRev] = useState(() => getApiClientBaseRevision())
  const verifiedOnce = useRef(phase === 'ok')
  const lastProbeRef = useRef({ seq: -1, baseRev: apiBaseRev })

  useEffect(() => subscribeApiClientBaseURL(() => setApiBaseRev(getApiClientBaseRevision())), [])

  useEffect(() => {
    if (!Capacitor.isNativePlatform() || isPdaViteLiveHost()) return
    const baseChanged = apiBaseRev !== lastProbeRef.current.baseRev
    if (baseChanged) verifiedOnce.current = false
    // 已通过首次连接探测且未触发手动重试/切换服务器时，不要因为路由从 /pda/login 切到 /pda 卸载整棵页面树
    if (verifiedOnce.current && probeSeq === lastProbeRef.current.seq && !baseChanged) return
    lastProbeRef.current = { seq: probeSeq, baseRev: apiBaseRev }
    let cancelled = false
    setPhase('checking')
    ;(async () => {
      const ok = await checkPdaApiHealth()
      if (cancelled) return
      if (ok) verifiedOnce.current = true
      setPhase(ok ? 'ok' : 'fail')
    })()
    return () => {
      cancelled = true
    }
  }, [onLoginConfig, probeSeq, apiBaseRev])

  if (phase === 'checking' && !onLoginConfig) {
    return (
      <PdaViewportFrame>
        <div
          role="status"
          className="pda-root pda-h-viewport flex w-full flex-col items-center justify-center gap-3 bg-background px-6 text-center text-foreground antialiased sm:h-full"
          style={{
            paddingTop: 'max(1.5rem, var(--pda-padding-top, 0px))',
            paddingBottom: 'max(1.5rem, var(--pda-padding-bottom, 0px))',
          }}
        >
          <svg aria-hidden="true" className="h-8 w-8 motion-safe:animate-spin text-muted-foreground" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <p className="text-sm text-muted-foreground">正在连接服务器…</p>
        </div>
      </PdaViewportFrame>
    )
  }

  if (phase === 'fail' && !onLoginConfig) {
    const hasCustomOrigin = typeof localStorage !== 'undefined' && Boolean(localStorage.getItem(API_BASE_STORAGE_KEY))
    const currentOrigin = getResolvedPdaApiOrigin()
    return (
      <PdaViewportFrame>
        <div
          role="alert"
          className="pda-root pda-h-viewport flex w-full flex-col items-center justify-center gap-4 bg-background px-6 text-center text-foreground antialiased sm:h-full"
          style={{
            paddingTop: 'max(1.5rem, var(--pda-padding-top, 0px))',
            paddingBottom: 'max(1.5rem, var(--pda-padding-bottom, 0px))',
          }}
        >
          <p className="text-base font-medium text-destructive-ink">无法连接服务器</p>
          <p className="text-xs text-muted-foreground max-w-sm [overflow-wrap:anywhere]">
            请确认 PDA 与服务器网络互通、服务器已启动。
            {currentOrigin ? `当前地址：${currentOrigin}` : '未配置有效服务器地址。'}
          </p>
          <div className="flex w-full max-w-xs flex-col gap-2">
            <Button className="px-3 w-full" size="pda" type="button" onClick={() => setProbeSeq(seq => seq + 1)}>
              重试连接
            </Button>
            {hasCustomOrigin && (
              <Button
                className="px-3 w-full"
                variant="outline"
                size="pda"
                type="button"
                onClick={() => {
                  void (async () => {
                    const prevOrigin = getResolvedPdaApiOrigin()
                    try { localStorage.removeItem(API_BASE_STORAGE_KEY) } catch { /* ignore */ }
                    const nextOrigin = getResolvedPdaApiOrigin()
                    if (prevOrigin !== nextOrigin) {
                      await resetSessionForServerSwitch({ redirect: false })
                    }
                    await applyPdaApiBaseFromStorage()
                    if (prevOrigin !== nextOrigin) {
                      redirectReplaceToLogin()
                    }
                    setProbeSeq(seq => seq + 1)
                  })()
                }}
              >
                恢复默认服务器地址并重试
              </Button>
            )}
          </div>
        </div>
      </PdaViewportFrame>
    )
  }

  return <>{children}</>
}
