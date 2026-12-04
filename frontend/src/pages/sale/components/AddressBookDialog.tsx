import { assertKitReadOwner } from '@/hooks/useKits'
import type { KitReadOwner } from '@/api/kits'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Star, Pencil, Trash2, Plus, MapPin } from 'lucide-react'
import { AppDialog } from '@/components/shared/AppDialog'
import { Button } from '@/components/ui/button'
import { LimitedInput } from '@/components/shared/LimitedInput'
import { LimitedTextarea } from '@/components/shared/LimitedTextarea'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { toast } from '@/lib/toast'
import { confirmAction } from '@/lib/confirm'
import { cn } from '@/lib/utils'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import {
  useCustomerAddresses,
  useCreateCustomerAddress,
  useUpdateCustomerAddress,
  useSetDefaultCustomerAddress,
  useDeleteCustomerAddress,
  type CustomerAddressGuard,
} from '@/hooks/useCustomerAddresses'
import { parseAddressText } from '@/utils/parseAddress'
import type { CustomerAddress } from '@/types/customers'

const PHONE_RE = /^[0-9+()\-\s]{3,30}$/
const emptyForm = { receiverName: '', receiverPhone: '', receiverAddress: '' }

/** 挑选出的地址落进销售单收货字段的最小形状 */
interface PickedAddress {
  receiverName?: string | null
  receiverPhone?: string | null
  receiverAddress: string
}

interface Props {
  readOwner?: KitReadOwner
  readGuard?: CustomerAddressGuard
  open: boolean
  onOpenChange: (v: boolean) => void
  customerId: number
  customerName?: string
  onSelect: (addr: PickedAddress) => void
}

