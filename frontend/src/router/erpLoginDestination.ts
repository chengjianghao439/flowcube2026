import type { User } from '@/types'
import { hasPermission } from '@/lib/permissions'
import { isRegisteredErpRoute, resolveRoutePermission, routeRegistry } from './routeDefinitions'
import { normalizeWorkspacePath } from './workspaceRouteMeta'

const ASSISTANT = '/assistant'
const DASHBOARD = '/dashboard'
export const ERP_NO_ACCESS_PATH = '/no-access'

// 小满优先，无小满权限时回退仪表盘，其余沿现有注册顺序（跳过无业务权限门槛的通用偏好页如 /settings，并排除 /new、/new-* 等表单新建页）；对外查询放在ERP业务页面之后。
const isStandaloneEntryPath = (path: string) => !/\/new(?:-[^/]+)?$/.test(path)
const defaultPaths = [
  ASSISTANT,
  DASHBOARD,
  ...routeRegistry
    .filter(route => route.permission !== undefined && isStandaloneEntryPath(route.path) && !route.path.startsWith('/portal/') && route.path !== ASSISTANT && route.path !== DASHBOARD)
    .map(route => route.path),
  ...routeRegistry
    .filter(route => route.permission !== undefined && isStandaloneEntryPath(route.path) && route.path.startsWith('/portal/'))
    .map(route => route.path),
]

/** 登录来源也必须经过当前账号的路由权限，不能先跳入无权页面再由KeepAlive送到403。 */
export function resolveErpLoginDestination(user: Pick<User, 'roleId' | 'permissions'> | null | undefined, requestedPath?: unknown): string {
  const canOpen = (path: string) => {
    const permission = resolveRoutePermission(path)
    return isRegisteredErpRoute(path) && (!permission || hasPermission(user?.permissions, permission, user?.roleId))
  }
  if (typeof requestedPath === 'string' && requestedPath.startsWith('/') && !requestedPath.startsWith('//') && !requestedPath.includes('\\')) {
    const pathname = requestedPath.split(/[?#]/)[0]
    const normalized = normalizeWorkspacePath(pathname)
    if (canOpen(normalized)) return normalized + requestedPath.slice(pathname.length)
  }
  return defaultPaths.find(canOpen) ?? ERP_NO_ACCESS_PATH
}
