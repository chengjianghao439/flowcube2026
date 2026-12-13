import { useMutation } from '@tanstack/react-query'
import { matchPath, useLocation, useNavigate } from 'react-router-dom'
import { loginApi, type LoginParams } from '@/api/auth'
import { useAuthStore } from '@/store/authStore'
import { persistErpApiBaseAfterLogin } from '@/config/api'
import { applyErpApiBaseFromStorage } from '@/lib/apiOrigin'
import { IS_CAPACITOR_PDA } from '@/lib/platform'
import { persistLoginSuccess } from '@/lib/loginCredentials'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { clearDeviceSession } from '@/lib/pdaDeviceBinding'
import { syncPdaLabelPrinterBinding } from '@/lib/pdaRuntime'
import { ensureDeviceSession } from '@/api/pda-session'
import { resolveErpLoginDestination } from '@/router/erpLoginDestination'
import { getHashRouterWindowLocation } from '@/router/hashLocation'

export type LoginMutationVars = LoginParams

export function useLogin(redirectTo?: string) {
  const login = useAuthStore(s => s.login)
  const navigate = useNavigate()
  const isPdaLogin = !!matchPath('/pda/login', useLocation().pathname) || IS_CAPACITOR_PDA

  return useMutation({
    mutationFn: ({ username, password }: LoginMutationVars) =>
      isPdaLogin
        ? loginApi({ username, password }, { headers: { 'X-Client': 'pda' } })
        : loginApi({ username, password }),
    onSuccess: async (data, variables) => {
      persistErpApiBaseAfterLogin()
      // 【PDA baseURL 覆盖 bug 2026-08-28】applyErpApiBaseFromStorage 只适用于
      // ERP/桌面（file:// 或浏览器同源），不适用独立 PDA——Capacitor WebView 的
      // origin 是 https://localhost，getEffectiveApiOrigin() 返回 null 时它会把
      // apiClient.baseURL 重置回相对 /api，导致登录后所有 axios 请求发到
      // localhost/api（真机无服务）而失败：登录能通（baseURL 尚为生产）、
      // ensureDeviceSession/todo-counts 全挂——呈现为「扫码后密钥失效」。
      // PDA 的 API 基址由 pdaRuntime 统一管理（boot 时 applyPdaApiBaseFromStorage
      // 已设好绝对地址），登录后不得再覆盖。
      if (!IS_CAPACITOR_PDA) {
        applyErpApiBaseFromStorage()
      }
      useWorkspaceStore.getState().closeAll()
      // login() 会立即放行工作台。先同步清掉上次作业上下文，原生存储按队列先删旧票、再存新票。
      if (isPdaLogin) void clearDeviceSession({ resetKnownWarehouse: true })
      // refreshToken（2026-08-21 权衡修复）：access 2h 过期后自动换新
      login(data.token, data.refreshToken ?? null, data.user)
      const sessionGeneration = useAuthStore.getState().sessionGeneration
      // PDA 端先换取当前仓库的设备票据，再同步该仓库下的标签打印机绑定，避免无票据时命中错误仓库打印机
      const deviceSession = isPdaLogin ? await ensureDeviceSession().catch(() => null) : null
      if (useAuthStore.getState().sessionGeneration !== sessionGeneration) return
      if (!isPdaLogin || deviceSession?.warehouseId) {
        await syncPdaLabelPrinterBinding().catch(() => null)
      }
      if (useAuthStore.getState().sessionGeneration !== sessionGeneration) return
      persistLoginSuccess(variables.username)
      const destination = isPdaLogin
        ? redirectTo || '/pda'
        : resolveErpLoginDestination(useAuthStore.getState().user, redirectTo)
      // PdaGuestRoute 在 login() 后已自动切到 /pda；若操作员在异步同步完成前已点入具体作业页，不要强行拉回首页
      if (isPdaLogin) {
        const currentPath = getHashRouterWindowLocation().pathname
        if (currentPath !== '/pda/login' && currentPath !== '/pda' && currentPath !== '/pda/') return
      }
      navigate(destination, { replace: true })
    },
  })
}