export default function AddressBookDialog({ open, onOpenChange, customerId, customerName, onSelect, readOwner, readGuard }: Props) {
  const { can } = usePermission()
  const canWrite = can(PERMISSIONS.CUSTOMER_UPDATE)
  const currentRead = useRef({ open, readGuard })
  currentRead.current = { open, readGuard }
  const guard = readGuard ? { epoch: readGuard.epoch, isCurrent: () => currentRead.current.open && !!currentRead.current.readGuard?.isCurrent() } : undefined
  const guardAllowed = !guard || guard.isCurrent()
  const mayInteract = () => !guard || guard.isCurrent()
  const { data: addresses = [], isLoading, isError, error, refetch } = useCustomerAddresses(customerId, open && guardAllowed, readOwner, guard)

  const [paste, setPaste] = useState('')
  const [form, setForm] = useState(emptyForm)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [adding, setAdding] = useState(false)   // 录入区是否展开；默认收起，让地址列表占满弹窗
  const openingGeneration = useRef(0)
  const addressContext = useRef({ customerId, readOwner, open, form, paste, editingId, adding, guardEpoch: readGuard?.epoch, guardAllowed })
  addressContext.current = { customerId, readOwner, open, form, paste, editingId, adding, guardEpoch: readGuard?.epoch, guardAllowed }
  const getDraftContext = () => JSON.stringify({ ...addressContext.current, generation: openingGeneration.current })
  const markDraftChange = () => { if (readOwner) openingGeneration.current += 1 }
  useLayoutEffect(() => {
    if (readOwner) openingGeneration.current += 1
  }, [open, customerId, readOwner, readGuard?.epoch, guardAllowed])
  const create = useCreateCustomerAddress(customerId, readOwner, getDraftContext, guard)
  const update = useUpdateCustomerAddress(customerId, readOwner, getDraftContext, guard)
  const setDefault = useSetDefaultCustomerAddress(customerId, readOwner, getDraftContext, guard)
  const remove = useDeleteCustomerAddress(customerId, readOwner, getDraftContext, guard)

  // 每次打开或切换客户，重置录入区，避免残留上一单/上一客户的内容
  useEffect(() => {
    if (open) { setPaste(''); setForm(emptyForm); setEditingId(null); setAdding(false) }
  }, [open, customerId])

  const startAdd = () => { if (!mayInteract()) return; markDraftChange(); setForm(emptyForm); setEditingId(null); setPaste(''); setAdding(true) }
  const closeForm = () => { if (!mayInteract()) return; markDraftChange(); setForm(emptyForm); setEditingId(null); setPaste(''); setAdding(false) }

  const handleRecognize = () => {
    if (!mayInteract()) return
    const p = parseAddressText(paste)
    if (!p.name && !p.phone && !p.address) { toast.warning('未能识别，请手动填写或调整格式'); return }
    markDraftChange()
    setForm(f => ({
      receiverName: p.name ?? f.receiverName,
      receiverPhone: p.phone ?? f.receiverPhone,
      receiverAddress: p.address ?? f.receiverAddress,
    }))
    toast.success('已识别，请核对后填入或保存')
  }

  const validateForm = () => {
    if (!form.receiverAddress.trim()) { toast.warning('请填写收货地址'); return false }
    if (form.receiverPhone && !PHONE_RE.test(form.receiverPhone)) { toast.warning('请输入正确的联系电话'); return false }
    return true
  }

  const handleFillOrder = () => {
    if (!mayInteract()) return
    if (readOwner) {
      try { assertKitReadOwner(readOwner) }
      catch (error) { toast.error(error instanceof Error ? error.message : '读取来源已变化'); return }
    }
    if (!validateForm()) return
    onSelect({ receiverName: form.receiverName, receiverPhone: form.receiverPhone, receiverAddress: form.receiverAddress.trim() })
    onOpenChange(false)
  }

  const handleSave = async () => {
    if (!mayInteract() || !canWrite) return
    if (!validateForm()) return
    const submittedDraft = getDraftContext()
    const payload = {
      receiverName: form.receiverName || undefined,
      receiverPhone: form.receiverPhone || undefined,
      receiverAddress: form.receiverAddress.trim(),
    }
    try {
      if (editingId) await update.mutateAsync({ id: editingId, data: payload })
      else await create.mutateAsync({ customerId, ...payload })
      if (!mayInteract()) return
      if (readOwner) {
        assertKitReadOwner(readOwner)
        if (addressContext.current.customerId !== customerId || !addressContext.current.open || getDraftContext() !== submittedDraft) return
      }
      closeForm()
    } catch { /* toast 已在 hook onError 处理 */ }
  }

  const handlePick = (a: CustomerAddress) => {
    if (!mayInteract()) return
    if (readOwner) {
      try { assertKitReadOwner(readOwner) }
      catch (error) { toast.error(error instanceof Error ? error.message : '读取来源已变化'); return }
    }
    onSelect({ receiverName: a.receiverName, receiverPhone: a.receiverPhone, receiverAddress: a.receiverAddress })
    onOpenChange(false)
  }

  const handleEdit = (a: CustomerAddress) => {
    if (!mayInteract() || !canWrite) return
    markDraftChange()
    setEditingId(a.id)
    setForm({ receiverName: a.receiverName ?? '', receiverPhone: a.receiverPhone ?? '', receiverAddress: a.receiverAddress })
    setPaste('')
    setAdding(true)
  }

  const handleDelete = (a: CustomerAddress) => {
    if (!mayInteract() || !canWrite) return
    const submittedDraft = getDraftContext()
    confirmAction({
      title: '删除常用地址',
      description: `确认删除「${a.receiverName || '未填收货人'} · ${a.receiverAddress}」？`,
      variant: 'destructive',
      confirmText: '删除',
      onConfirm: () => { if (!mayInteract() || (guard && getDraftContext() !== submittedDraft)) return; remove.mutate(a.id, { onSuccess: () => {
        if (!mayInteract()) return
        if (readOwner) {
          try { assertKitReadOwner(readOwner) } catch { return }
          if (addressContext.current.customerId !== customerId || !addressContext.current.open || getDraftContext() !== submittedDraft) return
        }
        if (editingId === a.id) closeForm()
      } }) },
    })
  }

  const saving = create.isPending || update.isPending
  let ownerCurrent = true
  if (readOwner) { try { assertKitReadOwner(readOwner) } catch { ownerCurrent = false } }

  return (
    <AppDialog formDialog descriptionInHeader description={"选择当前客户的常用收货地址。"}
      open={open && guardAllowed}
      onOpenChange={value => { if (mayInteract()) onOpenChange(value) }}
      dialogId="customer-address-book"
      title={`常用地址${customerName ? ` · ${customerName}` : ''}`}
      defaultWidth={800}
      defaultHeight={560}
      minWidth={360}
      minHeight={460}
    >
      {!ownerCurrent ? <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive-ink">读取来源已变化，请回原来源选择或维护地址。</p> : <div className="flex h-full flex-col gap-3 overflow-hidden">
        {/* 顶部：仅在已有地址时显示计数与新增入口；空状态用居中 CTA，避免重复 */}
        {addresses.length > 0 && (
          <div className="flex shrink-0 items-center justify-between">
            <p className="text-sm tabular-nums text-muted-foreground">共 <span className="font-medium text-foreground">{addresses.length}</span> 个地址 · 双击填入订单</p>
            {canWrite && !adding && (
              <Button type="button" size="sm" className="gap-1.5" onClick={startAdd}>
                <Plus className="h-4 w-4" />新增地址
              </Button>
            )}
          </div>
        )}

        {/* 录入区：按需展开，分隔线分区、不再套卡片 */}
        {canWrite && adding && (
          <div className="shrink-0 space-y-2.5 border-b pb-3.5 duration-200 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1">
            <p className="text-sm font-medium">{editingId ? '编辑地址' : '新增地址'}</p>
            {/* 智能识别：粘贴整段自动拆分 */}
            <div className="flex items-center gap-2">
              <div className="flex-1">
                <LimitedTextarea
                  aria-label="粘贴整段地址智能识别"
                  maxLength={120}
                  value={paste}
                  onChange={e => { if (!mayInteract()) return; markDraftChange(); setPaste(e.target.value) }}
                  placeholder="粘贴整段地址，自动识别收货人 / 电话 / 地址…"
                  rows={2}
                />
              </div>
              <Button type="button" variant="outline" className="shrink-0 px-4" onClick={handleRecognize} disabled={!paste.trim()}>
                识别
              </Button>
            </div>
            {/* 收货人 / 电话 / 地址 —— 占位即标签，保持紧凑 */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[7rem_9.5rem_1fr]">
              <LimitedInput maxLength={30} value={form.receiverName} onChange={e => { if (!mayInteract()) return; markDraftChange(); setForm(f => ({ ...f, receiverName: e.target.value })) }} aria-label="收货人或部门" placeholder="收货人或部门" />
              <LimitedInput maxLength={30} value={form.receiverPhone} onChange={e => { if (!mayInteract()) return; markDraftChange(); setForm(f => ({ ...f, receiverPhone: e.target.value })) }} aria-label="联系电话" placeholder="联系电话" inputMode="tel" />
              <LimitedTextarea maxLength={200} value={form.receiverAddress} onChange={e => { if (!mayInteract()) return; markDraftChange(); setForm(f => ({ ...f, receiverAddress: e.target.value })) }} aria-label="详细收货地址" placeholder="详细收货地址" rows={1} className="h-9 min-h-0 py-1.5" singleLine />
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={closeForm}>取消</Button>
              <Button type="button" variant="outline" onClick={handleFillOrder}>仅填入订单</Button>
              <Button type="button" onClick={handleSave} disabled={saving}>{saving ? '保存中…' : editingId ? '保存修改' : '保存地址'}</Button>
            </div>
          </div>
        )}

        {!canWrite && (
          <p className="shrink-0 text-xs text-muted-foreground">当前账号无维护权限，可双击地址填入订单。</p>
        )}

        {/* 地址列表：扁平行 + 分隔线，占满剩余高度 */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {isError ? (
            <QueryErrorState compact title="常用地址加载失败" error={error} onRetry={() => void refetch()} />
          ) : isLoading ? (
            <ul className="divide-y">
              {[0, 1, 2].map(i => (
                <li key={i} className="flex items-center gap-3 py-3">
                  <div className="h-9 w-9 shrink-0 rounded-full bg-muted motion-safe:animate-pulse" />
                  <div className="flex-1 space-y-2">
                    <div className="h-3.5 w-28 rounded bg-muted motion-safe:animate-pulse" />
                    <div className="h-3 w-48 rounded bg-muted motion-safe:animate-pulse" />
                  </div>
                </li>
              ))}
            </ul>
          ) : addresses.length === 0 ? (
            adding ? (
              // 录入区已展开时，无需再劝一遍——居中一句轻提示说明这块空白是做什么的
              <div className="flex h-full items-center justify-center">
                <p className="text-center text-xs text-muted-foreground">保存后，常用地址会显示在这里。</p>
              </div>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 py-8 text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-muted">
                  <MapPin className="h-5 w-5 text-muted-foreground" />
                </div>
                <p className="text-sm text-muted-foreground">
                  {canWrite ? '还没有常用地址，新增或粘贴一段地址即可' : '该客户还没有常用地址'}
                </p>
                {canWrite && (
                  <Button type="button" size="sm" className="gap-1.5" onClick={startAdd}><Plus className="h-4 w-4" />新增地址</Button>
                )}
              </div>
            )
          ) : (
            <ul className="divide-y">
              {addresses.map(a => (
                <li
                  key={a.id}
                  onDoubleClick={() => handlePick(a)}
                  className={cn(
                    'group flex cursor-pointer items-center gap-3 rounded-md px-2 py-2.5 transition-colors hover:bg-accent',
                    editingId === a.id && 'bg-accent',
                  )}
                  title="双击填入订单"
                >
                  <div className={cn(
                    'flex h-9 w-9 shrink-0 items-center justify-center rounded-md',
                    a.isDefault ? 'bg-accent text-accent-foreground' : 'bg-muted text-muted-foreground',
                  )}>
                    {a.isDefault ? <Star className="h-4 w-4 fill-current" /> : <MapPin className="h-4 w-4" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] font-medium">{a.receiverName || '未填收货人'}</span>
                      <span className="shrink-0 text-sm tabular-nums text-muted-foreground">{a.receiverPhone || '—'}</span>
                      {a.isDefault && <span className="shrink-0 text-xs font-medium text-primary">默认</span>}
                    </div>
                    <p className="break-words text-sm leading-5 text-muted-foreground">{a.receiverAddress}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button type="button" variant="ghost" size="sm" className="h-8 px-2.5" onClick={() => handlePick(a)}>选用</Button>
                    {canWrite && (
                      <>
                        {!a.isDefault && (
                          <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-foreground" title="设为默认" aria-label="设为默认" onClick={() => { if (mayInteract()) setDefault.mutate(a.id) }}>
                            <Star className="h-4 w-4" />
                          </Button>
                        )}
                        <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-foreground" title="编辑" aria-label="编辑地址" onClick={() => handleEdit(a)}>
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive-ink" title="删除" aria-label="删除地址" onClick={() => handleDelete(a)}>
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>}
    </AppDialog>
  )
}
