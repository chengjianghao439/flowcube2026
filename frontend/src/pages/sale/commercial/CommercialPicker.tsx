import { moveFinderFocus } from '@/lib/finderNavigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PackageSearch, Search, X } from 'lucide-react'
import { payloadClient } from '@/api/client'
import { collectAllRecords } from '@/api/allRecords'
import { commercialReadConfig } from '@/api/sale-commercial'
import type { KitReadOwner } from '@/api/kits'
import { assertKitReadOwner } from '@/hooks/useKits'
import type { CustomerAddressGuard } from '@/hooks/useCustomerAddresses'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { useAuthStore } from '@/store/authStore'
import { hasPermission } from '@/lib/permissions'
import { PERMISSIONS } from '@/lib/permission-codes'
import { cn } from '@/lib/utils'
import type { KitDefinition } from '@/types/kits'
import type { Product, ProductFinderResult } from '@/types/products'
import type { Category } from '@/types/categories'
import type { PaginatedData } from '@/types'
import { AppDialog } from '@/components/shared/AppDialog'
import { ResizableTable } from '@/components/shared/ResizableTable'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { VirtualTableBody, VIRTUAL_TABLE_THRESHOLD } from '@/components/shared/VirtualTableBody'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { FinderCategorySidebar } from '@/components/finder/FinderCategorySidebar'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import type { CommercialDraftRow } from './commercialDraft'

interface SelectableKit extends KitDefinition {
  selectable: boolean
  disabledReasons: { message: string }[]
  standaloneCompleteSetsByCurrentStock: number
}
type PickerItem = SelectableKit | ProductFinderResult
type PickerKind = 'all' | 'ordinary' | 'kit'
const BATCH_SIZE = 100
const TYPE_FILTER_OPTIONS: { value: PickerKind; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'ordinary', label: '普通商品' },
  { value: 'kit', label: '成套配件' },
]

function itemKey(item: PickerItem): string {
  return 'version' in item ? `kit:${item.id}` : `ordinary:${item.id}`
}

function categoryIds(nodes: Category[], selectedId: number): Set<number> {
  for (const node of nodes) {
    if (node.id === selectedId) {
      const ids = new Set([node.id])
      const addChildren = (children: Category[]) => children.forEach(child => { ids.add(child.id); addChildren(child.children ?? []) })
      addChildren(node.children ?? [])
      return ids
    }
    const found = categoryIds(node.children ?? [], selectedId)
    if (found.size) return found
  }
  return new Set()
}

