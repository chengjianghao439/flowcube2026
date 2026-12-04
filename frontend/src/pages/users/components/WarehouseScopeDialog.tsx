import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/shared/EmptyState'
import { toast } from '@/lib/toast'
import { getWarehousesApi } from '@/api/warehouses'
import { useUserWarehouseScope, useSaveUserWarehouseScope } from '@/hooks/useUserWarehouseScope'

interface Props { open: boolean; onClose: () => void; userId: number | null; userName?: string }

/**
 * 用户仓库数据权限配置：不勾任何仓 = 不限仓（默认）；勾选后该用户的
 * 仓库下拉、库存/销售/仓库任务列表只显示 scope 内仓库的数据。
 */
export default function WarehouseScopeDialog({ open, onClose, userId, userName }: Props) {
  const [selected, setSelected] = useState<Set<number>>(new Set())

  const { data: warehouses, isLoading: warehousesLoading, isError: warehousesError, refetch: refetchWarehouses } = useQuery({
    queryKey: ['warehouses-active-all'],
    queryFn: () => getWarehousesApi({ page: 1, pageSize: 500 }),
    enabled: open,
  })
  const { data: scope, isLoading, isError: scopeError, refetch: refetchScope } = useUserWarehouseScope(userId, open)
  useEffect(() => { setSelected(new Set()) }, [userId])
  useEffect(() => {
    if (scope) setSelected(new Set(scope.map(s => s.warehouseId)))
  }, [scope])

  const save = useSaveUserWarehouseScope(userId)

  const list = warehouses?.list ?? []
  const ready = !!scope && !!warehouses && !isLoading && !warehousesLoading && !scopeError && !warehousesError

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !save.isPending) onClose() }}>
      <DialogContent className="fc-form-dialog max-w-3xl">
        <DialogHeader description={<>
          {(isLoading || warehousesLoading) && <span role="status">加载中… </span>}
          不勾选任何仓库 = 不限仓（默认）。勾选后该用户只能查看/操作所选仓库的数据（超级管理员始终不限仓）。
        </>}><DialogTitle>仓库数据权限{userName ? ` — ${userName}` : ''}</DialogTitle></DialogHeader>

        <div className="fc-form-dialog-body space-y-4">
          {scopeError && <p role="alert" className="text-sm text-destructive-ink">当前仓库权限加载失败。<button type="button" className="rounded-sm underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => void refetchScope()}>重试</button></p>}
          {warehousesError && <p role="alert" className="text-sm text-destructive-ink">仓库列表加载失败。<button type="button" className="rounded-sm underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => void refetchWarehouses()}>重试</button></p>}
          {ready && list.length === 0 ? (
            <EmptyState compact variant="no-data" title="暂无可用仓库" description="尚未创建可分配的仓库。" />
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {list.map((w: { id: number; name: string; code?: string }) => (
                <label key={w.id} className={`flex items-start gap-3 rounded-md border px-4 py-3 text-sm ${!ready || save.isPending ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-muted/50'}`}>
                  <input type="checkbox" className="mt-1 size-4 shrink-0 cursor-pointer accent-primary" checked={selected.has(w.id)} disabled={!ready || save.isPending}
                    onChange={e => {
                      setSelected(prev => {
                        const next = new Set(prev)
                        if (e.target.checked) next.add(w.id); else next.delete(w.id)
                        return next
                      })
                    }} />
                  <span className="min-w-0 flex-1 break-words leading-6">{w.name}</span>
                  {w.code && <span className="text-xs text-muted-foreground">{w.code}</span>}
                </label>
              ))}
            </div>
          )}
          {ready && <p className="text-sm text-muted-foreground">已选择 {selected.size} 个仓库{selected.size === 0 ? ' · 当前为不限仓' : ''}</p>}
          {save.error && <p role="alert" className="text-sm text-destructive-ink">{save.error.message}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>取消</Button>
          <Button disabled={save.isPending || !ready} onClick={() => save.mutate([...selected], {
            onSuccess: () => {
              toast.success(selected.size ? '仓库数据权限已更新（限定仓库生效）' : '已清空限定，该用户不限仓')
              onClose()
            },
          })}>{save.isPending ? '保存中…' : '保存'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
