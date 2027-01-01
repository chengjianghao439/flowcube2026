import { useEffect, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { useDialogDraftGuard } from '@/hooks/useDialogDraftGuard'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { EditModeBadge, UnsavedBadge } from '@/components/shared/EditModeBadge'
import { Input } from '@/components/ui/input'
import { FormField } from '@/components/shared/FormField'
import { Label } from '@/components/ui/label'
import { LimitedInput } from '@/components/shared/LimitedInput'
import { SettlementTypeField } from '@/components/shared/SettlementTypeField'
import { useCreateCustomer, useUpdateCustomer } from '@/hooks/useCustomers'
import { toast } from '@/lib/toast'
import { decimalPlaces } from '@/lib/decimalInput'
import { SETTLEMENT_TYPE, type SettlementType } from '@/generated/status'
import type { Customer } from '@/types/customers'
import { normalizePartyProfile, PARTY_PROFILE_LIMITS } from '@/lib/partyProfile'

interface Props { open: boolean; onClose: () => void; customer?: Customer | null }

const empty = {
  name:'', contact:'', phone:'', email:'', address:'', remark:'',
  settlementType: SETTLEMENT_TYPE.MONTHLY as SettlementType,
  paymentTermsDays: 30,
  creditEnabled: false,
  creditLimit: '' as string,
  isActive: true,
}

export default function CustomerFormDialog({ open, onClose, customer }: Props) {
  const isEdit = !!customer
  const create = useCreateCustomer()
  const update = useUpdateCustomer()
  const [f, setF] = useState(empty)
  // 基线：编辑=加载到的记录值，新增=默认值。改动后与默认态明显区分（「未保存」标识）
  const [baseline, setBaseline] = useState(empty)
  const set = (k: keyof typeof empty) => (e: React.ChangeEvent<HTMLInputElement>) => { if (draft.canEdit()) setF(p=>({...p,[k]:e.target.value})) }

  useEffect(() => {
    if (!open) return
    if (customer) {
      const next = {
        name:customer.name, contact:customer.contact||'', phone:customer.phone||'', email:customer.email||'',
        address:customer.address||'', remark:customer.remark||'',
        settlementType: customer.settlementType ?? SETTLEMENT_TYPE.MONTHLY,
        paymentTermsDays: customer.paymentTermsDays ?? 30,
        creditEnabled: customer.creditLimit != null,
        creditLimit: customer.creditLimit != null ? String(customer.creditLimit) : '',
        isActive: customer.isActive,
      }
      setF(next)
      setBaseline(next)
    } else {
      setF(empty)
      setBaseline(empty)
    }
    // 同一客户后台刷新不替换打开时的草稿。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在打开/切换记录时建立草稿基线
  }, [customer?.id, open])

  const isDirty = JSON.stringify(f) !== JSON.stringify(baseline)
  const draft = useDialogDraftGuard({ open, identity: customer?.id ?? 'new', dirty: isDirty, pending: create.isPending || update.isPending, onClose })

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    let profile
    try { profile = normalizePartyProfile(f, '客户') }
    catch (error) { toast.error((error as Error).message); return }
    if (f.creditEnabled && f.creditLimit !== '') {
      const places = decimalPlaces(f.creditLimit)
      const amount = Number(f.creditLimit)
      if (places == null || amount < 0 || amount > 9999999999.9999 || places > 4) {
        toast.error('授信额度应在 0 至 9,999,999,999.9999 元之间，最多四位小数')
        return
      }
    }
    const submission = draft.beginSubmit()
    if (!submission) return
    const { creditEnabled, creditLimit: cl, isActive, ...rest } = f
    const payload = { ...rest, ...profile, creditLimit: creditEnabled ? (cl === '' ? 0 : Number(cl)) : null }
    try {
      if (isEdit && customer) {
        await update.mutateAsync({ id:customer.id, data:{ ...payload, isActive } })
      } else {
        await create.mutateAsync(payload)
      }
      if (submission.finish()) onClose()
    } catch {
      submission.finish()
      // Toast 已在 hooks 的 onError 中处理
    }
  }

  const loading = draft.locked

  return (
    <>
    <Dialog open={open} onOpenChange={value => { if (!value) draft.requestClose() }}>
      <DialogContent ref={draft.contentRef} onFocusCapture={draft.rememberFocus} className="fc-form-dialog max-w-3xl max-h-[90vh]">
        {/* 编辑态与默认（新增）态必须一眼可分：带「编辑中」标识 + 编辑对象 + 未保存提示 */}
        <DialogHeader description={isEdit && customer ? <>
              正在编辑：<span className="font-medium text-foreground">{customer.code} · {customer.name}</span>
            </> : ("填写客户资料、联系方式与结算信息。")}>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            {isEdit ? '编辑客户' : '新增客户'}
            {isEdit && <EditModeBadge />}
            <UnsavedBadge show={isDirty} />
          </DialogTitle>

        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="fc-form-dialog-body">
          <fieldset disabled={loading} className="min-w-0 space-y-5">
          <h3 className="text-sm font-medium">客户与联系方式</h3>
          <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
            {isEdit && (
              <FormField id="customer-code" label="客户编码">{field => <Input {...field} value={customer?.code ?? ''} disabled className="bg-muted/50 font-mono text-sm" />}</FormField>
            )}
            <FormField id="customer-name" label="客户名称 *">{field => <LimitedInput maxLength={PARTY_PROFILE_LIMITS.name} lengthMode="unicode" {...field} value={f.name} onChange={set('name')} placeholder="公司/个人名称" required />}</FormField>
            <FormField id="customer-contact" label="联系人">{field => <LimitedInput maxLength={PARTY_PROFILE_LIMITS.contact} lengthMode="unicode" {...field} value={f.contact} onChange={set('contact')} placeholder="联系人姓名" />}</FormField>
            <FormField id="customer-phone" label="联系电话">{field => <LimitedInput maxLength={PARTY_PROFILE_LIMITS.phone} lengthMode="unicode" {...field} value={f.phone} onChange={set('phone')} placeholder="手机、座机或国际电话" inputMode="tel" />}</FormField>
            <FormField id="customer-email" label="邮箱">{field => <Input {...field} value={f.email} onChange={set('email')} placeholder="example@email.com" type="email" />}</FormField>
            <FormField id="customer-address" label="地址">{field => <LimitedInput maxLength={PARTY_PROFILE_LIMITS.address} lengthMode="unicode" {...field} value={f.address} onChange={set('address')} placeholder="详细地址" />}</FormField>
          </div>
          <FormField id="customer-remark" label="备注">{field => <LimitedInput maxLength={PARTY_PROFILE_LIMITS.remark} lengthMode="unicode" {...field} value={f.remark} onChange={set('remark')} placeholder="备注信息" />}</FormField>
          <h3 className="border-t pt-4 text-sm font-medium">结算与授信</h3>
          <SettlementTypeField
            side="receivable"
            settlementType={f.settlementType}
            paymentTermsDays={f.paymentTermsDays}
            onChange={next => { if (draft.canEdit()) setF(p => ({ ...p, ...next })) }}
            disabled={loading}
          />
          <div className="space-y-3 rounded-md bg-muted/40 p-4">
            <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
              <input type="checkbox" className="size-4 cursor-pointer accent-primary" checked={f.creditEnabled}
                onChange={e => setF(p => ({ ...p, creditEnabled: e.target.checked }))} disabled={loading} />
              启用授信信控
            </label>
            {f.creditEnabled ? (
              <FormField id="customer-creditLimit" label="授信额度">{field => <Input type="number" min="0" max="9999999999.9999" step="0.0001" {...field} value={f.creditLimit} onChange={set('creditLimit')} disabled={loading}
                  placeholder="最多四位小数，0 表示不允许赊欠" />}</FormField>
            ) : (
              <p className="text-xs text-muted-foreground">未启用时，不对该客户执行授信额度校验。</p>
            )}
          </div>
          {isEdit && (
            <div className="flex items-center gap-2 border-t pt-4">
              <input type="checkbox" id="customer-active" checked={f.isActive}
                onChange={e => setF(p => ({ ...p, isActive: e.target.checked }))}
                disabled={loading} className="size-4 cursor-pointer accent-primary" />
              <Label htmlFor="customer-active" className="cursor-pointer">启用</Label>
              <span className="text-xs text-muted-foreground">停用后不能用于新建业务，历史单据保留。</span>
            </div>
          )}
          </fieldset>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={draft.requestClose} disabled={loading}>取消</Button>
            <Button type="submit" disabled={loading}>{loading ? '保存中…' : (isEdit ? '保存修改' : '保存')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    <ConfirmDialog {...draft.discardProps} />
    </>
  )
}
