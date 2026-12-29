import { InlineHelp } from '@/components/shared/CompactDisclosure'
import { getWorkspaceListPath } from '@/lib/workspaceListNavigation'
import { ProductPriceHistory } from './ProductPriceHistory'
import { ProductSupplyOverviewSection } from './ProductSupplyOverviewSection'
import { SectionCard } from '@/components/shared/SectionCard'
/**
 * ProductFormPage — 统一商品新建 / 编辑页面（普通商品 + 成套配件同容器）
 *
 * 路由：
 *   /products/new         → 新建模式（页内切换 普通商品 P / 成套配件 K）
 *   /products/:id         → 普通商品编辑模式
 *   /products/kit/:id     → 成套配件编辑模式
 */

import { useState, useContext, useEffect, useId, useRef, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { toast } from '@/lib/toast'
import { createRequestKey } from '@/lib/requestKey'
import { qtyStep } from '@/lib/qtyStep'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { confirmDirtyLeave } from '@/lib/unsavedChanges'
import { usePermission } from '@/hooks/usePermission'
import { useWorkspaceTabTitle } from '@/hooks/useWorkspaceTabTitle'
import { useGlobalPolicyWriteCapability } from '@/hooks/useGlobalPolicyWriteCapability'
import { PERMISSIONS } from '@/lib/permission-codes'
import { ActionBar } from '@/components/shared/ActionBar'
import { EditModeBadge, UnsavedBadge } from '@/components/shared/EditModeBadge'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { useProduct, useCreateProduct, useUpdateProduct } from '@/hooks/useProducts'
import { LimitedInput } from '@/components/shared/LimitedInput'
import { getSettingsApi } from '@/api/settings'
import { ApiClientError } from '@/api/client'
import { CategoryFinder, SupplierFinder } from '@/components/finder'
import { PickerField } from '@/components/shared/PickerField'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import KitEditor from '@/pages/kits/KitEditor'
import type { FinderResult } from '@/types/finder'

const DEFAULT_RATES = { A: 10, B: 20, C: 30, D: 40 }
type AuxUnit = { unitName: string; conversionRate: string }
const EMPTY_FORM = { name: '', categoryId: null as number | null, supplierId: null as number | null, unit: '', spec: '', color: '', costPrice: '' as string, salePriceA: '' as string, salePriceB: '' as string, salePriceC: '' as string, salePriceD: '' as string, remark: '', articleNumber: '', allowDecimalQty: false, safetyStock: '' as string, reorderPoint: '' as string, isActive: true, units: [] as AuxUnit[] }

function profitRate(cost: number, sale: number): number | null {
  if (sale <= 0 || !Number.isFinite(cost) || !Number.isFinite(sale)) return null
  return Math.round((sale - cost) / sale * 10000) / 100
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <SectionCard title={title} compact>{children}</SectionCard>
}

type ProductFormKind = 'ordinary' | 'kit'

function ProductKindSwitcher({ value, onChange }: { value: ProductFormKind; onChange: (next: ProductFormKind) => void }) {
  const options: { value: ProductFormKind; label: string; hint: string }[] = [
    { value: 'ordinary', label: '普通商品', hint: 'P 编码 · 独立库存与采购' },
    { value: 'kit', label: '成套配件', hint: 'K 编码 · 固定组件组合销售' },
  ]
  return (
    <Section title="商品类型">
      <div className="flex flex-wrap gap-3" role="radiogroup" aria-label="商品类型">
        {options.map(option => {
          const active = value === option.value
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onChange(option.value)}
              className={`flex flex-col items-start rounded-lg border px-4 py-2.5 text-left transition-colors ${
                active
                  ? 'border-primary bg-primary/5 text-foreground shadow-xs'
                  : 'border-border bg-background text-muted-foreground hover:border-muted-foreground/40 hover:text-foreground'
              }`}
            >
              <span className="text-sm font-medium">{option.label}</span>
              <span className="mt-0.5 text-xs text-muted-foreground">{option.hint}</span>
            </button>
          )
        })}
      </div>
    </Section>
  )
}

