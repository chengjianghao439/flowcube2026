import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { RecordIdentity } from '@/components/shared/RecordIdentity'
/**
 * 承运商管理页
 * 路由：/carriers
 */
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { activeTone } from '@/lib/statusTone'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { getCarriersApi, createCarrierApi, updateCarrierApi, deleteCarrierApi } from '@/api/carriers'
import { CARRIER_TYPE_OPTIONS, CARRIER_TYPE_LABELS, WAYBILL_PLATFORM_ALL, WAYBILL_PLATFORM_OPTIONS, isDirectCarrierPlatform, type Carrier, type CarrierType, type CreateCarrierParams } from '@/types/carriers'
import type { TableColumn } from '@/types'
import BaseCrudPage from '@/components/shared/BaseCrudPage'
import { Button } from '@/components/ui/button'
import { KeywordQueryChips, KeywordQueryDialog } from '@/components/shared/KeywordQueryDialog'
import { downloadExport } from '@/lib/exportDownload'
import { toast } from '@/lib/toast'

type FormState = CreateCarrierParams & { isActive: boolean }
const EMPTY_FORM: FormState = {
  name: '', type: 'express', contact: '', phone: '', remark: '', isActive: true,
  shippingProduct: '', shippingDeliveryType: '', platformCode: '', platformCarrier: '', monthlyAccount: '', netSiteCode: '', credentialRef: '', waybillEnabled: false,
}

// 建/改承运商时提交的对接字段（密钥不在前端）。
// 顺丰/德邦只提交「选了哪家快递公司」——月结账号、默认服务、取号开关一律走「快递账号绑定」页，
// 后端对这两个平台的账号字段直接 400，不在这里重复实现一遍闸门（2026-09-18 审计 [9]）。
function platformPayload(f: FormState) {
  if (isDirectCarrierPlatform(f.platformCode)) return { platformCode: f.platformCode }
  return {
    platformCode: f.platformCode,
    platformCarrier: f.platformCarrier,
    monthlyAccount: f.monthlyAccount,
    netSiteCode: f.netSiteCode,
    credentialRef: f.credentialRef,
    waybillEnabled: f.waybillEnabled,
  }
}

