import { useState } from 'react'
import { User, Lock, Eye, EyeOff, LogIn, CircleAlert, Sun, Moon } from 'lucide-react'
import { useLogin } from '@/hooks/useAuth'
import { useThemeStore } from '@/store/themeStore'
import SystemBrand from '@/components/shared/SystemBrand'
import { loadSavedLoginForm } from '@/lib/loginCredentials'

export default function PdaLoginPage() {
  const { mutate: login, isPending, error } = useLogin('/pda')
  const resolvedTheme = useThemeStore(s => s.resolved)
  const toggleLightDark = useThemeStore(s => s.toggleLightDark)

  const [username, setUsername] = useState(() => loadSavedLoginForm().username)
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!username.trim() || !password.trim()) return
    login({ username, password })
  }

  return (
    <div
      className="relative flex min-h-[100dvh] flex-col items-center justify-center bg-background px-4 font-display"
      style={{
        paddingTop: 'max(1.5rem, env(safe-area-inset-top))',
        paddingBottom: 'max(1.5rem, env(safe-area-inset-bottom))',
        paddingLeft: 'max(1rem, env(safe-area-inset-left))',
        paddingRight: 'max(1rem, env(safe-area-inset-right))',
      }}
    >
      <button
        type="button"
        onClick={toggleLightDark}
        aria-label={resolvedTheme === 'dark' ? '切换为浅色模式' : '切换为深色模式'}
        className="absolute inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-95"
        style={{
          top: 'max(0.75rem, env(safe-area-inset-top))',
          right: 'max(1rem, env(safe-area-inset-right))',
        }}
      >
        {resolvedTheme === 'dark' ? <Sun className="h-5 w-5" aria-hidden="true" /> : <Moon className="h-5 w-5" aria-hidden="true" />}
      </button>

      {/* Logo */}
      <div className="mb-8 flex flex-col items-center gap-2.5">
        <SystemBrand boxClassName="h-14 w-14 rounded-2xl shadow-lg shadow-primary/20" />
        <SystemBrand variant="wordmark" wordmarkClassName="h-6" />
        <p className="text-sm text-muted-foreground">仓库作业终端</p>
      </div>

      {/* Card */}
      <div className="w-full max-w-sm rounded-3xl border border-border bg-card p-6 shadow-sm">

        <h1 className="mb-6 text-center text-xl font-bold text-foreground">操作员登录</h1>

        {/* 错误提示 */}
        {/* 浅色卡片上必须用浅色主题配色：此前是给深色背景准备的 red-950/40 + red-400，
            在白底上几乎看不清（2026-09-17 验收 ISSUE-004）。 */}
        {error && (
          <div
            role="alert"
            className="mb-5 flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm font-medium text-destructive-ink"
          >
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            {error.message || '登录失败，请检查账号和密码'}
          </div>
        )}

        <form className="space-y-5" onSubmit={handleSubmit} noValidate>
          {/* 账号 */}
          <div>
            <label className="mb-1.5 block text-sm font-medium text-foreground" htmlFor="pda-username">
              登录账号
            </label>
            <div className="relative">
              <User className="absolute left-3.5 top-1/2 -translate-y-1/2 size-5 text-muted-foreground" aria-hidden="true" />
              <input
                id="pda-username"
                type="text"
                placeholder="请输入账号"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                disabled={isPending}
                className="w-full rounded-xl border border-input bg-background py-3 pl-10 pr-4 text-foreground outline-none placeholder:text-muted-foreground transition-all motion-reduce:transition-none focus:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              />
            </div>
          </div>

          {/* 密码 */}
          <div>
            <label className="mb-1.5 block text-sm font-medium text-foreground" htmlFor="pda-password">
              登录密码
            </label>
            <div className="relative">
              <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 size-5 text-muted-foreground" aria-hidden="true" />
              <input
                id="pda-password"
                type={showPassword ? 'text' : 'password'}
                placeholder="请输入密码"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={isPending}
                className="w-full rounded-xl border border-input bg-background py-3 pl-10 pr-12 text-foreground outline-none placeholder:text-muted-foreground transition-all motion-reduce:transition-none focus:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              />
              <button
                type="button"
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                aria-pressed={showPassword}
                className="absolute right-1 top-1/2 flex min-h-11 min-w-11 -translate-y-1/2 items-center justify-center rounded-lg text-muted-foreground transition-colors motion-reduce:transition-none hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setShowPassword((v) => !v)}
              >
                {showPassword ? <EyeOff className="size-5" aria-hidden="true" /> : <Eye className="size-5" aria-hidden="true" />}
              </button>
            </div>
          </div>

          <p className="text-xs leading-snug text-muted-foreground">
            仅在本机记住账号，不保存密码；退出后需重新登录。
          </p>

          {/* 提交 */}
          <button
            type="submit"
            disabled={isPending || !username.trim() || !password.trim()}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary py-3.5 font-bold text-primary-foreground shadow-lg shadow-primary/20 transition-all motion-reduce:transition-none hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 motion-safe:active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isPending ? (
              <>
                <svg className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                <span>登录中…</span>
              </>
            ) : (
              <>
                <LogIn className="size-[18px]" aria-hidden="true" />
                <span>进入作业终端</span>
              </>
            )}
          </button>

        </form>
      </div>
    </div>
  )
}
