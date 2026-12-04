import type { ErrorInfo } from 'react'
import apiClient from '@/api/client'
import { useAuthStore } from '@/store/authStore'

const SENTRY_DSN = (import.meta.env.VITE_SENTRY_DSN as string | undefined) || ''
const SENTRY_ENABLED = SENTRY_DSN.length > 0

export interface RenderErrorContext {
  boundary: 'global' | 'tab' | 'pda'
  label?: string
}

/**
 * 统一的 React 渲染错误遥测上报（供 Global / Tab / PDA 三层错误边界共用）：
 * 1) 配置 VITE_SENTRY_DSN 时按需动态加载 @sentry/react（避免未启用时把 Sentry 打入首屏包）；
 * 2) 未配置 Sentry 时，在已登录状态下 fire-and-forget 上报至 /api/system/error-report → Loki。
 */
export function reportReactRenderError(
  error: Error,
  info: ErrorInfo | null | undefined,
  ctx: RenderErrorContext,
): void {
  if (SENTRY_ENABLED) {
    void import('@/lib/sentrySdk')
      .then((Sentry) => {
        Sentry.withScope((scope) => {
          scope.setTag('component_error', 'true')
          scope.setTag('error_boundary', ctx.boundary)
          if (ctx.label) scope.setTag('error_label', ctx.label)
          scope.setContext('react', { componentStack: info?.componentStack || '' })
          Sentry.captureException(error)
        })
      })
      .catch(() => { /* 忽略上报异常，绝不影响错误边界恢复 UI */ })
    return
  }

  try {
    // 登录前保留 console / Sentry，不把后台日志写入开放为匿名入口
    if (!useAuthStore.getState().token) return
    const rawMessage = error?.message || 'unknown'
    const message = ctx.boundary === 'global'
      ? rawMessage
      : `${ctx.label ? `[${ctx.boundary}:${ctx.label}] ` : `[${ctx.boundary}] `}${rawMessage}`.slice(0, 500)
    void apiClient.post('/system/error-report', {
      message,
      stack: error?.stack || '',
      componentStack: info?.componentStack || '',
      url: typeof window !== 'undefined' ? window.location.href : '',
    }, { skipGlobalError: true }).catch(() => { /* 忽略上报失败 */ })
  } catch { /* 忽略 */ }
}