export default function ProductFormPage() {
  const tabPath = useContext(TabPathContext) || ''
  const location = useLocation()
  const navigate = useNavigate()
  const { can } = usePermission()
  const effectivePath = tabPath || `${location.pathname}${location.search}`
  const [pathname, rawSearch = ''] = effectivePath.split('?')
  const isNew = pathname === '/products/new'
  const isKitEdit = /^\/products\/kit\/\d+$/.test(pathname)
  const kitEditId = isKitEdit ? Number(pathname.split('/').pop()) : null
  const editId = !isNew && !isKitEdit ? Number(pathname.split('/').pop()) || null : null
  const initialKind: ProductFormKind = new URLSearchParams(rawSearch).get('type') === 'kit' ? 'kit' : 'ordinary'
  const [productKind, setProductKind] = useState<ProductFormKind>(initialKind)

  function closeTab() {
    const { removeTab: rmTab } = useWorkspaceStore.getState()
    if (tabPath) rmTab(tabPath)
    navigate(getWorkspaceListPath('/products'))
  }

  if (isKitEdit && kitEditId) {
    if (!can(PERMISSIONS.PRODUCT_VIEW)) {
      return <EmptyState variant="no-permission" title="无权查看商品" />
    }
    return <KitEditor key={`kit-${kitEditId}`} mode="page" id={kitEditId} onClose={closeTab} />
  }

  if (isNew && productKind === 'kit') {
    if (!can(PERMISSIONS.PRODUCT_CREATE)) {
      return <EmptyState variant="no-permission" title="无权新增商品" />
    }
    return (
      <KitEditor
        key="kit-new"
        mode="page"
        id="new"
        headerExtra={<ProductKindSwitcher value={productKind} onChange={setProductKind} />}
        onClose={closeTab}
        onSaved={() => closeTab()}
      />
    )
  }

  return (
    <OrdinaryProductForm
      tabPath={tabPath}
      isNew={isNew}
      editId={editId}
      closeTab={closeTab}
      headerExtra={isNew ? <ProductKindSwitcher value={productKind} onChange={setProductKind} /> : undefined}
    />
  )
}

