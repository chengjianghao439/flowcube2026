import { resolveRouteTitle } from '@/router/routeDefinitions'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import { useWorkspaceStore } from '@/store/workspaceStore'

/** 一个标签可同时保护编辑器和弹窗。只传标签标题，不传表单内容或 URL 参数。 */
export function getDirtyTabTitles(): string[] {
  const { tabs } = useWorkspaceStore.getState()
  return Object.keys(useDirtyGuardStore.getState().dirtyTabs).map(key => {
    const title = tabs.find(tab => tab.key === key)?.title
    return (title && !title.startsWith('/') ? title : resolveRouteTitle(key.split(/[?#]/)[0]) || '未保存表单').slice(0, 60)
  })
}

// 整个页面只监听一次。是否放行已经确认的退出由 Electron 主进程判定，网页事件不能解除保护。
let guards = 0

function protectUnload(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = ''
}

export function registerUnloadGuard() {
  if (++guards === 1) window.addEventListener('beforeunload', protectUnload)
  return () => {
    if (--guards === 0) window.removeEventListener('beforeunload', protectUnload)
  }
}
