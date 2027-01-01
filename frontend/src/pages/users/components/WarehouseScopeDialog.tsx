import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { toast } from '@/lib/toast'
import { getWarehousesApi } from '@/api/warehouses'
import { useUserWarehouseScope, useSaveUserWarehouseScope } from '@/hooks/useUserWarehouseScope'
import { useOperatorReadScope } from '@/hooks/useOperatorReadScope'
import { currentSelection, sameScope, toScopeChange, warehouseChoices, type ScopeDraft } from '@/lib/userWarehouseReview'
import { WarehouseScopeFields } from './WarehouseScopeFields'

interface Props { open: boolean; onClose: () => void; userId: number | null; userName?: string }

export default function WarehouseScopeDialog({ open, userId, ...props }: Props) {
  return open && userId ? <WarehouseScopeEditor key={userId} {...props} userId={userId} /> : null
}

function WarehouseScopeEditor({ onClose, userId, userName }: Omit<Props, 'open' | 'userId'> & { userId: number }) {
  const owner = useOperatorReadScope()
  const [openedBy] = useState(owner.key)
  const current = owner.key === openedBy
  const [draft, setDraft] = useState<ScopeDraft>()
  const submitting = useRef(false)
  const list = useQuery({
    queryKey: ['warehouse-grant-choices', owner.key], enabled: current,
    queryFn: async ({ signal }) => warehouseChoices(await getWarehousesApi({ page: 1, pageSize: 500 }, {
      ...owner.config, signal, skipGlobalError: true,
    })),
    gcTime: 0, retry: false, refetchOnMount: 'always',
  })
  const review = useUserWarehouseScope(userId, current)
  const save = useSaveUserWarehouseScope(userId)
  useEffect(() => { if (!current) onClose() }, [current, onClose])

  if (!current) return null
  const scope = review.data?.reviewVersion ? review.data : undefined
  const choices = Array.isArray(list.data) ? list.data : undefined
  const loading = review.isLoading || list.isLoading
  const failed = review.isError || list.isError
  const paused = review.isPaused || list.isPaused
  const busy = save.isPending || list.isFetching || review.isFetching
  const editing = draft ?? (scope && currentSelection(scope))
  const stale = !!scope && !!draft && scope.reviewVersion !== draft.version
  const byId = new Map(choices?.map(w => [w.id, w]))
  const mismatch = !!scope && !!choices && scope.warehouses.some(item => {
    if (item.deleted) return false
    const choice = byId.get(item.warehouseId)
    return !choice || choice.name !== item.warehouseName || choice.isActive !== item.isActive
  })
  const change = !loading && !failed && !paused && !busy && !mismatch && scope && editing && choices
    ? toScopeChange(scope, editing, choices) : null

  function submit() {
    if (!change || submitting.current || !owner.isCurrent()) return
    submitting.current = true
    save.mutate(change, {
      onSuccess: () => {
        submitting.current = false
        if (!owner.isCurrent()) return
        toast.success(change.unrestricted ? '已确认不限仓' : `仓库范围已更新，限定 ${change.warehouseIds.length} 个仓库`)
        onClose()
      },
      onError: () => { submitting.current = false },
    })
  }
  function useLatest() {
    setDraft(undefined)
    save.reset()
  }

  return (
    <Dialog open onOpenChange={next => { if (!next && !submitting.current) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-2xl">
        <DialogHeader description={<>
          {loading && <span role="status">加载中… </span>}
          仓库范围决定可查看和操作的数据。取消勾选不会自动改为不限仓。
        </>}><DialogTitle>仓库数据权限{userName ? ` — ${userName}` : ''}</DialogTitle></DialogHeader>

        <div className="fc-form-dialog-body space-y-4">
          {review.isError && <QueryErrorState compact title="当前仓库权限加载失败" error={review.error} onRetry={() => void review.refetch()} />}
          {list.isError && <QueryErrorState compact title="仓库列表加载失败" error={list.error} onRetry={() => void list.refetch()} />}
          {paused && <p role="status" className="text-sm text-muted-foreground">等待网络恢复后重新读取仓库范围。</p>}
          {!failed && !loading && scope && editing && choices && (
            scope.isAdmin ? <p className="text-sm">系统管理员始终不限仓。</p> : (
              <>
                {mismatch ? (
                  <div role="alert" className="flex items-center justify-between gap-2 text-sm text-warning-ink">
                    仓库资料有变化，请先重新读取。
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => {
                      void review.refetch()
                      void list.refetch()
                    }}>重新读取</Button>
                  </div>
                ) : stale && (
                  <div role="alert" className="space-y-2 rounded-md border border-warning/30 bg-warning/10 p-3 text-sm text-warning-ink">
                    <p>{sameScope(scope, editing) ? '最新范围与本次选择一致，无需重复保存。' : '账号或仓库范围已更新，已保留本次选择。'}</p>
                    <p className="max-h-24 overflow-y-auto break-words">最新范围为{scope.unrestricted ? '不限仓' : scope.warehouses.map(w => w.warehouseName).join('、')}。</p>
                    <Button variant="outline" size="sm" disabled={busy} onClick={useLatest}>使用最新范围</Button>
                  </div>
                )}
                <WarehouseScopeFields scope={scope} draft={editing} choices={choices} disabled={busy || paused || stale || mismatch}
                  onChange={value => { save.reset(); setDraft(value) }} />
              </>
            )
          )}
          {!stale && save.error && <p role="alert" className="text-sm text-destructive-ink">{save.error.message}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>取消</Button>
          <Button disabled={!change} onClick={submit}>
            {save.isPending ? '保存中…' : editing?.all && !scope?.unrestricted ? '确认不限仓' : '保存'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