function OrdinaryProductForm({
  tabPath,
  isNew,
  editId,
  closeTab,
  headerExtra,
}: {
  tabPath: string
  isNew: boolean
  editId: number | null
  closeTab: () => void
  headerExtra?: ReactNode
}) {
  const fieldId = useId()
  function jumpTo(target: HTMLElement | null) {
    target?.focus({ preventScroll: true })
    target?.scrollIntoView?.({ block: 'start' })
  }
  function invalidField(field: string, message: string) {
    toast.warning(message)
    const target = document.getElementById(`${fieldId}-${field}`)
    target?.focus({ preventScroll: true })
    target?.scrollIntoView?.({ block: 'center' })
  }
  const prices = useRef<HTMLDivElement>(null)
  const stock = useRef<HTMLDivElement>(null)
  const isEdit = !!editId
  const { can } = usePermission()
  const canOpen = can(isNew ? PERMISSIONS.PRODUCT_CREATE : PERMISSIONS.PRODUCT_VIEW)
  const canSave = can(isNew ? PERMISSIONS.PRODUCT_CREATE : PERMISSIONS.PRODUCT_UPDATE)
  const canReadPriceRates = canOpen && canSave && can(PERMISSIONS.SETTINGS_VIEW)
  const globalPolicy = useGlobalPolicyWriteCapability(canOpen && canSave)

  const navigate = useNavigate()
  const [submitting, setSubmitting] = useState(false)
  const fieldsDisabled = submitting || !canSave
  const [changeReason, setChangeReason] = useState('')
  const changeIntent = useRef<{body:string;requestKey:string}|null>(null)

  // 编辑页每次真正打开都取一次服务端最新数据（不靠 5min 内的 fresh 缓存，否则关闭重开拿旧 revision）。
  // `isFetchedAfterMount` 用于判断「本次挂载后的取数是否已完成」：在它之前不得用缓存旧值初始化表单。
  const { data: product, error, isError, refetch, isFetchedAfterMount } =
    useProduct(canOpen ? editId || 0 : 0, { refetchOnMount: 'always' })
  useWorkspaceTabTitle(canOpen && isFetchedAfterMount && !isError ? product?.code : undefined)

  const [categoryFinderOpen, setCategoryFinderOpen] = useState(false)
  const [categoryName, setCategoryName] = useState('')
  const [supplierFinderOpen, setSupplierFinderOpen] = useState(false)
  const [supplierName, setSupplierName] = useState('')
  const [priceRates, setPriceRates] = useState<typeof DEFAULT_RATES | null>(null)

  useEffect(() => {
    if (!canReadPriceRates) return
    let current = true
    getSettingsApi({ skipGlobalError: true }).then(r => {
      if (!current) return
      const map = r?.map ?? {}
      setPriceRates({
        A: Number(map.price_rate_a?.value ?? DEFAULT_RATES.A),
        B: Number(map.price_rate_b?.value ?? DEFAULT_RATES.B),
        C: Number(map.price_rate_c?.value ?? DEFAULT_RATES.C),
        D: Number(map.price_rate_d?.value ?? DEFAULT_RATES.D),
      })
    }).catch(() => {})
    return () => { current = false }
  }, [canReadPriceRates])

  // 表单初始值 =「本次打开（挂载后首次取数**成功**返回）时的服务端数据」快照。
  // 它与提交基线 revision 同源，并且**不随后台 refetch 变化**：
  //  - 后台刷新不会抹掉未保存草稿；
  //  - 也不会把「服务端数据变了」误判成「用户改过」（原缺陷：拿随 product 重算的初始值比较 isDirty）。
  type FormState = typeof EMPTY_FORM
  const [draft, setForm] = useState<FormState>(() => (isEdit ? { ...EMPTY_FORM } : EMPTY_FORM))
  const [baseline, setBaseline] = useState<FormState | null>(isEdit ? null : EMPTY_FORM)
  const form = !canSave && baseline ? baseline : draft

  // 以「商品 id + 本次取数完成」为界初始化一次。后台 refetch（同一 id）不再进入 ⇒ 草稿与 dirty 基线都保住。
  // 编辑页必须等本次新数据返回后才初始化：不能用 fresh 缓存旧值抢先渲染（否则会拿旧 revision 提交）。
  const initedProductIdRef = useRef<number | null>(null)
  useEffect(() => {
    if (!isEdit) return
    if (!product || isError || !isFetchedAfterMount) return
    if (initedProductIdRef.current === product.id) return
    const snapshot: FormState = {
      name: product.name,
      categoryId: product.categoryId,
      supplierId: product.supplierId,
      unit: product.unit,
      spec: product.spec ?? '',
      color: product.color ?? '',
      costPrice: product.costPrice != null ? String(product.costPrice) : '',
      allowDecimalQty: product.allowDecimalQty !== false,
      safetyStock: product.safetyStock != null ? String(product.safetyStock) : '',
      reorderPoint: product.reorderPoint != null ? String(product.reorderPoint) : '',
      salePriceA: product.salePriceA != null ? String(product.salePriceA) : '',
      salePriceB: product.salePriceB != null ? String(product.salePriceB) : '',
      salePriceC: product.salePriceC != null ? String(product.salePriceC) : '',
      salePriceD: product.salePriceD != null ? String(product.salePriceD) : '',
      remark: product.remark ?? '',
      articleNumber: product.articleNumber ?? '',
      isActive: product.isActive,
      units: (product.units ?? []).filter(u => !u.isBase).map(u => ({ unitName: u.unitName, conversionRate: String(u.conversionRate) })),
    }
    setForm(snapshot)
    setBaseline(snapshot)
    formRevisionRef.current = product.revision   // 与表单初始值同源（见 formRevisionRef 注释）
    setCategoryName(product.categoryName || '')
    setSupplierName(product.supplierName || '')
    initedProductIdRef.current = product.id
  }, [product, isEdit, isError, isFetchedAfterMount])

  const set = (k: string, v: unknown) => {
    if (!fieldsDisabled) setForm(f => ({ ...f, [k]: v }))
  }

  // 辅助计量单位（文档 03）：基本单位即 form.unit（率恒 1），此处维护辅助单位列表
  const addUnit = () => setForm(f => ({ ...f, units: [...f.units, { unitName: '', conversionRate: '' }] }))
  const removeUnit = (i: number) => setForm(f => ({ ...f, units: f.units.filter((_, idx) => idx !== i) }))
  const setUnit = (i: number, k: keyof AuxUnit, v: string) => setForm(f => ({ ...f, units: f.units.map((u, idx) => idx === i ? { ...u, [k]: v } : u) }))

  function handleCategoryConfirm(cat: { id: number; name: string }) {
    if (fieldsDisabled) return
    set('categoryId', cat.id)
    setCategoryName(cat.name)
  }

  function handleSupplierConfirm(result: FinderResult) {
    if (fieldsDisabled) return
    set('supplierId', result.id)
    setSupplierName(result.name)
    setSupplierFinderOpen(false)
  }

  const { mutateAsync: create } = useCreateProduct()
  const { mutateAsync: update } = useUpdateProduct()
  // 版本冲突（迁移 264）：只标记状态，提示条 + 保留草稿；**不**自动刷新详情（会抹草稿）
  const [conflict, setConflict] = useState(false)
  // 编辑基线（迁移 264）：提交用的 revision 必须与 `form` 的初始值**同源**。
  // 若直接用 render 时最新的 `product?.revision`，会出现「query 已后台更新（新 revision）但
  // useEffect 尚未重置表单」的窗口 ⇒ 用**新 revision + 旧草稿值**提交，绕过 CAS。
  // 故把它与 `setForm(initialForm)` 放在同一处设置，提交时读基线而非实时数据。
  const formRevisionRef = useRef<number | undefined>(undefined)

  // 是否改过：与**本次打开时的快照基线**比较；后台 refetch 不改基线，故不会误报「未保存」
  const isDirty = canOpen && canSave && baseline !== null && JSON.stringify(draft) !== JSON.stringify(baseline)
  useDirtyGuard(tabPath, isDirty || (canOpen && canSave && !!changeReason.trim()))

  const rates = canReadPriceRates ? priceRates : null

  const priceLevels = [
    { key: 'A', field: 'salePriceA' as const },
    { key: 'B', field: 'salePriceB' as const },
    { key: 'C', field: 'salePriceC' as const },
    { key: 'D', field: 'salePriceD' as const },
  ] as const

  async function handleSubmit() {
    if (!canOpen || fieldsDisabled) return
    if (!form.categoryId) { return invalidField('category', '请选择商品分类') }
    if (!form.supplierId) { return invalidField('supplier', '请选择供应商') }
    if (!form.unit.trim()) { return invalidField('unit', '请输入单位') }
    if (!form.spec.trim()) { return invalidField('spec', '请输入型号') }
    if (!form.color.trim()) { return invalidField('color', '请输入颜色') }
    if (form.costPrice === '' || Number(form.costPrice) <= 0) { return invalidField('costPrice', '请输入大于 0 的进价') }
    const toPrice = (v: string) => v !== '' ? Number(v) : undefined
    const d = {
      name: form.name,
      categoryId: form.categoryId || undefined,
      supplierId: form.supplierId!,
      unit: form.unit,
      spec: form.spec,
      color: form.color,
      costPrice: Number(form.costPrice),
      allowDecimalQty: form.allowDecimalQty,
      ...(globalPolicy.isAllowed() ? {
        safetyStock: form.safetyStock !== '' ? Number(form.safetyStock) : null,
        reorderPoint: form.reorderPoint !== '' ? Number(form.reorderPoint) : null,
      } : {}),
      salePriceA: toPrice(form.salePriceA),
      salePriceB: toPrice(form.salePriceB),
      salePriceC: toPrice(form.salePriceC),
      salePriceD: toPrice(form.salePriceD),
      remark: form.remark || undefined,
      articleNumber: form.articleNumber || undefined,
      units: form.units.filter(u => u.unitName.trim() !== '').map(u => ({ unitName: u.unitName.trim(), conversionRate: Number(u.conversionRate) })),
    }
    // 编辑乐观锁（迁移 264）：基线未就绪（本次取数尚未成功返回）时**不允许提交**——
    // 类型上 `revision` 必填，运行时若拿到 undefined 会发出错误版本；也不能拿缓存旧值提交。
    if (editId && (!Number.isInteger(formRevisionRef.current) || baseline === null)) {
      toast.warning('商品数据尚未加载完成，请稍候再保存')
      return
    }
    setSubmitting(true)
    try {
      if (editId) {
        // 用**基线 revision**（与表单初始值同源），而不是 render 时的 `product.revision`——
        // 否则「query 后台更新但表单还没重置」时会用新版本提交旧草稿而绕过 CAS。
        const data = { ...d, changeReason: changeReason.trim() || null, isActive: form.isActive, revision: formRevisionRef.current as number }
        const body = JSON.stringify(data)
        if (!changeIntent.current || changeIntent.current.body !== body) changeIntent.current = {body,requestKey:createRequestKey('product.update')}
        await update({ id: editId, data, requestKey:changeIntent.current.requestKey })
        toast.success('商品已更新')
      } else {
        await create(d)
        toast.success('商品已创建')
      }
      closeTab()
    } catch (e: unknown) {
      // 提示**只由一个入口发**：全局拦截器已按后端 message 统一 `toast.error`
      // （含 409 `PRODUCT_VERSION_CONFLICT` 的「该商品已被他人修改，请刷新后重新编辑」），
      // 这里**不再重复 toast**，否则会双重报错。
      const code = (e as { code?: string } | null)?.code
      if (code === 'PRODUCT_VERSION_CONFLICT') {
        // 版本冲突：**保留草稿**——不关闭页面、**不** invalidate 详情。
        // （刷新详情会让下面的 useEffect 用 initialForm 覆盖未保存的输入。）
        // 只把冲突显式呈现给用户，由他决定复制内容后关闭重开。
        setConflict(true)
        return
      }
      // 其它错误同样交给全局提示，避免双重报错
    } finally {
      setSubmitting(false)
    }
  }

  function handleBackToList() {
    confirmDirtyLeave({
      isDirty: isDirty || (canOpen && canSave && !!changeReason.trim()),
      willNavigate: true,
      proceed: closeTab,
    })
  }

  if (!canOpen || (error instanceof ApiClientError && error.status === 403)) {
    return <EmptyState variant="no-permission" title={isNew ? '无权新增商品' : '无权查看商品'} />
  }

  // 编辑页：**本次取数成功返回前**不渲染表单——不用 fresh 缓存旧值冒充"最新数据"，
  // 否则用户会以为看到的就是最新价，直接保存又反复 409、无从恢复。
  // 注意 `isFetchedAfterMount` 在**失败后也会变 true**，故必须叠加 `isError` 才拦住错误快照初始化；
  // 且整页错误态只在**尚未拿到基线**时使用——已初始化后后台刷新失败要保持草稿（见下方提示条）。
  if (isEdit && isError && baseline === null) {
    return (
      <div className="py-8" role="alert">
        <QueryErrorState
          title="最新商品信息加载失败"
          description="最新商品信息加载失败，请重试。"
          error={error}
          onRetry={() => { void refetch() }}
        />
      </div>
    )
  }
  // 本次取数已完成但仍无数据（接口成功返回空）⇒ 商品不存在；否则视为仍在加载
  if (isEdit && isFetchedAfterMount && !product) {
    return <EmptyState variant="no-data" title="商品不存在" description="" />
  }
  if (isEdit && (!product || !isFetchedAfterMount)) {
    return (
      <div role="status" className="flex h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />正在加载最新商品数据…
      </div>
    )
  }

  return (
    <div className="desktop-entry-controls flex flex-col gap-4">
      {canSave && conflict && (
        // 冲突提示：**保留草稿**（不自动刷新详情，否则会抹掉未保存输入）
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
          <p className="font-medium text-destructive-ink">该商品已被他人修改，本次修改未保存</p>
          <p className="mt-1 text-xs text-muted-foreground">
            当前填写内容仍在。请先复制需要保留的内容，关闭本页重新打开，核对最新价格后再编辑。
          </p>
        </div>
      )}
      {isEdit && isError && baseline !== null && (
        // 已初始化后的后台刷新失败：**保留当前表单与草稿**，只提示"看到的可能不是最新"，并提供重试。
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
          <p className="font-medium text-destructive-ink">最新数据刷新失败</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {canSave ? '当前填写内容仍在。保存时若提示已被修改，请复制需要保留的内容后关闭重开核对。' : '当前显示上次读取的商品资料。'}
          </p>
          <Button variant="outline" size="sm" className="mt-2" onClick={() => { void refetch() }}>重试</Button>
        </div>
      )}
      <ActionBar
        title={isNew ? '新增商品' : canSave ? '编辑商品' : '查看商品'}
        description={canSave ? '维护商品规格、单位与价格。' : '当前账号只能查看商品资料。'}
        subtitle={isEdit || isDirty ? (
          <>
            {isEdit && <SoftStatusLabel label="普通商品" tone="draft" />}
            {isEdit && canSave && <EditModeBadge />}
            {isEdit && product
              ? <span className="text-sm text-muted-foreground">编码：<code className="font-mono">{product.code}</code></span>
              : null}
            <UnsavedBadge show={isDirty} />
          </>
        ) : undefined}
        rightActions={
          <>
            <Button type="button" variant="ghost" onClick={() => jumpTo(prices.current)}>销售价格</Button>
            <Button type="button" variant="ghost" onClick={() => jumpTo(stock.current)}>库存策略</Button>
            <Button type="button" variant="outline" onClick={handleBackToList} disabled={submitting}>
              {canSave ? '取消' : '返回列表'}
            </Button>
            {canSave && <Button onClick={handleSubmit} disabled={submitting || !form.name} className="gap-1.5">
              {submitting
                ? <><Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />保存中…</>
                : (isEdit ? '保存修改' : '保存')}
            </Button>}
          </>
        }
      />

      {headerExtra}

      <Section title="基本信息">
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-x-6 gap-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-name`}>名称{canSave && ' *'}</Label>
            <Input id={`${fieldId}-name`} value={form.name} onChange={e => set('name', e.target.value)} disabled={fieldsDisabled} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={canSave ? `${fieldId}-category` : undefined}>分类{canSave && ' *'}</Label>
            {canSave ? (
              <>
                <PickerField
                  id={`${fieldId}-category`}
                  value={categoryName}
                  placeholder="点击选择分类…"
                  onOpen={() => setCategoryFinderOpen(true)}
                  onDoubleClick={() => { setCategoryFinderOpen(false); navigate('/categories') }}
                  disabled={fieldsDisabled}
                />
                <CategoryFinder
                  open={categoryFinderOpen}
                  onClose={() => setCategoryFinderOpen(false)}
                  onConfirm={handleCategoryConfirm}
                  value={form.categoryId}
                  leafOnly
                />
              </>
            ) : <p className="text-sm">{product?.categoryName || '—'}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={canSave ? `${fieldId}-supplier` : undefined}>供应商{canSave && ' *'}</Label>
            {canSave ? (
              <>
                <PickerField
                  id={`${fieldId}-supplier`}
                  value={supplierName}
                  placeholder="点击选择供应商…"
                  onOpen={() => setSupplierFinderOpen(true)}
                  onDoubleClick={() => { setSupplierFinderOpen(false); navigate('/suppliers') }}
                  disabled={fieldsDisabled}
                />
                <SupplierFinder
                  open={supplierFinderOpen}
                  onClose={() => setSupplierFinderOpen(false)}
                  onConfirm={handleSupplierConfirm}
                />
              </>
            ) : <p className="text-sm">{product?.supplierName || '—'}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-unit`}>单位{canSave && ' *'}</Label>
            <Input id={`${fieldId}-unit`} value={form.unit} onChange={e => set('unit', e.target.value)} disabled={fieldsDisabled} placeholder={canSave ? '例如：个、箱、kg' : undefined} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-spec`}>型号{canSave && ' *'}</Label>
            <Input id={`${fieldId}-spec`} value={form.spec} onChange={e => set('spec', e.target.value)} disabled={fieldsDisabled} maxLength={100} placeholder={canSave ? '商品型号' : undefined} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-color`}>颜色{canSave && ' *'}</Label>
            <Input id={`${fieldId}-color`} value={form.color} onChange={e => set('color', e.target.value)} disabled={fieldsDisabled} maxLength={30} placeholder={canSave ? '商品颜色' : undefined} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-articleNumber`}>供应商型号</Label>
            <Input id={`${fieldId}-articleNumber`} value={form.articleNumber} onChange={e => set('articleNumber', e.target.value)} disabled={fieldsDisabled} maxLength={100} placeholder={canSave ? '供应商给的商品型号（选填）' : undefined} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-costPrice`}>进价{canSave && ' *'}</Label>
            <Input id={`${fieldId}-costPrice`} type="number" step="0.01" min="0.01" value={form.costPrice} onChange={e => set('costPrice', e.target.value)} disabled={fieldsDisabled} />
            {isEdit && product?.avgCost != null && product.avgCost > 0 && (
              <p className="text-xs text-muted-foreground tabular-nums">当前不含税移动均价：{Number(product.avgCost).toFixed(4)} 元</p>
            )}
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium leading-none">数量规则</p>
            <label className="flex min-h-9 items-center gap-2 text-sm">
              <input type="checkbox" className="h-4 w-4 accent-primary" checked={form.allowDecimalQty}
                onChange={e => set('allowDecimalQty', e.target.checked)} disabled={fieldsDisabled} />
              <span>允许小数数量</span>
            </label>
          </div>
        </div>
      </Section>

      <Section title="计量单位">
        <p className="mb-2 text-xs text-muted-foreground">
          库存与结算按基本单位{form.unit.trim() && `（${form.unit.trim()}）`}记数。
          <InlineHelp label="辅助单位换算">采购、销售可按箱或托录入，换算数量须为大于 1 的正整数，如 1 箱 = 12 {form.unit.trim() || '件'}。收货和出库仍按基本单位记数。</InlineHelp>
        </p>
        <div className="space-y-2">
          {!canSave && form.units.length === 0 && <p className="text-sm text-muted-foreground">未配置辅助单位（默认只按基本单位记数）。</p>}
          {form.units.map((u, i) => (
            <div key={i} className="flex items-center gap-2">
              <Input aria-label={`辅助单位 ${i + 1} 名称`} value={u.unitName} onChange={e => setUnit(i, 'unitName', e.target.value)} disabled={fieldsDisabled} maxLength={20} placeholder="单位名，如 箱" className="w-32" />
              <span className="text-sm text-muted-foreground">1 {u.unitName.trim() || '箱'} =</span>
              <Input aria-label={`辅助单位 ${i + 1} 换算数量`} type="number" min="2" step="1" value={u.conversionRate} onChange={e => setUnit(i, 'conversionRate', e.target.value)} disabled={fieldsDisabled} placeholder="12" className="w-24 text-right tabular-nums" />
              <span className="text-sm text-muted-foreground">{form.unit.trim() || '基本单位'}</span>
              {canSave && <Button type="button" variant="ghost" size="sm" className="text-destructive-ink" onClick={() => removeUnit(i)} disabled={fieldsDisabled}>删除</Button>}
            </div>
          ))}
          {canSave && <Button type="button" variant="outline" size="sm" onClick={addUnit} disabled={fieldsDisabled || !form.unit.trim()}>+ 增加辅助单位</Button>}
        </div>
      </Section>

      <div ref={prices} tabIndex={-1} aria-label="销售价格" className="scroll-mt-24 rounded-lg focus-visible:ring-2 focus-visible:ring-ring">
        <Section title="销售价格">
          {canSave && <p className="mb-3 text-xs text-muted-foreground">留空则按系统加价比例自动生成。{rates && <InlineHelp label="加价比例">{`价格A +${rates.A}%  B +${rates.B}%  C +${rates.C}%  D +${rates.D}%`}</InlineHelp>}</p>}
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-x-6 gap-y-4">
            {priceLevels.map(item => {
              const cost = Number(form.costPrice || 0)
              const sale = Number(form[item.field] || 0)
              const margin = profitRate(cost, sale)
              return (
                <div key={item.key} className="space-y-1.5">
                  <Label htmlFor={`${fieldId}-price-${item.key}`}>价格{item.key}</Label>
                  <Input id={`${fieldId}-price-${item.key}`}
                    type="number" step="0.01" min="0.01"
                    value={form[item.field]}
                    onChange={e => set(item.field, e.target.value)}
                    disabled={fieldsDisabled}
                    placeholder={rates && Number.isFinite(cost) ? (cost * (1 + rates[item.key] / 100)).toFixed(2) : '—'}
                  />
                  {margin != null && (
                    <p className={`text-xs tabular-nums ${margin >= 0 ? 'text-success-ink' : 'text-destructive-ink'}`}>
                      利润率 {margin}%
                    </p>
                  )}
                </div>
              )
            })}
          </div>
          {isEdit && (
            // §18 可见性修复（2026-09-27）：只读展示标签使用的原始 sale_price（labelSalePrice）。
            // 不提供任何写入入口。写入面的准确表述（勿简写成「只由审批写」）：
            //   **新建时按价格A初始化 → 普通商品编辑不写它 → 改价审批可把它调成与 A 不同的值**。
            // 订单报价按客户等级价或该客户的专属价目表，与本值无关。
            <div className="mt-4 border-t pt-3">
              <div className="flex items-baseline gap-2 text-sm">
                <span className="text-muted-foreground">销售价（标签使用，改价审批维护）</span>
                <span className="font-medium tabular-nums">
                  {product?.labelSalePrice != null ? Number(product.labelSalePrice).toFixed(2) : '—'}
                </span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                只读：该价印在商品标签上，由改价审批维护，不在此处修改。订单报价按客户等级价（上方「价格A~D」）或该客户的专属价目表，与这里的标签销售价无关。
              </p>
            </div>
          )}
        </Section>
      </div>

      {editId && canSave && (
        <label className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">变更原因（选填）</span>
          <Input value={changeReason} onChange={e => setChangeReason(e.target.value)} maxLength={500} disabled={fieldsDisabled} className="h-9 min-w-48 flex-1" placeholder="本次改价的说明" />
        </label>
      )}
      {editId && <ProductPriceHistory id={editId} />}
      {editId && <ProductSupplyOverviewSection productId={editId} unit={form.unit || product?.unit || ''} />}
      <div ref={stock} tabIndex={-1} aria-label="库存策略" className="scroll-mt-24 rounded-lg focus-visible:ring-2 focus-visible:ring-ring">
        <Section title="库存策略">
          <p className="mb-3 text-xs text-muted-foreground">{globalPolicy.allowed ? '全局默认（所有仓库）。留空不启用；按仓覆盖请到「补货建议」。' : '全局默认只读；仅不限仓管理账号可修改。'}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-4">
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-safetyStock`}>安全库存</Label>
              <Input id={`${fieldId}-safetyStock`} quantity type="number" step={qtyStep(form.allowDecimalQty)} min="0" value={globalPolicy.allowed ? form.safetyStock : isEdit ? product?.safetyStock ?? '' : ''}
                onChange={e => set('safetyStock', e.target.value)} disabled={fieldsDisabled || !globalPolicy.allowed}
                placeholder="低于此为紧急缺货风险" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-reorderPoint`}>补货点</Label>
              <Input id={`${fieldId}-reorderPoint`} quantity type="number" step={qtyStep(form.allowDecimalQty)} min="0" value={globalPolicy.allowed ? form.reorderPoint : isEdit ? product?.reorderPoint ?? '' : ''}
                onChange={e => set('reorderPoint', e.target.value)} disabled={fieldsDisabled || !globalPolicy.allowed}
                placeholder="可用+在途 低于此即出现在补货建议" />
            </div>
          </div>
        </Section>
      </div>

      <Section title="其他">
        <div className="space-y-1.5">
          <Label htmlFor={canSave ? `${fieldId}-remark` : undefined}>备注</Label>
          {canSave ? <LimitedInput id={`${fieldId}-remark`} maxLength={30} value={form.remark} onChange={e => set('remark', e.target.value)} disabled={fieldsDisabled} /> : <p className="whitespace-pre-wrap break-words text-sm">{form.remark || '—'}</p>}
        </div>
        {isEdit && (
          <div className="mt-4 flex items-center gap-2">
            <input type="checkbox" id={`${fieldId}-active`} checked={form.isActive} onChange={e => set('isActive', e.target.checked)} disabled={fieldsDisabled} className="accent-primary" />
            <Label htmlFor={`${fieldId}-active`} className="cursor-pointer">启用</Label>
          </div>
        )}
      </Section>
    </div>
  )
}
