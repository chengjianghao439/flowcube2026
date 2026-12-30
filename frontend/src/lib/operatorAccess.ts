import { useAuthStore } from '@/store/authStore'
import type { User } from '@/types'

const access = (user: User | null) => JSON.stringify([
  user?.id, user?.roleId, user?.roleCode, Array.isArray(user?.permissions) ? [...user.permissions].sort() : null,
])

let revision = 0
let subscribed = false

/** 同一登录内改权后又恢复，旧页面和在途请求也不能沿用原权限。续票及展示名变化不换代。 */
export function getOperatorAccessRevision() {
  if (!subscribed) {
    useAuthStore.subscribe((next, prev) => {
      if (next.user !== prev.user && access(next.user) !== access(prev.user)) revision++
    })
    subscribed = true
  }
  return revision
}
