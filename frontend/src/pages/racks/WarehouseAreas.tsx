import { useState } from 'react'
import type { useClientCapabilities } from '@/api/client-capabilities'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { payloadClient as api } from '@/api/client'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { createRequestKey, withRequestKeyHeaders } from '@/lib/requestKey'
import { toast } from '@/lib/toast'
import { useWarehouseAreas, type WarehouseArea } from '@/hooks/useWarehouseAreas'

export function WarehouseAreas({ initialWarehouseId, close, capabilities }: {
  initialWarehouseId: number | null
  close: () => void
  capabilities: ReturnType<typeof useClientCapabilities>
}) {
  const [warehouseId, setWarehouseId] = useState(initialWarehouseId)
  const [editing, setEditing] = useState<WarehouseArea | null>(null)
  const [name, setName] = useState('')
  const areas = useWarehouseAreas(capabilities.supports('printerAreas'), capabilities.ownerKey)
  const query = useQueryClient()
  const save = useMutation({
    mutationFn: async (area: Omit<WarehouseArea, 'id'> & { id?: number }) => {
      if (!await capabilities.confirm('printerAreas') || !capabilities.supports('printerAreas')) throw Error('区域信息已变化')
      return api.post<{ warning?: string }>('/racks/areas', area, {
        skipGlobalError: true, headers: withRequestKeyHeaders(createRequestKey('area')),
      })
    },
    onSuccess: async result => {
      setEditing(null)
      setName('')
      if (result.warning) toast.warning(result.warning)
      await Promise.all(['warehouse-areas', 'racks'].map(key => query.invalidateQueries({ queryKey: [key] })))
    },
    onError: (e: Error) => toast.error(e.message),
  })
  const disabled = save.isPending || !areas.isSuccess || !capabilities.supports('printerAreas')
  return <Dialog open onOpenChange={open => { if (!open && !save.isPending) close() }}>
    <DialogContent className="fc-form-dialog sm:max-w-lg">
      <DialogHeader><DialogTitle>区域管理</DialogTitle></DialogHeader>
      <div className="fc-form-dialog-body space-y-4">
        <WarehouseSelect aria-label="仓库" cacheScope={capabilities.ownerKey} value={warehouseId} disabled={save.isPending} placeholder="请选择仓库" showReadStatus
          onChange={id => { setWarehouseId(id); setEditing(null); setName('') }} />
        {capabilities.error && <QueryErrorState error={capabilities.error} onRetry={capabilities.refetch} title="区域加载失败" />}
        {areas.isError && <QueryErrorState error={areas.error} onRetry={areas.refetch} title="区域加载失败" />}
        <div className="flex gap-2">
          <Input aria-label="区域名称" maxLength={20} placeholder="区域名称" value={name}
            disabled={disabled || !warehouseId} onChange={e => setName(e.target.value)} />
          <Button disabled={disabled || !name.trim() || !warehouseId}
            onClick={() => warehouseId && save.mutate({ id: editing?.id, warehouseId, name: name.trim(), status: editing?.status ?? 1 })}>
            {editing ? '保存' : '新增区域'}
          </Button>
          {editing && <Button variant="outline" onClick={() => { setEditing(null); setName('') }}>取消</Button>}
        </div>
        <div className="divide-y">
          {areas.data?.filter(a => a.warehouseId === warehouseId).map(a => (
            <div key={a.id} className="flex items-center gap-2 py-2 text-sm">
              <span className="flex-1 break-all">{a.name}{!a.status && '（已停用）'}</span>
              <Button variant="ghost" size="sm" disabled={disabled} onClick={() => { setEditing(a); setName(a.name) }}>编辑</Button>
              <Button variant="outline" size="sm" disabled={disabled || !!editing}
                onClick={() => save.mutate({ ...a, status: a.status ? 0 : 1 })}>{a.status ? '停用' : '启用'}</Button>
            </div>
          ))}
        </div>
      </div>
      <DialogFooter><Button variant="outline" disabled={save.isPending} onClick={close}>关闭</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}
