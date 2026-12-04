import { LockKeyhole } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { performSessionLogout } from '@/lib/authSession'

export default function NoAccessPage() {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-background p-6">
      <section className="w-full max-w-lg rounded-xl border border-border bg-card p-8 text-center shadow-sm" aria-labelledby="no-access-title">
        <div className="mb-6 flex justify-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-xl bg-muted">
            <LockKeyhole className="h-7 w-7 text-muted-foreground" aria-hidden="true" />
          </div>
        </div>
        <h1 id="no-access-title" className="mb-3 text-xl font-semibold leading-8 text-foreground">
          当前账号没有可用页面，请联系管理员分配权限
        </h1>
        <p className="mb-8 text-sm leading-6 text-muted-foreground">
          权限开通后请重新登录系统以加载对应功能菜单。
        </p>
        <Button type="button" onClick={performSessionLogout}>退出登录</Button>
      </section>
    </main>
  )
}
