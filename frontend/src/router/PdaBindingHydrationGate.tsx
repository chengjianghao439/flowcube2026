import { useEffect, useState } from 'react'
import { Outlet } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { initDeviceBinding, retryInitDeviceBinding } from '@/lib/pdaDeviceBinding'

/** ERP 直达 PDA 路由时也必须先水合设备缓存；独立 PDA 启动已水合时这里直接复用。 */
export default function PdaBindingHydrationGate() {
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setStatus('loading')
    const run = attempt === 0 ? initDeviceBinding : retryInitDeviceBinding
    void run().then(ok => { if (active) setStatus(ok ? 'ready' : 'failed') })
    return () => { active = false }
  }, [attempt])
  if (status === 'loading') return <div role="status" className="flex min-h-dvh items-center justify-center bg-background text-sm text-muted-foreground">正在加载设备信息…</div>
  if (status === 'failed') return <div role="alert" className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-background p-6 text-center text-sm text-foreground">
    <p>设备信息加载失败，请重试加载或重新绑定设备。</p>
    <div className="flex gap-2">
      <Button type="button" variant="outline" className="min-h-11" onClick={() => setAttempt(n => n + 1)}>重试加载</Button>
      <Button type="button" className="min-h-11" onClick={() => setStatus('ready')}>继续重新绑定</Button>
    </div>
  </div>
  return <Outlet />
}
