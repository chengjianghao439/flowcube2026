import { useNavigate } from 'react-router-dom'
import { ShieldOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useAuthStore } from '@/store/authStore'
import { resolveErpLoginDestination } from '@/router/erpLoginDestination'

export default function ForbiddenPage() {
  const navigate = useNavigate()
  const user = useAuthStore(s => s.user)
  const returnPath = resolveErpLoginDestination(user, '/dashboard')

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-background p-6">
      <div className="w-full max-w-lg rounded-xl border border-border bg-card p-8 text-center shadow-sm">
        <div className="mb-6 flex justify-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-xl bg-warning/10">
            <ShieldOff className="h-7 w-7 text-warning-ink" aria-hidden="true" />
          </div>
        </div>

        <p className="mb-2 text-xs font-medium tracking-wider text-muted-foreground">403</p>
        <h1 className="mb-3 text-xl font-semibold text-foreground">无访问权限</h1>
        <p className="mb-8 text-sm leading-6 text-muted-foreground">
          你没有访问这个页面的权限，<br />
          请联系管理员开通。
        </p>

        <div className="flex justify-center gap-3">
          <Button type="button" onClick={() => navigate(returnPath)}>
            {returnPath === '/dashboard' ? '回到仪表盘' : '返回可用页面'}
          </Button>
        </div>
      </div>
    </main>
  )
}