export default function CommercialPicker({ kind = 'all', warehouseId, owner, readGuard, onSelect, onClose }: {
  kind?: PickerKind
  warehouseId: number
  owner: KitReadOwner
  readGuard?: CustomerAddressGuard
  onSelect: (row: CommercialDraftRow) => void
  onClose: () => void
}) {
  const [keyword, setKeyword] = useState(''), [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState<PickerKind>(kind)
  const [categoryId, setCategoryId] = useState<number | null>(null), [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [result, setResult] = useState<PaginatedData<PickerItem> | null>(null), [error, setError] = useState(''), [selectionError, setSelectionError] = useState('')
  const [loading, setLoading] = useState(false), [selecting, setSelecting] = useState(false), [retry, setRetry] = useState(0)
  const [categories, setCategories] = useState<Category[]>([]), [categoryLoading, setCategoryLoading] = useState(false), [categoryError, setCategoryError] = useState(''), [categoryRetry, setCategoryRetry] = useState(0)
  const active = useSectionActive(), user = useAuthStore(state => state.user)
  const productPermission = hasPermission(user?.permissions, PERMISSIONS.PRODUCT_VIEW, user?.roleId)
  const categoryPermission = hasPermission(user?.permissions, PERMISSIONS.CATEGORY_VIEW, user?.roleId)
  const currentGuard = useRef(readGuard)
  currentGuard.current = readGuard
  const visible = active && productPermission && (!readGuard || readGuard.isCurrent())
  const effectiveKind: PickerKind = kind === 'all' ? typeFilter : kind
  const selectedCategory = categoryPermission ? categoryId : null
  const queryCategory = kind === 'kit' ? null : selectedCategory
  const activity = useRef({ visible, epoch: readGuard?.epoch, effectiveKind, warehouseId, owner, search, queryCategory, retry, generation: 0 })
  if (activity.current.visible !== visible || activity.current.epoch !== readGuard?.epoch || activity.current.effectiveKind !== effectiveKind || activity.current.warehouseId !== warehouseId || activity.current.owner !== owner || activity.current.search !== search || activity.current.queryCategory !== queryCategory || activity.current.retry !== retry) {
    activity.current = { visible, epoch: readGuard?.epoch, effectiveKind, warehouseId, owner, search, queryCategory, retry, generation: activity.current.generation + 1 }
  }
  const generation = activity.current.generation
  const isCurrent = useCallback(() => {
    const auth = useAuthStore.getState()
    return activity.current.visible && activity.current.generation === generation && (!currentGuard.current || currentGuard.current.isCurrent()) && hasPermission(auth.user?.permissions, PERMISSIONS.PRODUCT_VIEW, auth.user?.roleId)
  }, [generation])
  const categoryActivity = useRef({ visible, epoch: readGuard?.epoch, owner, categoryPermission, categoryRetry, generation: 0 })
  if (categoryActivity.current.visible !== visible || categoryActivity.current.epoch !== readGuard?.epoch || categoryActivity.current.owner !== owner || categoryActivity.current.categoryPermission !== categoryPermission || categoryActivity.current.categoryRetry !== categoryRetry) {
    categoryActivity.current = { visible, epoch: readGuard?.epoch, owner, categoryPermission, categoryRetry, generation: categoryActivity.current.generation + 1 }
  }
  const categoryGeneration = categoryActivity.current.generation
  const listRead = useRef<AbortController | null>(null)
  const selection = useRef<{ generation: number; controller: AbortController; delivered: boolean } | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const abort = new AbortController()
    listRead.current = abort
    setResult(null); setError(''); setSelectionError(''); setSelecting(false)
    if (!isCurrent()) { setLoading(false); return }
    setLoading(true)
    const fetchEndpoint = (endpoint: '/products/finder' | '/kits/finder') =>
      collectAllRecords((page, pageSize) => {
        assertKitReadOwner(owner)
        if (!isCurrent()) throw new DOMException('加载已取消', 'AbortError')
        return payloadClient.get<PaginatedData<PickerItem>>(endpoint, {
          ...commercialReadConfig(owner), signal: abort.signal, listMode: 'paged',
          params: { page, pageSize: pageSize ?? BATCH_SIZE, keyword: search, warehouseId, ...(queryCategory != null ? { categoryId: queryCategory } : {}) }
        }).then(value => { assertKitReadOwner(owner); if (!isCurrent()) throw new DOMException('加载已取消', 'AbortError'); return value })
      }, abort.signal)
    void (async () => {
      try {
        let data: PaginatedData<PickerItem>
        if (effectiveKind === 'all') {
          const [ordinaryData, kitData] = await Promise.all([
            fetchEndpoint('/products/finder'),
            fetchEndpoint('/kits/finder'),
          ])
          const mergedList = [...ordinaryData.list, ...kitData.list]
          data = {
            list: mergedList,
            pagination: {
              page: 1,
              pageSize: mergedList.length,
              total: (ordinaryData.pagination?.total ?? ordinaryData.list.length) + (kitData.pagination?.total ?? kitData.list.length),
            },
            truncated: Boolean(ordinaryData.truncated || kitData.truncated),
          }
        } else {
          data = await fetchEndpoint(effectiveKind === 'kit' ? '/kits/finder' : '/products/finder')
        }
        if (!abort.signal.aborted && isCurrent()) setResult(data)
      } catch (caught) {
        if (!abort.signal.aborted && isCurrent()) setError(caught instanceof Error ? caught.message : '读取失败')
      } finally {
        if (!abort.signal.aborted && isCurrent()) setLoading(false)
      }
    })()
    return () => {
      abort.abort()
      if (selection.current?.generation === generation) selection.current.controller.abort()
    }
  }, [generation, isCurrent, effectiveKind, owner, queryCategory, search, warehouseId])

  useEffect(() => {
    const abort = new AbortController()
    const current = () => {
      const auth = useAuthStore.getState()
      return categoryActivity.current.generation === categoryGeneration && activity.current.visible && (!currentGuard.current || currentGuard.current.isCurrent()) && hasPermission(auth.user?.permissions, PERMISSIONS.CATEGORY_VIEW, auth.user?.roleId)
    }
    setCategories([]); setCategoryError('')
    if (!visible || !categoryPermission) { setCategoryLoading(false); return }
    setCategoryLoading(true)
    void (async () => {
      try {
        assertKitReadOwner(owner)
        if (!current()) return
        const data = await payloadClient.get<Category[]>('/categories/tree', { ...commercialReadConfig(owner), signal: abort.signal })
        assertKitReadOwner(owner)
        if (!abort.signal.aborted && current()) setCategories(data)
      } catch (caught) {
        if (!abort.signal.aborted && current()) setCategoryError(caught instanceof Error ? caught.message : '分类读取失败')
      } finally {
        if (!abort.signal.aborted && current()) setCategoryLoading(false)
      }
    })()
    return () => abort.abort()
  }, [categoryGeneration, categoryPermission, owner, visible])

  const blockedCategory = kind === 'kit' && selectedCategory != null && (!!result?.truncated || categoryLoading || !!categoryError)
  const items = useMemo(() => {
    if (!visible || blockedCategory) return []
    const all = result?.list ?? []
    if (kind !== 'kit' || selectedCategory == null) return all
    const ids = categoryIds(categories, selectedCategory)
    return all.filter(item => item.categoryId != null && ids.has(item.categoryId))
  }, [blockedCategory, categories, kind, result, selectedCategory, visible])
  const pending = loading || selecting || keyword.trim() !== search
  const selected = selectedKey == null ? null : items.find(item => itemKey(item) === selectedKey) ?? null
  const interaction = useRef({ pending, items, blockedCategory })
  interaction.current = { pending, items, blockedCategory }
  const chooseCategory = (id: number | null) => {
    if (!isCurrent() || selecting) return
    const auth = useAuthStore.getState()
    if (id != null && !hasPermission(auth.user?.permissions, PERMISSIONS.CATEGORY_VIEW, auth.user?.roleId)) return
    setCategoryId(id); setSelectedKey(null); setSelectionError('')
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }
  const chooseType = (next: PickerKind) => {
    if (!isCurrent() || selecting || next === typeFilter) return
    setTypeFilter(next); setSelectedKey(null); setSelectionError('')
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }
  function close() {
    if (!isCurrent()) return
    listRead.current?.abort(); selection.current?.controller.abort(); onClose()
  }
  async function choose(candidate: PickerItem) {
    const key = itemKey(candidate)
    const item = interaction.current.items.find(row => itemKey(row) === key)
    if (!item || !isCurrent() || interaction.current.pending || interaction.current.blockedCategory || selection.current?.generation === generation) return
    const request = { generation, controller: new AbortController(), delivered: false }
    selection.current = request
    setSelecting(true); setSelectionError('')
    try {
      assertKitReadOwner(owner)
      const lineKey = crypto.randomUUID()
      if ('version' in item) {
        if (!item.selectable || !item.version) return
        onSelect({
          input: { kind: 'kit', lineKey, warehouseId, kitVersionId: item.currentVersionId, quantity: 1, priceSource: 'kit_default' },
          name: item.name, code: item.code, spec: item.spec, color: item.color, articleNumber: item.articleNumber, costPrice: item.costPrice,
          unit: item.unit || '套', quantity: '1', price: String(item.version.referenceUnitPrice), units: [], packagingExpressible: true,
          components: item.version.components.map(component => ({ ...component, productCode: component.productCode ?? '', productName: component.productName ?? '', unit: component.unit ?? '' }))
        })
      } else {
        const product = await payloadClient.get<Product>(`/products/${item.id}`, { ...commercialReadConfig(owner), signal: request.controller.signal })
        assertKitReadOwner(owner)
        if (!isCurrent() || request.controller.signal.aborted) return
        if (product.id !== item.id) throw new Error('商品资料已变化，请重新选择')
        onSelect({
          input: { kind: 'ordinary', lineKey, warehouseId, productId: item.id, entryUnit: item.unit, quantity: 1, priceSource: 'default' },
          name: item.name, code: item.code, spec: product.spec, color: product.color, articleNumber: product.articleNumber, costPrice: product.costPrice,
          unit: item.unit, quantity: '1', price: '', units: [], baseUnit: product.unit, allowDecimalQty: product.allowDecimalQty, packagingExpressible: true
        })
      }
      request.delivered = true
    } catch (caught) {
      if (!request.controller.signal.aborted && isCurrent()) setSelectionError(caught instanceof Error ? caught.message : '选择失败')
    } finally {
      // A delivered selection remains locked until close; old completion cannot unlock a newer request.
      if (isCurrent() && selection.current === request && !request.delivered) { selection.current = null; setSelecting(false) }
    }
  }

  const scrollToIndex = useRef<((index: number) => void) | null>(null)
  const registerScroll = useCallback((scroll: ((index: number) => void) | null) => { scrollToIndex.current = scroll }, [])
  const disabledItem = (item: PickerItem) => 'version' in item && (!item.selectable || !item.version)
  const unifiedMode = kind === 'all'
  const renderRow = (item: PickerItem, index: number) => {
    const key = itemKey(item)
    const isKit = 'version' in item, disabled = disabledItem(item)
    const price = isKit ? item.version?.referenceUnitPrice : item.salePrice
    const stock = isKit ? item.standaloneCompleteSetsByCurrentStock : item.stock
    return <tr key={key} data-finder-key={key} aria-selected={selectedKey === key} tabIndex={pending || disabled ? -1 : 0} className={cn('cursor-pointer border-b align-top text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', selectedKey === key ? 'bg-primary/[0.08] shadow-[inset_3px_0_0_hsl(var(--primary))]' : 'hover:bg-muted/40', disabled && 'cursor-not-allowed text-muted-foreground')} onClick={() => { if (isCurrent() && !pending && !disabled) setSelectedKey(key) }} onDoubleClick={() => void choose(item)} onKeyDown={event => {
      if (event.key === ' ') { event.preventDefault(); if (isCurrent() && !pending && !disabled) setSelectedKey(key) }
      if (event.key === 'Enter') { event.preventDefault(); void choose(item) }
      if (isCurrent() && !pending) moveFinderFocus(event, items, index, itemKey, scrollToIndex.current, disabledItem)
    }}>
      {unifiedMode ? (
        <>
          <td className="px-3 py-2.5 align-top">
            <ProductIdentitySummary product={item} />
            {isKit && disabled && <p className="mt-1 text-xs text-destructive-ink">{item.disabledReasons.map(reason => reason.message).join('；')}</p>}
          </td>
          <td className="px-2 py-2.5 align-top">
            <SoftStatusLabel label={isKit ? '成套' : '普通'} tone={isKit ? 'info' : 'draft'} />
          </td>
          <td className="px-2 py-2.5 align-top leading-5 text-muted-foreground">{item.unit || (isKit ? '套' : '—')}</td>
          <td className="px-3 py-2.5 text-right tabular-nums leading-5">{stock ?? '—'}</td>
          <td className="px-3 py-2.5 text-right tabular-nums leading-5">{price == null ? '—' : Number(price).toFixed(4)}</td>
        </>
      ) : (
        <>
          <td className="break-words px-2 py-2 text-xs leading-5">{item.code}</td>
          <td className="break-words px-2 py-2 leading-5">{item.articleNumber || '—'}</td>
          <td className="break-words px-2 py-2 leading-5">{item.spec || '—'}</td>
          <td className="break-words px-2 py-2 leading-5">{item.name}{isKit && disabled && <p className="mt-1 text-xs text-destructive-ink">{item.disabledReasons.map(reason => reason.message).join('；')}</p>}</td>
          <td className="break-words px-2 py-2 leading-5">{item.color || '—'}</td>
          <td className="px-2 py-2 leading-5">{item.unit || (isKit ? '套' : '—')}</td>
          <td className="px-2 py-2 text-right tabular-nums leading-5">{stock ?? '—'}</td>
          <td className="px-2 py-2 text-right tabular-nums leading-5">{price == null ? '—' : Number(price).toFixed(4)}</td>
        </>
      )}
    </tr>
  }
  const virtualized = items.length >= VIRTUAL_TABLE_THRESHOLD
  const total = result?.pagination.total ?? 0
  const tableColumns = unifiedMode
    ? [
        { key: 'product', title: '商品', width: 420 },
        { key: 'type', title: '类型', width: 84 },
        { key: 'unit', title: '单位', width: 72 },
        { key: 'stock', title: '可用 / 齐套参考', width: 132, align: 'right' as const, headerTitle: '普通商品显示当前可用库存，成套商品显示单套独立齐套参考' },
        { key: 'price', title: '价格 A 参考', width: 120, align: 'right' as const, headerTitle: '实际成交价以订单核对结果为准' },
      ]
    : [
        { key: 'code', title: '编码', width: 104 }, { key: 'articleNumber', title: '供应商型号', width: 132 },
        { key: 'spec', title: '型号', width: 112 }, { key: 'name', title: '商品名称', width: 232 },
        { key: 'color', title: '颜色', width: 80 }, { key: 'unit', title: '单位', width: 56 },
        { key: 'stock', title: kind === 'kit' ? '独立现货参考' : '可用库存', width: 112, align: 'right' as const, headerTitle: kind === 'kit' ? '单套现货参考；共享组件按整单核对，不保证可拣或交期' : undefined },
        { key: 'price', title: '价格 A 参考', width: 112, align: 'right' as const, headerTitle: '实际成交价以订单核对结果为准' },
      ]
  const colSpan = tableColumns.length

  return <AppDialog descriptionInHeader description={unifiedMode ? '按编码、名称或型号查找普通商品与成套配件。' : kind === 'kit' ? '按编码或名称查找并选择成套配件。' : '按商品资料查找并选择普通商品。'} captureFocusOnOpen open={visible} dialogId={`sale-commercial-picker-${kind}`} title={<span className="flex items-center gap-2"><PackageSearch aria-hidden="true" className="h-4 w-4 text-primary" />{unifiedMode ? '选择商品' : kind === 'kit' ? '选择成套配件' : '选择普通商品'}</span>} defaultWidth={1240} defaultHeight={660} minWidth={900} minHeight={480} onOpenChange={open => { if (!open) close() }} footer={<div className="flex items-center justify-between gap-4">
    <div className="min-w-0 text-sm">{selected && <span className="block whitespace-normal leading-5 [overflow-wrap:anywhere]"><span className="mr-2 text-muted-foreground">已选</span>{selected.code} · {selected.name}</span>}</div>
    <div className="flex shrink-0 gap-2"><Button variant="outline" onClick={close}>取消</Button><Button disabled={!selected || pending || !!error || blockedCategory || disabledItem(selected)} onClick={() => { if (selected) void choose(selected) }}>{selecting ? '读取资料…' : '确认选择'}</Button></div>
  </div>}>
    <div className="flex h-full flex-col overflow-hidden">
      <form className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted/20 px-4 py-2.5" onSubmit={event => { event.preventDefault(); if (!isCurrent() || selecting) return; setSelectedKey(null); setSearch(keyword.trim()); if (keyword.trim() === search) setRetry(old => old + 1); if (scrollRef.current) scrollRef.current.scrollTop = 0 }}>
        <div className="relative min-w-0 max-w-xl flex-1"><Search aria-hidden="true" className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" /><Input autoFocus aria-label="搜索成交商品" placeholder={kind === 'kit' ? '搜索名称、编码、供应商型号、型号或颜色' : '搜索名称、编码、条码、供应商型号、型号或颜色'} value={keyword} maxLength={100} disabled={selecting} className="h-9 bg-background pl-9 pr-8" onChange={event => { if (isCurrent()) { setKeyword(event.target.value); setSelectedKey(null) } }} />{keyword && <button type="button" aria-label="清空搜索" className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" disabled={selecting} onClick={() => { if (isCurrent()) { setKeyword(''); setSearch(''); setSelectedKey(null) } }}><X className="h-3.5 w-3.5" /></button>}</div>
        <Button type="submit" variant="outline" className="h-9" disabled={selecting}>查询</Button>
        {unifiedMode && (
          <div role="group" aria-label="商品类型筛选" className="ml-auto inline-flex items-center rounded-lg border border-border/80 bg-background p-0.5">
            {TYPE_FILTER_OPTIONS.map(opt => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={typeFilter === opt.value}
                disabled={selecting}
                onClick={() => chooseType(opt.value)}
                className={cn(
                  'rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  typeFilter === opt.value ? 'bg-primary/[0.1] text-primary' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
      </form>
      <div className="flex min-h-0 flex-1">
        <FinderCategorySidebar
          categories={categories}
          selectedId={selectedCategory}
          onSelect={cat => chooseCategory(cat ? cat.id : null)}
          compact
          readable={categoryPermission}
          loading={categoryLoading}
          error={!!categoryError}
          onRetry={() => { if (isCurrent()) setCategoryRetry(old => old + 1) }}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          {result?.truncated && <div className="shrink-0 border-b bg-warning/10 px-3 py-2 text-xs text-warning-ink" role="status">{blockedCategory ? '匹配资料未读齐，暂不能按分类选择。' : `结果超过单次显示上限，已显示 ${result.list.length.toLocaleString()} / 共 ${total.toLocaleString()} 条。`}请缩小搜索范围。</div>}
          {selectionError && <p role="alert" className="shrink-0 border-b px-3 py-2 text-sm text-destructive-ink">{selectionError}</p>}
          <div ref={scrollRef} data-table-scroll className="min-h-0 flex-1 overflow-auto" aria-busy={loading}>
            {error ? <QueryErrorState error={error} onRetry={() => { if (isCurrent()) setRetry(old => old + 1) }} title="商品加载失败" compact /> : <ResizableTable columns={tableColumns} columnStorageKey={`sale-commercial-picker-${kind}`} minWidth={unifiedMode ? 828 : 940} stickyHeader aria-rowcount={virtualized ? items.length + 1 : undefined}>
              {loading ? <tbody>{Array.from({ length: 6 }, (_, index) => <tr key={index} aria-hidden="true" className="border-b"><td colSpan={colSpan} className="px-3 py-3"><div className="h-4 rounded bg-muted motion-safe:animate-pulse" /></td></tr>)}</tbody> : blockedCategory ? <tbody /> : !items.length ? <tbody><tr><td colSpan={colSpan} className="py-12 text-center text-sm text-muted-foreground">没有匹配的商品</td></tr></tbody> : virtualized ? <VirtualTableBody data={items} columns={colSpan} getRowKey={itemKey} renderRow={renderRow} onScrollToIndexReady={registerScroll} /> : <tbody>{items.map(renderRow)}</tbody>}
            </ResizableTable>}
          </div>
        </div>
      </div>
    </div>
  </AppDialog>
}
