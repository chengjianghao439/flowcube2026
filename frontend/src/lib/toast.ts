/**
 * toast — 全局提示条工具
 *
 * 使用方式：
 *   import { toast } from '@/lib/toast'
 *   toast.success('操作成功')
 *   toast.error('操作失败')
 *   toast.warning('请先选择客户')
 *
 * AppToast 组件挂载时会注册处理函数，
 * 调用早于挂载时不会报错（静默丢弃），
 * AppLayout 挂载后可立即使用。
 */

export type ToastType = 'success' | 'error' | 'warning'

type AddToastFn = (type: ToastType, message: string, duration?: number, scope?: string) => void

let _addFn: AddToastFn | null = null

/** 提示条宿主组件挂载时注册实际的处理函数（ERP 用 AppToast，PDA 用 PdaGlobalFlash） */
export function _registerToastFn(fn: AddToastFn): void {
  _addFn = fn
}

/** 提示条宿主卸载时按引用解绑，避免覆盖新挂载宿主的注册 */
export function _unregisterToastFn(fn: AddToastFn): void {
  if (_addFn === fn) _addFn = null
}

/** 与 AppToast 内逻辑一致：合法时长 1.5s～120s，非法则用各类型默认 */
export function resolveToastDurationMs(type: ToastType, duration?: number): number {
  const fallback = type === 'error' ? 4000 : 3000
  if (duration === undefined) return fallback
  const n = Number(duration)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.max(n, 1500), 120_000)
}

function add(type: ToastType, message: string, duration?: number, scope?: string): void {
  if (!_addFn) {
    // AppToast 未挂载（如在路由守卫层触发），静默忽略
    return
  }
  _addFn(type, message, resolveToastDurationMs(type, duration), scope)
}

export const toast = {
  /** 绿色成功提示，默认 3 秒自动关闭 */
  success: (message: string, duration?: number, scope?: string) => add('success', message, duration, scope),
  /** 红色失败提示，默认 4 秒自动关闭 */
  error:   (message: string, duration?: number, scope?: string) => add('error', message, duration, scope),
  /** 橙色警告提示，默认 3 秒自动关闭 */
  warning: (message: string, duration?: number, scope?: string) => add('warning', message, duration, scope),
}
