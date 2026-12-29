import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, Download, X } from 'lucide-react'
import { ScrollableRegion } from '@/components/shared/ScrollableRegion'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DESKTOP_UPDATE_OPEN_EVENT, getElectronBridge } from '@/lib/platform'
import { getDirtyTabTitles } from '@/lib/electronUnloadGate'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'

const UPDATE_LABELS: Record<DesktopUpdateState['stage'], string> = {
  idle: '可手动检查更新',
  checking: '正在检查更新…',
  downloading: '正在下载更新',
  cancelling: '正在取消下载…',
  cancelled: '已取消下载',
  current: '当前已是最新版本',
  ready: '已下载，等待重启',
  installing: '正在验证并启动安装程序…',
  error: '更新未完成',
  unsupported: '此版本无法自动更新',
}

function progressLabel({ percent, received }: DesktopUpdateState) {
  if (percent != null) return `${percent}%`
  return received ? `${(received / 1024 / 1024).toFixed(1)} MB` : '正在连接…'
}

function canCheckUpdate(stage: DesktopUpdateState['stage']): boolean {
  return stage === 'idle' || stage === 'current' || stage === 'cancelled' || stage === 'error'
}

/** 根部订阅让登录页和业务工作区共用主进程的更新状态。 */
export function DesktopUpdateBridge() {
  const [update, setUpdate] = useState<DesktopUpdateState>({ stage: 'idle' })
  const [open, setOpen] = useState(false)
  const [restartPending, setRestartPending] = useState(false)
  const [minimizedNotice, setMinimizedNotice] = useState<string | null>(null)
  const latestUpdate = useRef(update)
  const checking = useRef(false)
  const restarting = useRef(false)
  const cancelling = useRef(false)

  const checkForUpdate = useCallback(async () => {
    if (checking.current || !canCheckUpdate(latestUpdate.current.stage)) return
    checking.current = true
    try {
      await getElectronBridge()?.triggerUpdateCheck?.()
    } catch {
      if (latestUpdate.current.stage === 'checking' || canCheckUpdate(latestUpdate.current.stage)) {
        latestUpdate.current = { stage: 'error', message: '无法检查更新，请稍后重试' }
        setUpdate(latestUpdate.current)
      }
    } finally {
      checking.current = false
    }
  }, [])

  async function cancelDownload() {
    if (cancelling.current || latestUpdate.current.stage !== 'downloading') return
    cancelling.current = true
    try {
      await getElectronBridge()?.cancelUpdateDownload?.()
    } catch {
      toast.error('无法取消下载，请稍后重试')
    } finally {
      cancelling.current = false
    }
  }

  useEffect(() => {
    const bridge = getElectronBridge()
    if (!bridge?.subscribeUpdateState) return
    const unsubscribe = bridge.subscribeUpdateState(state => {
      latestUpdate.current = state
      setUpdate(state)
    })
    const handleOpen = () => {
      setOpen(true)
      void checkForUpdate()
    }
    window.addEventListener(DESKTOP_UPDATE_OPEN_EVENT, handleOpen)
    return () => {
      latestUpdate.current = { stage: 'idle' }
      unsubscribe()
      window.removeEventListener(DESKTOP_UPDATE_OPEN_EVENT, handleOpen)
    }
  }, [checkForUpdate])

  const { stage, version, current, notes, message, percent } = update
  const releaseNotes = stage === 'current' ? '' : notes?.trim()
  const downloading = stage === 'downloading' || stage === 'cancelling'
  const noticeKey = `${downloading ? 'downloading' : stage}:${version ?? ''}`
  const showNotice = downloading || stage === 'ready' || (stage === 'error' && update.showNotice)
  const locked = restartPending || stage === 'installing'
  const canCheck = canCheckUpdate(stage)

  function handleRestart() {
    const restart = getElectronBridge()?.restartToUpdate
    if (!restart || locked || restarting.current || latestUpdate.current.stage !== 'ready') return
    restarting.current = true
    setOpen(true)
    setRestartPending(true)
    const release = () => {
      restarting.current = false
      setRestartPending(false)
    }
    const dirty = useDirtyGuardStore.getState()
    const doRestart = () => {
      // 原生确认异步返回时，旧版本或旧表单的同意不能覆盖当前工作区。
      if (latestUpdate.current.stage !== 'ready' || latestUpdate.current.version !== version
        || dirty.dirtyTabs !== useDirtyGuardStore.getState().dirtyTabs) return release()
      void restart()
        .catch(() => toast.error('无法启动更新，请重新检查'))
        .finally(release)
    }
    const titles = getDirtyTabTitles()
    if (titles.length === 0) {
      doRestart()
      return
    }
    dirty.showConfirm(
      `有 ${titles.length} 个页面包含未保存的单据或表单。确定放弃修改并重启升级吗？\n${titles.join('、')}`,
      doRestart,
      release,
    )
  }

  return (
    <>
      {showNotice && !open && (minimizedNotice === noticeKey ? (
        <Button type="button" variant="outline" size="sm" className="pointer-events-auto bg-popover shadow-md" onClick={() => {
          setMinimizedNotice(null)
          setOpen(true)
        }}><Download aria-hidden="true" />桌面更新</Button>
      ) : (
        <aside aria-label="桌面更新提醒" className="pointer-events-auto flex w-full flex-wrap items-center gap-2 rounded-[var(--desktop-radius-popover,14px)] border bg-popover p-3 text-popover-foreground shadow-[var(--desktop-shadow-lg,var(--shadow-popover))] sm:w-[29rem] sm:gap-x-3 sm:px-4">
          {stage === 'error'
            ? <AlertCircle aria-hidden="true" className="size-4 shrink-0 text-destructive-ink" />
            : <Download aria-hidden="true" className="size-4 shrink-0 text-primary" />}
          <div className="min-w-28 flex-1">
            <p className="text-sm font-medium">{UPDATE_LABELS[stage]}</p>
            <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
              {version ? `v${version}` : '桌面更新'}{downloading && ` · ${progressLabel(update)}`}
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>查看更新</Button>
          {stage === 'ready' && <Button type="button" size="sm" onClick={handleRestart}>重启升级</Button>}
          <Button type="button" variant="ghost" size="icon" className="size-8 rounded-[6px]" aria-label="收起更新提醒" onClick={() => setMinimizedNotice(noticeKey)}>
            <X aria-hidden="true" />
          </Button>
        </aside>
      ))}
      <Dialog open={open} onOpenChange={value => { if (!locked) setOpen(value) }}>
        <DialogContent
          hideClose={locked}
          className={cn('fc-form-dialog fc-update-dialog max-h-[min(32rem,80dvh)]', releaseNotes && 'max-w-3xl')}
        >
          <DialogHeader description={current ? `当前版本 v${current}${version && version !== current && stage !== 'current' ? ` · 更新版本 v${version}` : ''}` : '检查此客户端的可用更新'}>
            <DialogTitle>桌面更新</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body flex flex-col gap-3">
            <p role="status" className="text-sm font-medium">{UPDATE_LABELS[stage]}</p>
            {downloading && (
              <div className="flex items-center gap-3">
                <div role="progressbar" aria-label="下载进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
                  className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                  <div className={percent == null ? 'h-full w-1/3 rounded-full bg-primary motion-safe:animate-pulse' : 'h-full rounded-full bg-primary'}
                    style={percent == null ? undefined : { width: `${percent}%` }} />
                </div>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{progressLabel(update)}</span>
              </div>
            )}
            {/* 新提示从顶部展示，下载进度刷新时保留说明的阅读位置。 */}
            {(message || releaseNotes) && (
              <ScrollableRegion
                key={message}
                label={releaseNotes ? '更新说明' : '更新提示'}
                className={cn('min-h-0 space-y-2 wrap-anywhere text-sm', releaseNotes && 'rounded-md border bg-muted/20 p-3')}
              >
                {message && <p className="text-muted-foreground">{message}</p>}
                {releaseNotes && <p className="whitespace-pre-wrap leading-6">{releaseNotes}</p>}
              </ScrollableRegion>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={locked} onClick={() => setOpen(false)}>{showNotice ? '稍后' : '关闭'}</Button>
            {downloading && (
              <Button type="button" variant="outline" disabled={stage !== 'downloading'} onClick={cancelDownload}>取消下载</Button>
            )}
            {canCheck && <Button type="button" onClick={checkForUpdate}>{stage === 'error' || stage === 'cancelled' ? '重新检查' : '检查更新'}</Button>}
            {stage === 'ready' && <Button type="button" disabled={locked} onClick={handleRestart}>重启升级</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
