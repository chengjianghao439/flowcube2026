import { useContext, useMemo, useState, useEffect, useRef } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Upload, Building2 } from 'lucide-react'
import { getSettingsApi, updateSettingsApi, getLogoApi, uploadLogoApi, type SettingItem } from '@/api/settings'
import { money } from '@/lib/format'
import { toast } from '@/lib/toast'
import PageHeader from '@/components/shared/PageHeader'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { LimitedTextarea } from '@/components/shared/LimitedTextarea'
import { EditModeBadge, UnsavedBadge } from '@/components/shared/EditModeBadge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { usePermission } from '@/hooks/usePermission'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { useWarehousesActive } from '@/hooks/useWarehouses'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { PERMISSIONS } from '@/lib/permission-codes'
import { groupSettings, PRICE_RATE_KEYS } from '../settingsSections'

const BRAND_LOGO_QUERY_KEY = ['brand-logo']
const LOGO_MAX_BYTES = 2 * 1024 * 1024
const LOGO_ACCEPT = ['image/png', 'image/jpeg', 'image/webp']
const LOGO_FRIENDLY = ['PNG', 'JPEG', 'WebP'].join(' / ')
const MONO_KEYS = new Set(['company_tax_no', 'company_bank_account', 'company_phone'])
const PRICE_RATE_SET = new Set<string>(PRICE_RATE_KEYS)

function previewMarkupPrice(raw: string | undefined): string {
  const n = Number(raw)
  if (!raw || !Number.isFinite(n) || n < 0) return '—'
  return money(100 * (1 + n / 100))
}

