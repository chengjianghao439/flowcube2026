import { useNavigate } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { usePermission } from '@/hooks/usePermission'
import { getWorkspaceListPath } from '@/lib/workspaceListNavigation'
import { resolveRoutePermission, resolveRouteTitle } from '@/router/routeDefinitions'

/** 核对页可以在原权限撤回后访问。列表入口另查当前权限，保留原筛选和待核记录。 */
export function RecoveryListButton({ path }: { path: '/sale' | '/disposals' | '/supplier-refunds' }) {
  const navigate = useNavigate()
  const { can } = usePermission()
  const required = resolveRoutePermission(path)
  const title = resolveRouteTitle(path)
  if (!title || required === undefined || !can(required)) return null
  return (
    <Button type="button" variant="outline" onClick={() => navigate(getWorkspaceListPath(path))}>
      前往{title}
    </Button>
  )
}
