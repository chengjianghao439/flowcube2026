/**
 * Electron 打包：已配置 API 根地址时启动先探测 /api/health；
 * 失败则阻断进入业务页，登录页始终可访问。
 */
import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { getRecentOriginProbe, probeErpApiOrigin } from '@/config/api'
import { getStoredApiOrigin } from '@/lib/apiOrigin'
import { isElectronRuntime } from '@/lib/platform'
import { Button } from '@/components/ui/button'

type Phase = 'ok' | 'checking' | 'fail'

function initialPhase(): Phase {
  if (!isElectronRuntime() || import.meta.env.DEV) return 'ok'
  const origin = getStoredApiOrigin()
  if (!origin) return 'fail'
  const recent = getRecentOriginProbe(origin)
  if (recent !== null) return recent ? 'ok' : 'fail'
  return 'checking'
}

export default function ErpDesktopConnectionGate({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate()
  const location = useLocation()
  const [phase, setPhase] = useState<Phase>(initialPhase)
  const onLogin = location.pathname === '/login'
  const wasOnLogin = useRef(onLogin)
  const retry = useRef<(() => void) | null>(null)
  const origin = getStoredApiOrigin()

  useEffect(() => {
    if (!isElectronRuntime() || import.meta.env.DEV) return
    if (!origin) { setPhase('fail'); return }
    let cancelled = false
    let checking = false
    let onlineDuringCheck = false
    const check = async () => {
      checking = true
      setPhase('checking')
      do {
        onlineDuringCheck = false
        const ok = await probeErpApiOrigin(origin)
        if (cancelled) return
        if (ok) {
          retry.current = null
          window.removeEventListener('online', reconnect)
          setPhase('ok')
          return
        }
        // 网络可能在旧请求超时前已恢复。合并同一次检查期间的重复通知。
      } while (onlineDuringCheck)
      checking = false
      setPhase('fail')
    }
    function reconnect() {
      if (checking) onlineDuringCheck = true
      else void check()
    }
    const recent = getRecentOriginProbe(origin)
    if (recent !== true) {
      retry.current = reconnect
      window.addEventListener('online', reconnect)
    }
    if (recent !== null) setPhase(recent ? 'ok' : 'fail')
    else void check()
    return () => {
      cancelled = true
      retry.current = null
      window.removeEventListener('online', reconnect)
    }
    // 内部路由切换不重建工作区，避免未保存的输入丢失。
  }, [origin])

  useEffect(() => {
    // 服务器可能在本机始终在线时恢复。登录成功返回工作区时，补查仍未通过的连接。
    if (wasOnLogin.current && !onLogin) retry.current?.()
    wasOnLogin.current = onLogin
  }, [onLogin])

  if (!isElectronRuntime() || import.meta.env.DEV) return <>{children}</>

  if (origin && phase === 'checking' && !onLogin) {
    return (
      <div role="status" className="flex h-[100dvh] flex-col items-center justify-center gap-3 bg-background px-6 text-center">
        <svg aria-hidden="true" className="h-8 w-8 motion-safe:animate-spin text-muted-foreground" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
        <p className="text-sm text-muted-foreground">正在连接服务器…</p>
      </div>
    )
  }

  if (phase === 'fail' && !onLogin) {
    return (
      <div role="alert" className="mx-auto flex min-h-[100dvh] max-w-xl flex-col items-center justify-center gap-5 bg-background px-8 text-center">
        <h1 className="text-xl font-semibold text-foreground">
          {origin ? '无法连接服务器，请检查地址与网络' : '安装包未配置服务器地址'}
        </h1>
        {origin ? (
          <p className="max-w-md break-all font-mono text-xs text-muted-foreground">
            正在连接：<span className="text-foreground">{origin}</span>
          </p>
        ) : null}
        <p className="max-w-md text-sm leading-6 text-muted-foreground">
          {origin
            ? '请确认后端已启动、服务器网络可达；若长期无法连接，请联系管理员。'
            : '当前安装包缺少服务器地址，请联系管理员处理。'}
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" variant="default" onClick={() => navigate('/login', { replace: true })}>
            前往登录页
          </Button>
          {origin ? (
            <Button type="button" variant="outline" onClick={() => retry.current?.()}>
              重试
            </Button>
          ) : null}
        </div>
      </div>
    )
  }

  return <>{children}</>
}
