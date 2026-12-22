import { useContext, useEffect, useRef, useState } from 'react'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { AppDialog } from '@/components/shared/AppDialog'
import { Button } from '@/components/ui/button'
import { assertKitReadOwner, readKitOwned, useKitBackup, useKitWrite } from '@/hooks/useKits'
import { usePermission } from '@/hooks/usePermission'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { PERMISSIONS } from '@/lib/permission-codes'
import { toast } from '@/lib/toast'
import type { KitReadOwner } from '@/api/kits'
import type { KitDefinition } from '@/types/kits'

export function DeleteKitDialog({ initial, readOwner, onClose }: { initial: KitDefinition; readOwner: KitReadOwner; onClose: () => void }) {
  const { can } = usePermission(), write = useKitWrite(readOwner)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [target, setTarget] = useState(initial), [error, setError] = useState(''), [reloading, setReloading] = useState(false)
  const backup = useKitBackup(JSON.stringify({ target, readOwner }), readOwner)
  const tabPath = useContext(TabPathContext)
  const locked = write.busy || !!write.pendingRecord || reloading
  useDirtyGuard(tabPath || '/products', locked)
  const accept = (result: KitDefinition | null) => { if (result) { toast.success('成套商品已删除，历史订单保留原版本'); onClose() } }
  async function copy() {
    setError(''); await backup.copy(JSON.stringify(target, null, 2))
  }
  async function reload() {
    if (!backup.canReload() || locked) return
    setReloading(true)
    try {
      const latest = await readKitOwned(target.id, readOwner)
      if (!mounted.current) return
      assertKitReadOwner(readOwner); setTarget(latest); backup.invalidate(); setError('已重读，请再次核对要删除的配件名称和修订。')
    } catch (caught) { if (mounted.current) setError(caught instanceof Error ? caught.message : '重读失败，原资料仍保留') }
    finally { if (mounted.current) setReloading(false) }
  }
  return <AppDialog formDialog descriptionInHeader description={<>{<>确认删除「{target.name}」（{target.code}）？资料修订 {target.revision}。</>} {<>删除后不能再用于新选择；已保存订单的组成、金额和历史版本仍保留。</>}</>} open dialogId="kit-delete" title="删除成套配件" defaultWidth={620} defaultHeight={380} minHeight={320} onOpenChange={open => { if (!open && !locked) onClose() }}
    footer={<div className="flex flex-wrap justify-end gap-2"><Button variant="outline" disabled={locked} onClick={onClose}>取消</Button>{can(PERMISSIONS.PRODUCT_DELETE) && <Button variant="destructive" disabled={write.busy || reloading || !!target.deletedAt} onClick={() => { setError(''); void (write.pendingRecord ? write.retry() : write.submit({ kind: 'delete', id: target.id, data: { revision: target.revision } })).then(accept) }}>{write.pendingRecord ? '按原请求重试' : '确认删除'}</Button>}</div>}>
    <div className="space-y-4">{(error || backup.error || write.error) && <p role="alert" className="text-sm text-destructive-ink">{error || (backup.error && (backup.text ? '复制失败，原资料仍保留；请重试复制后再重读。' : backup.error)) || write.error}</p>}{write.conflict && !write.pendingRecord && <div className="flex flex-wrap gap-2"><Button variant="outline" onClick={() => void copy()}>复制原资料</Button><Button variant="outline" disabled={!backup.copied || locked} onClick={() => void reload()}>重读待删资料</Button></div>}</div>
  </AppDialog>
}
