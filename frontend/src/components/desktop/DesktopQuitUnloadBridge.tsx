import { useLayoutEffect } from 'react'
import { getElectronBridge } from '@/lib/platform'
import { getDirtyTabTitles } from '@/lib/electronUnloadGate'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import { useWorkspaceStore } from '@/store/workspaceStore'

/** 在主进程弹原生对话框前同步标签，关闭时不等待页面执行脚本。 */
export function DesktopQuitUnloadBridge() {
  useLayoutEffect(() => {
    const publish = getElectronBridge()?.setDirtyTabTitles
    if (!publish) return
    let previous: string[] | undefined
    const sync = () => {
      const titles = getDirtyTabTitles()
      if (previous?.length === titles.length && titles.every((title, i) => previous?.[i] === title)) return
      previous = titles
      publish(titles)
    }
    sync()
    const unsubscribeDirty = useDirtyGuardStore.subscribe(sync)
    const unsubscribeWorkspace = useWorkspaceStore.subscribe((state, prev) => {
      if (state.tabs !== prev.tabs && previous?.length) sync()
    })
    return () => {
      unsubscribeDirty()
      unsubscribeWorkspace()
      publish([])
    }
  }, [])
  return null
}
