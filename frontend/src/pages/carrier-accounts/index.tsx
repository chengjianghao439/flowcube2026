import { useWorkspaceSearchParams } from '@/hooks/useWorkspaceSearchParams'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { FilterCard } from '@/components/shared/FilterCard'
import { Link2 } from 'lucide-react'
import { useContext, useCallback, useEffect, useRef, useState } from 'react'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { getCarriersApi, getCarrierAccountBindingApi, saveCarrierAccountBindingApi, createCarrierAccountApi } from '@/api/carriers'
import { collectAllRecords } from '@/api/allRecords'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { createRequestKey } from '@/lib/requestKey'
import { toast } from '@/lib/toast'
import type { CarrierAccountBinding, SaveCarrierAccountBinding, PauseCarrierAccountBinding, NewCarrierAccount } from '@/types/carriers'
import { AccountBindingForm } from './AccountBindingForm'
import { NewAccountForm } from './NewAccountForm'

export default function CarrierAccountsPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const [params, setParams] = useWorkspaceSearchParams()
  const [carrierId, setCarrierId] = useState(params.get('carrierId') || '')
  const [chosenPlatform, setPlatform] = useState<'' | 'sf' | 'deppon'>('')
  const [keyword, setKeyword] = useState('')
  const [creating, setCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  useDirtyGuard(useContext(TabPathContext), dirty || saving)
  const [editingData, setEditingData] = useState<CarrierAccountBinding | null>(null)
  const lastRequested = useRef(location.key)
  const [nextSelection, setNextSelection] = useState<string | null>(null)
  const createAttempt = useRef({ signature: '', key: '' })
  const busy = useRef(false)
  const { can } = usePermission()
  const permissionRef = useRef(can)
  permissionRef.current = can
  const canCreate = can(PERMISSIONS.CARRIER_CREATE)
  const canEdit = can(PERMISSIONS.CARRIER_UPDATE)
  const client = useQueryClient()
  const carriers = useQuery({ queryKey: ['carriers', 'account-binding'], queryFn: ({ signal }) => collectAllRecords((page, pageSize = 100) => getCarriersApi({ page, pageSize }), signal) })
  const available = (carriers.data?.list || []).filter(c => !c.platformCode || ['sf', 'deppon'].includes(c.platformCode))
  const visible = available.filter(c => `${c.name} ${c.monthlyAccount || ''} ${c.code}`.toLowerCase().includes(keyword.trim().toLowerCase()))
  const selected = available.find(c => String(c.id) === carrierId)
  const platform = (selected?.platformCode || chosenPlatform) as '' | 'sf' | 'deppon'
  const queryKey = ['carriers', 'account-binding-detail', carrierId, platform]
  const binding = useQuery({ queryKey, queryFn: () => getCarrierAccountBindingApi(Number(carrierId), platform as 'sf' | 'deppon'), enabled: !creating && !!selected && !!platform, refetchOnWindowFocus: false })
  const switchTo = useCallback((id: string) => {
    setEditingData(null)
    setCreating(id === 'new'); setCarrierId(id === 'new' ? '' : id); setPlatform(''); setDirty(false); setNextSelection(null)
    const requestedId = id === 'new' ? '' : id
    if ((params.get('carrierId') || '') !== requestedId) {
      const next = new URLSearchParams(params)
      if (requestedId) next.set('carrierId', requestedId)
      else next.delete('carrierId')
      setParams(next, { replace: true })
    }
  }, [params, setParams])
  useEffect(() => {
    if (location.pathname !== '/carrier-accounts' || location.key === lastRequested.current) return
    lastRequested.current = location.key
    // 这里处理显式导航意图；工作区自身路径由路由同步 effect 随后更新。
    const requested = new URLSearchParams(location.search).get('carrierId')
    if (!requested || requested === carrierId) return
    if (dirty) setNextSelection(requested)
    else switchTo(requested)
  }, [location.pathname, location.search, location.key, carrierId, dirty, switchTo])
  const onBindingDirty = useCallback((value: boolean) => {
    setDirty(value)
    setEditingData(previous => value ? previous || binding.data || null : null)
  }, [binding.data])
  const formData = dirty && editingData ? editingData : binding.data
  function select(id: string) {
    if (saving) return
    if (dirty) { setNextSelection(id); return }
    switchTo(id)
  }
  async function refreshCarriers() { await client.invalidateQueries({ queryKey: ['carriers'] }) }
  async function save(input: SaveCarrierAccountBinding | PauseCarrierAccountBinding) {
    if (!permissionRef.current(PERMISSIONS.CARRIER_UPDATE)) return
    if (busy.current) return
    busy.current = true; setSaving(true)
    try {
      const result = await saveCarrierAccountBindingApi(Number(carrierId), input)
      client.setQueryData(queryKey, result); setDirty(false); setEditingData(null)
      await refreshCarriers()
      toast.success('action' in input ? input.action === 'unbind' ? '账号已解绑，历史记录已保留' : '自动下单已暂停' : input.enabled ? '自动下单已启用' : '月结资料已保存')
    } finally { busy.current = false; setSaving(false) }
  }
  async function create(data: NewCarrierAccount) {
    if (!permissionRef.current(PERMISSIONS.CARRIER_CREATE)) return
    if (busy.current) return
    busy.current = true; setSaving(true)
    const signature = JSON.stringify(data)
    if (createAttempt.current.signature !== signature) createAttempt.current = { signature, key: createRequestKey('carrier-account') }
    try {
      const result = await createCarrierAccountApi(data, createAttempt.current.key)
      await refreshCarriers()
      switchTo(String(result.id)); createAttempt.current = { signature: '', key: '' }
      toast.success('承运商账号已新增')
    } finally { busy.current = false; setSaving(false) }
  }
  return <div className="desktop-management-page desktop-carrier-accounts space-y-4">
    <PageHeader title="快递账号绑定"
        description="维护快递月结账号与发货服务。"
      actions={<>
        <Button variant="outline" disabled={saving || dirty || creating} onClick={() => navigate('/carriers')}>承运商管理</Button>
        {canCreate && <Button disabled={saving} onClick={() => select('new')}>新增承运商账号</Button>}
      </>}
    />
    <div className="desktop-split-workbench">
      <aside aria-label="快递账号列表" className="desktop-split-sidebar">
        <FilterCard className="desktop-split-search items-stretch border-x-0 border-t-0">
          <Input aria-label="搜索快递账号" placeholder="搜索名称或月结号" value={keyword} onChange={e => setKeyword(e.target.value)} />
          {carriers.isSuccess && <p className="text-xs text-muted-foreground tabular-nums">{available.length} 个承运商 · 选择后管理账号</p>}
        </FilterCard>
        {carriers.isError ? (
          <div className="p-2" role="alert">
            <QueryErrorState
              compact
              title={carriers.data ? '账号列表刷新失败' : '账号列表读取失败'}
              description={carriers.data ? '承运商资料来自上次读取。' : '账号列表读取失败，请重试。'}
              error={carriers.error}
              retryLabel="重新加载"
              retryDisabled={carriers.isFetching}
              onRetry={() => void carriers.refetch()}
            />
          </div>
        ) : carriers.isLoading ? <p className="desktop-split-message" role="status">正在加载账号…</p> : <div className="desktop-split-list">
          {visible.map(c => <button key={c.id} type="button" aria-pressed={!creating && String(c.id) === carrierId} disabled={saving} onClick={() => select(String(c.id))} className={`block w-full border-b px-4 py-3 text-left last:border-b-0 hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50 ${!creating && String(c.id) === carrierId ? 'bg-accent text-accent-foreground' : 'bg-card'}`}>
            <span className="block break-words font-medium">{c.name}</span><span className="mt-1 block break-all text-sm text-muted-foreground tabular-nums">{c.monthlyAccount || '未绑定月结账号'}</span><span className="mt-2 block text-xs text-muted-foreground">{c.platformCode === 'sf' ? '顺丰 · ' : c.platformCode === 'deppon' ? '德邦 · ' : ''}{!c.isActive ? '承运商已停用' : c.waybillEnabled ? '自动下单已启用' : '自动下单已暂停'}</span>
          </button>)}
          {!visible.length && <div className="p-3"><EmptyState compact variant={keyword ? 'no-result' : 'no-data'} title={keyword ? '没有匹配的账号' : '还没有可绑定的承运商'} description={keyword ? '请换个关键词后重试。' : '点击新增账号开始。'} /></div>}
        </div>}
      </aside>
      <section aria-label="账号管理" className="desktop-split-content">
        {creating && canCreate ? <NewAccountForm onDirtyChange={setDirty} saving={saving} onCreate={create} onCancel={() => select('')} /> : !selected ? <EmptyState icon={<Link2 className="h-6 w-6" aria-hidden />} title="选择承运商" description="选择已有承运商查看账号资料，或新增承运商账号。" /> : <>
          <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b pb-4"><div><h2 className="font-semibold">{selected.name}</h2><p className="mt-1 text-sm text-muted-foreground tabular-nums">{selected.code} · {selected.isActive ? '承运商正常使用' : '承运商已停用'}</p></div><div className="flex flex-wrap gap-2">
            {platform && <Button variant="outline" disabled={saving || (dirty && !binding.isError) || binding.isFetching} onClick={() => void binding.refetch()}>刷新开通状态</Button>}
          </div></div>
          {selected.platformCode && <p className="mb-5 text-sm"><span className="font-medium">快递公司：{platform === 'sf' ? '顺丰' : '德邦'}</span><span className="ml-3 text-muted-foreground">承运商资料已带入</span></p>}
          {!selected.platformCode && <div className="mb-6 max-w-xs space-y-2"><Label htmlFor="binding-company">补充快递公司</Label><Select value={platform || '__empty__'} disabled={saving || dirty || !canEdit} onValueChange={v => setPlatform(v === '__empty__' ? '' : v as 'sf' | 'deppon')}><SelectTrigger id="binding-company"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="__empty__">请选择快递公司</SelectItem><SelectItem value="sf">顺丰</SelectItem><SelectItem value="deppon">德邦</SelectItem></SelectContent></Select></div>}
          {!platform ? <p className="text-sm text-muted-foreground">请选择快递公司。</p> : <>
            {binding.isError && !formData && (
              <div role="alert">
                <QueryErrorState
                  compact
                  title="开通状态读取失败"
                  description="开通状态读取失败，请重试。"
                  error={binding.error}
                  retryDisabled={saving || binding.isFetching}
                  onRetry={() => void binding.refetch()}
                />
              </div>
            )}
            {binding.isError && formData && (
              <p role="alert" className="mb-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
                开通状态刷新失败，当前显示上次读取的资料。
                {binding.error instanceof Error && ` ${binding.error.message}`} 请点击「刷新开通状态」重试。
              </p>
            )}
            {formData ? <AccountBindingForm key={`${carrierId}:${platform}:${formData.revision}`} data={formData} canEdit={canEdit} saving={saving} onSave={save} onDirtyChange={onBindingDirty} />
              : !binding.isError && <p role="status">正在检查账号准备状态…</p>}
          </>}
        </>}
      </section>
    </div>
    <ConfirmDialog open={nextSelection !== null} title="放弃尚未保存的资料？" description="切换后当前未保存的填写内容会丢失。" confirmText="放弃并继续" onConfirm={() => switchTo(nextSelection || '')} onCancel={() => setNextSelection(null)} />
  </div>
}
