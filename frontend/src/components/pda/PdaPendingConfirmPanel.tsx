import { CircleCheck, ClipboardList, RefreshCw, ShieldAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from './PdaEmptyState'
import PdaHeader, { PdaRefreshButton } from './PdaHeader'
import PdaNewBarcodeConfirmCard, { PdaNewBarcodeConfirmBottomBar } from './PdaNewBarcodeConfirmCard'
import type { PendingConfirmList } from '@/hooks/usePendingConfirmContainers'
import { useNewBarcodeConfirm } from '@/hooks/useNewBarcodeConfirm'

interface Props {
  pending: PendingConfirmList
  active: boolean
  canSplit: boolean
  onBack: () => void
}

function PendingRetry({ pending, next = false }: { pending: PendingConfirmList; next?: boolean }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning/10 p-3 text-xs leading-5 text-warning-ink">
      <p className="min-w-0 flex-1 basis-32">
        {next ? '下一页加载失败' : '刷新失败'}，已保留 {pending.items.length} 个新码。请更新后再打印。
      </p>
      <Button type="button" size="pda" variant="outline" disabled={pending.fetching}
        onClick={() => { void (next ? pending.next() : pending.refresh()) }}>
        {pending.fetching ? '加载中…' : next ? '重试下一页' : '重新刷新'}
      </Button>
    </div>
  )
}

function listTitle({ limited, refreshError, items, total }: PendingConfirmList, added: number) {
  if (limited) return `仅显示前 200 个新码${added ? ' · 本次 +' + added : ''}`
  if (refreshError) return `上次读取 ${items.length} 个`
  return added ? `本次 +${added} · 剩余 ${total}` : `待确认 ${total} 个`
}

function printNote({ more, limited, awaiting, jobs }: PendingConfirmList) {
  if (limited) return '仅打印当前显示的标签，确认后请刷新。'
  if (more && awaiting != null && awaiting > jobs.length) return `全仓待打共 ${awaiting} 张，可加载下一页继续打印。`
}

export default function PdaPendingConfirmPanel({ pending, active, canSplit, onBack }: Props) {
  const { total, items, issue, limited, failures, initialError, refreshError, nextError, more } = pending
  const confirm = useNewBarcodeConfirm({
    items,
    active: active && canSplit && !initialError,
    restrictToLoadedItems: false,
    totalCount: total,
  })
  const completed = confirm.allConfirmed && !initialError && !pending.loading
  const refresh = () => { void pending.refresh() }
  const stale = confirm.confirmedCount > 0
  const incomplete = pending.fetching || nextError || refreshError || stale
  return (
    <div className="flex min-h-screen flex-1 flex-col bg-background">
      <PdaHeader title="待确认新条码" onBack={onBack}
        right={!initialError && !refreshError && <PdaRefreshButton loading={pending.fetching} onRefresh={pending.refresh} />} />
      <div className="mx-auto w-full max-w-md flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {pending.loading ? <PdaListSkeleton /> : issue ? (
          <div role="alert">
            <PdaEmptyCard dashed={false} icon={issue.reason === 'denied' ? <ShieldAlert /> : <RefreshCw />}
              title={issue.info.title} description={issue.info.detail} actionText="刷新清单" onAction={refresh} />
          </div>
        ) : initialError ? <PdaQueryError onRetry={refresh} /> : total === 0 ? (
          <PdaEmptyCard dashed={false} icon={completed ? <CircleCheck /> : <ClipboardList />}
            title={completed ? `本次确认 ${confirm.sessionConfirmedCount} 个` : '暂无待确认新码'}
            description="当前仓库没有待扫码确认的新条码。"
            actionText={completed ? '完成并返回' : '返回作业'} onAction={onBack} />
        ) : (
          <>
            {refreshError && <PendingRetry pending={pending} />}
            {!confirm.replacement && failures.length > 0 && (
              <div role="alert" className="space-y-1 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs leading-5 text-destructive-ink">
                <p className="font-semibold [overflow-wrap:anywhere]">
                  {failures.length} 张标签打印失败（{failures.slice(0, 3).join('、')}{failures.length > 3 ? '等' : ''}）
                </p>
                <p>请检查标签打印机，在桌面端「条码打印查询」补打后再扫码。</p>
              </div>
            )}
            <PdaNewBarcodeConfirmCard
              title={stale ? `本次 +${confirm.sessionConfirmedCount} · 清单待更新` : listTitle(pending, confirm.sessionConfirmedCount)}
              subtitle={!canSplit ? '当前仅可查看，请联系有拆合权限的操作员确认。'
                : stale ? '清单仍含已确认的新码，请刷新后再打印。'
                : limited ? '可直接扫描其他新码，确认后请刷新。'
                : more ? `已加载 ${items.length} 个，可直接扫本仓其他新码。` : undefined}
              printJobIds={incomplete ? [] : pending.jobs}
              printLabel={limited || more ? '打印已加载的未打新条码' : '打印全部未打新条码'}
              printScopeNote={printNote(pending)}
              confirm={confirm}
              readOnly={!canSplit}
            />
            {!confirm.replacement && (nextError ? <PendingRetry pending={pending} next /> : more && !refreshError && (
              <Button type="button" size="pda" variant="outline" className="w-full"
                disabled={pending.fetching} onClick={() => { void pending.next() }}>
                {pending.fetchingNext ? '加载中…' : `加载更多（已显示 ${items.length} / 共 ${total}）`}
              </Button>
            ))}
          </>
        )}
      </div>
      {canSplit && !initialError && total > 0 && (
        <PdaNewBarcodeConfirmBottomBar confirm={confirm} onDismiss={onBack} dismissLabel="完成并返回" />
      )}
    </div>
  )
}