export default function CompanyInfoPage() {
  const { can } = usePermission()
  const canUpdate = can(PERMISSIONS.SETTINGS_UPDATE)
  const qc = useQueryClient()

  const { data, isLoading: settingsLoading, isError: settingsError, error: settingsErrObj, refetch: refetchSettings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => getSettingsApi(),
  })

  const { data: warehouses = [] } = useWarehousesActive()
  const warehouseNameMap = useMemo(() => new Map(warehouses.map(w => [String(w.id), w.name])), [warehouses])

  const sections = useMemo(() => groupSettings(data?.list ?? []), [data?.list])
  const visibleItems = useMemo(() => sections.flatMap(s => s.items), [sections])

  const save = useMutation({
    mutationFn: updateSettingsApi,
    onSuccess: (_result, submitted) => {
      void qc.invalidateQueries({ queryKey: ['settings'] })
      void qc.invalidateQueries({ queryKey: ['print-company-info'] })
      void qc.invalidateQueries({ queryKey: ['sale-packing-list'] })
      if (JSON.stringify(formRef.current) === JSON.stringify(submitted)) setEditing(false)
      toast.success('公司信息与业务参数已保存')
    },
  })

  const { data: logo } = useQuery({
    queryKey: BRAND_LOGO_QUERY_KEY,
    queryFn: () => getLogoApi({ skipGlobalError: true }),
    staleTime: 5 * 60_000,
    retry: 1,
  })

  const [form, setForm] = useState<Record<string, string>>({})
  const formRef = useRef(form)
  formRef.current = form
  const [editing, setEditing] = useState(false)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [logoImgFailed, setLogoImgFailed] = useState(false)

  useEffect(() => {
    setLogoImgFailed(false)
  }, [logo?.url])

  const baseline = useMemo(() => {
    const m: Record<string, string> = {}
    visibleItems.forEach(s => {
      m[s.key_name] = s.value ?? ''
    })
    return m
  }, [visibleItems])

  useEffect(() => {
    if (data?.list && !editing) setForm(baseline)
  }, [data, baseline, editing])

  const handleSave = () => {
    const email = (form.company_email || '').trim()
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      toast.warning('企业联系邮箱格式不正确')
      return
    }
    for (const key of PRICE_RATE_KEYS) {
      if (!(key in form)) continue
      const num = Number(form[key])
      if (form[key].trim() === '' || !Number.isFinite(num) || num < 0 || num > 1000) {
        toast.warning('加价比例需为 0 至 1000 之间的有效数字')
        return
      }
    }
    save.mutate(form)
  }

  const startEdit = () => { setForm(baseline); setEditing(true) }
  const confirmCancelEdit = () => { setForm(baseline); setEditing(false); setDiscardOpen(false) }
  const requestCancelEdit = () => {
    if (isDirty) setDiscardOpen(true)
    else confirmCancelEdit()
  }

  const tabPath = useContext(TabPathContext) || ''
  const isDirty = useMemo(() => {
    if (!editing) return false
    return Object.keys(form).length !== Object.keys(baseline).length
      || Object.entries(baseline).some(([k, v]) => form[k] !== v)
  }, [editing, baseline, form])
  useDirtyGuard(tabPath, isDirty)

  const fileRef = useRef<HTMLInputElement>(null)
  const upload = useMutation({
    mutationFn: (file: File) => uploadLogoApi(file),
    onSuccess: () => {
      setLogoImgFailed(false)
      void qc.invalidateQueries({ queryKey: BRAND_LOGO_QUERY_KEY })
      void qc.invalidateQueries({ queryKey: ['settings'] })
      toast.success('公司 Logo 已更新，打印单据模板已同步生效')
    },
  })

  function handleLogoFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (!LOGO_ACCEPT.includes(file.type)) {
      toast.error(`仅支持 ${LOGO_FRIENDLY} 格式`)
      return
    }
    if (file.size > LOGO_MAX_BYTES) {
      toast.error('Logo 文件不能超过 2MB')
      return
    }
    upload.mutate(file)
  }

  const renderStandardField = (s: SettingItem) => {
    const val = form[s.key_name] ?? ''
    const isTextarea = s.type === 'textarea' || s.key_name === 'company_intro' || s.key_name === 'company_invoice_note'
    const isMono = MONO_KEYS.has(s.key_name)
    return (
      <div key={s.key_name} className="sample-setting-row">
        <div>
          {editing ? (
            <Label htmlFor={`company-${s.key_name}`} className="font-medium">{s.label}</Label>
          ) : (
            <p className="text-sm font-medium text-foreground">{s.label}</p>
          )}
          {s.remark && <p className="mt-0.5 text-xs text-muted-foreground">{s.remark}</p>}
        </div>
        <div className="space-y-1.5">
          {editing ? (
            isTextarea ? (
              <LimitedTextarea
                id={`company-${s.key_name}`}
                maxLength={500}
                rows={3}
                value={val}
                onChange={e => setForm(p => ({ ...p, [s.key_name]: e.target.value }))}
                disabled={!canUpdate}
                className="max-w-2xl"
              />
            ) : (
              <Input
                id={`company-${s.key_name}`}
                value={val}
                onChange={e => setForm(p => ({ ...p, [s.key_name]: e.target.value }))}
                type={s.key_name === 'company_email' ? 'email' : s.key_name === 'company_website' ? 'url' : 'text'}
                maxLength={200}
                disabled={!canUpdate}
                className={`max-w-2xl ${isMono ? 'font-mono tabular-nums' : ''}`}
              />
            )
          ) : (
            <p className={`max-w-2xl whitespace-pre-wrap break-words text-sm font-medium text-foreground ${isMono ? 'font-mono tabular-nums' : ''}`}>
              {val.trim()
                ? val
                : <span className="font-normal text-muted-foreground">未设置</span>}
            </p>
          )}
        </div>
      </div>
    )
  }

  const renderBusinessSection = (items: SettingItem[]) => {
    const warehouseSetting = items.find(i => i.key_name === 'default_warehouse')
    const rateSettings = items.filter(i => PRICE_RATE_SET.has(i.key_name))
    const selectedWarehouseId = form.default_warehouse?.trim() ? Number(form.default_warehouse) : null
    const resolvedWarehouseName = form.default_warehouse?.trim()
      ? (warehouseNameMap.get(form.default_warehouse.trim()) ?? `仓库 #${form.default_warehouse.trim()}`)
      : ''

    return (
      <section key="business" className="sample-settings-card" aria-label="业务参数">
        <header>
          <h2>业务参数</h2>
          <span className="sample-settings-count tabular-nums">{items.length} 项</span>
        </header>
        <div className="sample-settings-fields divide-y divide-border">
          {warehouseSetting && (
            <div className="sample-setting-row">
              <div>
                {editing ? (
                  <Label htmlFor="company-default_warehouse" className="font-medium">{warehouseSetting.label}</Label>
                ) : (
                  <p className="text-sm font-medium text-foreground">{warehouseSetting.label}</p>
                )}
                {warehouseSetting.remark && <p className="mt-0.5 text-xs text-muted-foreground">{warehouseSetting.remark}</p>}
              </div>
              <div>
                {editing ? (
                  <WarehouseSelect
                    id="company-default_warehouse"
                    value={Number.isFinite(selectedWarehouseId) && selectedWarehouseId! > 0 ? selectedWarehouseId : null}
                    onChange={(id) => setForm(p => ({ ...p, default_warehouse: id == null ? '' : String(id) }))}
                    allowClear
                    clearLabel="不设默认仓库"
                    placeholder="选择默认仓库"
                    disabled={!canUpdate}
                    className="max-w-sm"
                  />
                ) : (
                  <p className="text-sm font-medium text-foreground">
                    {resolvedWarehouseName || <span className="font-normal text-muted-foreground">未设置</span>}
                  </p>
                )}
              </div>
            </div>
          )}

          {rateSettings.length > 0 && (
            <div className="py-5 space-y-3">
              <div>
                <p className="text-sm font-medium text-foreground">默认加价比例（A / B / C / D 档）</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  新建商品或成套商品时按「进价 × (1 + 加价率 / 100)」自动推算四档参考售价。
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {rateSettings.map(s => {
                  const val = form[s.key_name] ?? ''
                  return (
                    <div key={s.key_name} className="rounded-lg border border-border bg-muted/20 p-3.5 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        {editing ? (
                          <Label htmlFor={`company-${s.key_name}`} className="font-medium">{s.label}</Label>
                        ) : (
                          <span className="text-sm font-medium text-foreground">{s.label}</span>
                        )}
                        <span className="text-xs text-muted-foreground tabular-nums">
                          进价 ¥100 → <strong className="font-semibold text-foreground">{previewMarkupPrice(val)}</strong>
                        </span>
                      </div>
                      {editing ? (
                        <div className="relative max-w-[180px]">
                          <Input
                            id={`company-${s.key_name}`}
                            type="number"
                            min={0}
                            max={1000}
                            step="0.1"
                            value={val}
                            onChange={e => setForm(p => ({ ...p, [s.key_name]: e.target.value }))}
                            disabled={!canUpdate}
                            className="pr-8 tabular-nums"
                          />
                          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">%</span>
                        </div>
                      ) : (
                        <p className="text-lg font-semibold text-foreground tabular-nums">
                          {val.trim() ? `${val}%` : <span className="text-sm font-normal text-muted-foreground">未设置</span>}
                        </p>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </section>
    )
  }

  return (
    <div className="desktop-page-sample settings-page-sample space-y-5">
      <PageHeader
        title="公司信息"
        description={
          !canUpdate
            ? <>当前账号无修改权限。{isDirty && '有未保存的更改，关闭标签前请先保存。'}</>
            : isDirty
              ? '有未保存的更改，关闭标签前请先保存。'
              : editing
                ? '正在编辑企业资料与业务参数，保存后立即对全公司生效并回到查看状态。'
                : '维护企业工商、联系、开票资料、公司 Logo 及默认仓库与加价比例。'
        }
        status={editing ? <><EditModeBadge /><UnsavedBadge show={isDirty} /></> : undefined}
        actions={canUpdate ? (
          editing ? (
            <>
              <Button variant="outline" onClick={requestCancelEdit} disabled={save.isPending}>取消编辑</Button>
              <Button onClick={handleSave} loading={save.isPending}>{save.isPending ? '保存中…' : '保存修改'}</Button>
            </>
          ) : (
            <Button variant="outline" onClick={startEdit}>编辑</Button>
          )
        ) : null}
      />

      <div className="sample-settings-grid" data-editing={editing}>
        {/* 品牌标识 */}
        <section className="sample-settings-card" aria-label="品牌标识">
          <header>
            <h2 className="inline-flex items-center gap-1.5">
              <Building2 className="size-4 text-muted-foreground" aria-hidden="true" />
              品牌标识
            </h2>
            <span className="sample-settings-count">公司 Logo</span>
          </header>
          <div className="sample-settings-brand flex flex-col gap-4 sm:flex-row sm:items-start">
            <div
              className={`sample-logo-preview shrink-0 ${
                logo?.url && !logoImgFailed ? '!w-[min(100%,260px)] !border-solid !bg-white text-neutral-900' : ''
              }`}
            >
              {logo?.url && !logoImgFailed ? (
                <img
                  src={logo.url}
                  alt="公司 Logo 预览"
                  className="h-full w-full object-contain p-2"
                  onError={() => setLogoImgFailed(true)}
                />
              ) : (
                <span className="px-2 text-center text-xs text-muted-foreground">未设置</span>
              )}
            </div>
            <div className="min-w-0 flex-1 space-y-2.5">
              <p className="max-w-2xl text-sm leading-6 text-muted-foreground">
                默认单据使用这里的 Logo、企业全称、联系人、电话和地址。支持 {LOGO_FRIENDLY}，图片不超过 2 MB。
              </p>
              {canUpdate && (
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={handleLogoFile}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    loading={upload.isPending}
                    onClick={() => fileRef.current?.click()}
                  >
                    {!upload.isPending && <Upload className="size-3.5" aria-hidden="true" />}
                    {upload.isPending ? '上传中…' : (logo?.url ? '更换 Logo' : '上传 Logo')}
                  </Button>
                  {logo?.updatedAt && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      上次更新：{logo.updatedAt}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>

        {settingsError ? (
          <QueryErrorState
            error={settingsErrObj}
            onRetry={() => void refetchSettings()}
            title="公司信息读取失败"
            description="当前无法加载企业资料与业务参数，请点击重试。"
            compact
          />
        ) : settingsLoading ? (
          <section className="sample-settings-card" aria-label="正在加载公司信息">
            <div className="space-y-3 py-5">
              <div className="h-4 w-36 rounded bg-muted motion-safe:animate-pulse" />
              <div className="h-9 w-full max-w-xl rounded bg-muted motion-safe:animate-pulse" />
              <div className="h-9 w-full max-w-lg rounded bg-muted motion-safe:animate-pulse" />
            </div>
          </section>
        ) : sections.map(section => {
          if (section.id === 'business') return renderBusinessSection(section.items)
          return (
            <section key={section.id} className="sample-settings-card" aria-label={section.title}>
              <header>
                <h2>{section.title}</h2>
                <span className="sample-settings-count tabular-nums">{section.items.length} 项</span>
              </header>
              <div className="sample-settings-fields divide-y divide-border">
                {section.items.map(renderStandardField)}
              </div>
            </section>
          )
        })}
      </div>

      <ConfirmDialog
        open={discardOpen}
        title="放弃未保存的修改？"
        description="您对企业资料或业务参数的修改尚未保存，确定放弃并恢复原值吗？"
        confirmText="放弃修改"
        cancelText="继续编辑"
        variant="destructive"
        onCancel={() => setDiscardOpen(false)}
        onConfirm={confirmCancelEdit}
      />
    </div>
  )
}
