/**
 * PDA 路由过渡方向计算工具
 * 与 PdaPageTransition 拆分，保证组件文件仅导出 React 组件（兼容 Vite Fast Refresh）。
 */
export type PdaTransitionDirection = 'none' | 'forward' | 'back' | 'fade'
export type PdaNavigationAction = 'POP' | 'PUSH' | 'REPLACE'

export interface PdaRouteLocationLike {
  pathname: string
  search?: string
  state?: unknown
}

function readLocationState(state: unknown): { from?: string; pdaTransition?: PdaTransitionDirection } {
  if (!state || typeof state !== 'object') return {}
  const record = state as Record<string, unknown>
  const from = typeof record.from === 'string' ? record.from : undefined
  const raw = record.pdaTransition
  const pdaTransition =
    raw === 'forward' || raw === 'back' || raw === 'fade' || raw === 'none'
      ? raw
      : undefined
  return { from, pdaTransition }
}

/** 计算 PDA 路由层级深度，用于自动判断前进/返回过渡方向。 */
export function getPdaRouteDepth(pathname: string, search = '', state?: unknown): number {
  const normalized = pathname.replace(/\/+$/, '') || '/'
  if (normalized === '/pda/login') return 0
  if (normalized === '/pda') return 1

  if (normalized === '/pda/bind') {
    const fromQuery = new URLSearchParams(search).get('from')
    const fromState = readLocationState(state).from
    if (fromQuery === 'settings' || fromState === '/pda/settings') {
      return 3
    }
    return 2
  }

  if (!normalized.startsWith('/pda/')) return 1
  const segments = normalized.slice('/pda/'.length).split('/').filter(Boolean)
  if (segments.length <= 1) return 2
  return 3
}

/** 结合显式状态、导航动作（POP/PUSH/REPLACE）与路由深度决定过渡方向。 */
export function resolvePdaTransitionDirection(
  prev: PdaRouteLocationLike,
  next: PdaRouteLocationLike,
  navigationType: PdaNavigationAction,
): PdaTransitionDirection {
  const explicit = readLocationState(next.state).pdaTransition
  if (explicit) return explicit

  const prevDepth = getPdaRouteDepth(prev.pathname, prev.search, prev.state)
  const nextDepth = getPdaRouteDepth(next.pathname, next.search, next.state)

  if (navigationType === 'POP') {
    if (prevDepth === 0 && nextDepth > 0) return 'forward'
    return 'back'
  }

  if (nextDepth < prevDepth) return 'back'
  if (nextDepth > prevDepth) return 'forward'
  return navigationType === 'REPLACE' ? 'fade' : 'forward'
}