export default function CarriersPage() {
  const { can } = usePermission()
  const navigate = useNavigate()
  const [keyword, setKeyword] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const page = 1
  const [form, setForm] = useState<FormState>(EMPTY_FORM)

  const set = (k: keyof FormState, v: string | boolean) => setForm(f => ({ ...f, [k]: v }))

  // 打开弹窗时回填表单（新建=默认值，编辑=行数据）
  function handleOpen(editing: Carrier | null) {
    if (editing) {
      setForm({
        name: editing.name, type: editing.type, contact: editing.contact ?? '', phone: editing.phone ?? '', remark: editing.remark ?? '', isActive: editing.isActive,
        shippingProduct: editing.shippingProduct ?? '', shippingDeliveryType: editing.shippingDeliveryType ?? '',
        platformCode: editing.platformCode ?? '', platformCarrier: editing.platformCarrier ?? '', monthlyAccount: editing.monthlyAccount ?? '',
        netSiteCode: editing.netSiteCode ?? '', credentialRef: editing.credentialRef ?? '', waybillEnabled: editing.waybillEnabled,
      })
    } else {
      setForm(EMPTY_FORM)
    }
  }

  const columns: TableColumn<Carrier>[] = [
    { key: 'name', title: '承运商 / 编号', width: 260, render: (_, row) => <RecordIdentity title={row.name} code={row.code} /> },
    { key: 'platformCode', title: '对接平台', width: 130, render: v => WAYBILL_PLATFORM_ALL.find(o => o.value === v)?.label || '未设置' },
    { key: 'monthlyAccount', title: '月结账号', width: 160, render: v => (v as string) || '未填写' },
    { key: 'accountBinding', title: '快递账号', width: 130, render: (_, row) => (!row.platformCode || ['sf', 'deppon'].includes(row.platformCode)) && can(PERMISSIONS.CARRIER_VIEW) ? <Button variant="link" className="px-0" onClick={() => navigate(`/carrier-accounts?carrierId=${row.id}`)}>{can(PERMISSIONS.CARRIER_UPDATE) ? '管理月结账号' : '查看月结账号'}</Button> : '—' },
    { key: 'type',     title: '类型', width: 80,
      render: v => CARRIER_TYPE_LABELS[v as CarrierType] },
    { key: 'contact',  title: '联系人',
      render: v => (v as string) || <span className="text-muted-foreground">—</span> },
    { key: 'phone',    title: '电话',
      render: v => (v as string) || <span className="text-muted-foreground">—</span> },
    { key: 'waybillEnabled', title: '电子面单', width: 130, render: v => <SoftStatusLabel label={v ? '已启用' : '未启用'} tone={v ? 'success' : 'draft'} /> },
    { key: 'isActive', title: '状态', width: 80,
      render: v => <SoftStatusLabel label={v ? '启用' : '停用'} tone={activeTone(v as boolean)} /> },
  ]

  return (
    <BaseCrudPage<Carrier>
      title="承运商管理"
      description="维护承运商资料与联系方式。"
      canCreate={can(PERMISSIONS.CARRIER_CREATE)}
      canEdit={can(PERMISSIONS.CARRIER_UPDATE)}
      canDelete={can(PERMISSIONS.CARRIER_DELETE)}
      columns={columns}
      queryKey={['carriers', { page, pageSize: 20, keyword }]}
      listQuery={() => getCarriersApi({ keyword, page, pageSize: 20 })}
      recordUnit="个"
      deleteApi={(id) => deleteCarrierApi(id, { skipGlobalError: true })}
      deleteMessage="确认删除该承运商？删除后不可恢复。"
      createLabel="新建承运商"
      saveSuccessMessage={(editing) => editing ? '承运商已保存' : '承运商已创建'}
      formWidthClass="max-w-3xl"
      headerActions={<>
        {can(PERMISSIONS.CARRIER_UPDATE) && <Button variant="outline" onClick={() => navigate('/carrier-accounts')}>绑定快递账号</Button>}
        <Button variant="outline" onClick={() => downloadExport('/export/carriers', {
          ...(keyword ? { keyword } : {}),
        }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
        <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
      </>}
      onOpen={handleOpen}
      canSubmit={() => !!form.name}
      renderToolbar={
        <>
          <KeywordQueryChips keyword={keyword} onClear={() => setKeyword('')} />
          <KeywordQueryDialog open={queryOpen} dialogId="carriers-query" title="查询承运商"
            label="承运商名称或编号" placeholder="搜索承运商名称或编号" initial={keyword}
            onClose={() => setQueryOpen(false)} onApply={setKeyword} />
        </>
      }
      renderForm={(editing, _open, locked) => (
        <div className="grid grid-cols-1 gap-x-6 gap-y-4 py-2 sm:grid-cols-2">
          <h3 className="col-span-full text-sm font-medium">基本资料</h3>
          <div className="space-y-1">
            <Label htmlFor="carrier-name">名称 <span aria-hidden="true" className="text-destructive-ink">*</span></Label>
            <Input required aria-describedby="carrier-name-hint" placeholder="承运商名称" id="carrier-name" value={form.name} onChange={e => set('name', e.target.value)} />
            <p id="carrier-name-hint" className="text-xs text-muted-foreground">填写承运商名称后可{editing ? '保存' : '创建'}。</p>
          </div>
          <div>
            <Label htmlFor="carrier-type">类型</Label>
            <Select disabled={locked} value={form.type} onValueChange={v => !locked && set('type', v)}>
              <SelectTrigger id="carrier-type" aria-label="承运商类型" className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                {CARRIER_TYPE_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div><Label htmlFor="carrier-contact">联系人</Label><Input className="mt-1" placeholder="可选" id="carrier-contact" value={form.contact} onChange={e => set('contact', e.target.value)} /></div>
          <div><Label htmlFor="carrier-phone">电话</Label><Input className="mt-1" inputMode="tel" placeholder="可选" id="carrier-phone" value={form.phone} onChange={e => set('phone', e.target.value)} /></div>
          <div><Label htmlFor="carrier-remark">备注</Label><Input className="mt-1" placeholder="可选" id="carrier-remark" value={form.remark} onChange={e => set('remark', e.target.value)} /></div>

          {/* 电子面单对接（文档 06）。密钥走服务端 env，前端只填非敏感对接项。 */}
          <div className="col-span-full border-t border-border pt-4 mt-1 space-y-4">
            <div>
              <Label htmlFor="carrier-platform">快递公司 / 对接平台</Label>
              <Select disabled={locked} value={form.platformCode || ''} onValueChange={v => !locked && setForm(f => ({ ...f, platformCode: v, shippingProduct: '', shippingDeliveryType: '' }))}>
                <SelectTrigger id="carrier-platform" aria-label="快递公司 / 对接平台" className="mt-1"><SelectValue placeholder="选择平台" /></SelectTrigger>
                <SelectContent>
                  {WAYBILL_PLATFORM_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <p className="text-sm text-muted-foreground">在这里选择一次，快递账号绑定页会自动带入。尚未对接的物流可留空，选择平台不会启用自动下单。</p>
            {isDirectCarrierPlatform(form.platformCode) ? (
              /* 顺丰/德邦：账号资料与取号开关由「快递账号绑定」页维护（后端会拒绝在此提交），这里只读 */
              <div className="rounded-md border border-border bg-muted/40 p-3 text-sm">
                <p>顺丰/德邦的月结账号、常用服务与「电子面单取号」开关在「快递账号绑定」页维护，这里仅供查看。</p>
                <p className="mt-2 text-muted-foreground">当前：月结账号 {form.monthlyAccount || '未绑定'} · 取号 {form.waybillEnabled ? '已启用' : '未启用'}</p>
                {can(PERMISSIONS.CARRIER_UPDATE) && <Button type="button" variant="outline" size="sm" className="mt-3"
                  onClick={() => navigate(editing ? `/carrier-accounts?carrierId=${editing.id}` : '/carrier-accounts')}>
                  去管理月结账号
                </Button>}
              </div>
            ) : <>
            <div className="flex items-center justify-between">
              <Label htmlFor="carrier-waybill">电子面单取号</Label>
              <Select disabled={locked} value={form.waybillEnabled ? '1' : '0'} onValueChange={v => !locked && set('waybillEnabled', v === '1')}>
                <SelectTrigger id="carrier-waybill" aria-label="电子面单取号状态" className="h-9 w-28"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="0">未开通</SelectItem>
                  <SelectItem value="1">已开通</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {form.waybillEnabled && (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div><Label htmlFor="carrier-platformCarrier">快递公司编码</Label><Input className="mt-1" placeholder="如 SF / YTO / ZTO" id="carrier-platformCarrier" value={form.platformCarrier} onChange={e => set('platformCarrier', e.target.value)} /></div>
                <div><Label htmlFor="carrier-monthlyAccount">月结账号</Label><Input className="mt-1" placeholder="可选" id="carrier-monthlyAccount" value={form.monthlyAccount} onChange={e => set('monthlyAccount', e.target.value)} /></div>
                <div><Label htmlFor="carrier-netSiteCode">网点编码</Label><Input className="mt-1" placeholder="可选" id="carrier-netSiteCode" value={form.netSiteCode} onChange={e => set('netSiteCode', e.target.value)} /></div>
                <div>
                  <Label htmlFor="carrier-credentialRef">凭据引用名</Label>
                  <Input className="mt-1" placeholder="由系统管理员提供的凭据引用名" id="carrier-credentialRef" value={form.credentialRef} onChange={e => set('credentialRef', e.target.value)} />
                  <p className="mt-1 text-xs text-muted-foreground">填写已配置的凭据引用名，无需填写密钥。</p>
                </div>
              </div>
            )}
            </>}
          </div>

          {editing && (
            <div>
              <Label htmlFor="carrier-status">状态</Label>
              <Select disabled={locked} value={form.isActive ? '1' : '0'} onValueChange={v => !locked && set('isActive', v === '1')}>
                <SelectTrigger id="carrier-status" aria-label="状态" className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">启用</SelectItem>
                  <SelectItem value="0">停用</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
        </div>
      )}
      submitForm={(editing) => {
        if (!can(editing ? PERMISSIONS.CARRIER_UPDATE : PERMISSIONS.CARRIER_CREATE)) return Promise.reject(new Error('没有保存承运商权限'))
        const base = { name: form.name, type: form.type, contact: form.contact, phone: form.phone, remark: form.remark, ...platformPayload(form) }
        return editing
          ? updateCarrierApi(editing.id, { ...base, isActive: form.isActive }, { skipGlobalError: true })
          : createCarrierApi(base, { skipGlobalError: true })
      }}
    />
  )
}
