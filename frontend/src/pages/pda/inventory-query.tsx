/**
 * PDA 只读库存查询（无副作用）
 * 路由：/pda/inventory-query
 *
 * 两种入口模式：
 *  1) 扫码查货：一码自动分流
 *     - 整件库存码（I…） / 散件盒条码（B…） → 容器详情（含商品绑定货架/库位）
 *     - 库位条码（R…） / 库位编码 → 库位在库清单
 *     - 货架条码（H… / RCK…） → 货架已绑商品 + 该货架全部在库容器
 *     - 商品条码（P… / PRD…） / 其他商品条码 → 按商品查绑定货架与本仓实际分布
 *  2) 按商品找货：支持扫商品码或输入品号/名称/货号检索，
 *     列出本仓绑定货架/库位（零库存亦可见）、未锁定量、锁定占用与实际容器分布。
 */
import { InventoryQueryDetails, PlaceTotals } from './InventoryQueryDetails'
import { isLocked } from './inventoryPages'
import { qty as formatQty } from '@/lib/format'
import { useSyncExternalStore, useCallback, type FormEvent } from 'react'
import { MapPin, Search, Layers, Star, Link2, Package } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner from '@/components/pda/PdaScanner'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { getDeviceBindingGeneration, getDeviceBindingSnapshot, getDeviceSession, subscribeDeviceBinding } from '@/lib/pdaDeviceBinding'
import { getApiClientBaseRevision, subscribeApiClientBaseURL } from '@/api/clientBase'
import { useInventoryLookup, type InventoryPagination } from './useInventoryLookup'
import { usePdaRole } from '@/hooks/usePdaRole'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { InventoryQueryContainer, InventoryProductBindingSummary, ProductInventoryQueryGroup } from '@/api/inventory'

function formatBindingLabel(b: InventoryProductBindingSummary): string {
  const rackPart = b.rackCode ? `货架 ${b.rackCode}` : '货架'
  return b.locationCode ? `${rackPart} · ${b.locationCode}` : `${rackPart}（整架）`
}

function BindingBadges({ bindings }: { bindings?: InventoryProductBindingSummary[] }) {
  if (!bindings || bindings.length === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-1">
      {bindings.map(b => (
        <span
          key={b.id}
          className={`inline-flex items-center gap-1 rounded-label px-2 py-0.5 text-xs font-medium ${
            b.isPrimary
              ? 'bg-primary/10 text-info-ink'
              : 'bg-muted text-muted-foreground'
          }`}
        >
          {b.isPrimary && <Star className="h-3 w-3 shrink-0" aria-hidden="true" />}
          <span className="min-w-0 [overflow-wrap:anywhere]">{b.isPrimary ? '主：' : '备：'}{formatBindingLabel(b)}</span>
        </span>
      ))}
    </div>
  )
}

function ContainerRow({ c }: { c: InventoryQueryContainer }) {
  return (
    <PdaCard>
      <div className="space-y-1.5 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 text-doc-code font-medium text-foreground [overflow-wrap:anywhere]">{c.barcode}</span>
          <span className="shrink-0 rounded-label bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            {c.containerKind === 'plastic_box' ? '散件盒' : c.individual ? '单件' : '库存'}
            {c.containerStatus === 'empty' && ' · 空箱'}
            {c.containerStatus === 'waiting_putaway' && (c.inTransit ? ' · 调拨在途' : ' · 待上架')}
          </span>
        </div>
        <PdaProductIdentity code={c.productCode} name={c.productName} view="detail" />
        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs text-muted-foreground [&>span]:min-w-0 [&>span]:[overflow-wrap:anywhere]">
          <span>仓库：{c.warehouseName}</span>
          <span>库位：{c.locationCode ?? '—'}</span>
        </div>
        <BindingBadges bindings={c.productBindings} />
        <div className="flex items-center justify-between border-t border-border/60 pt-1.5">
          <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            剩余 <b className="text-base tabular-nums text-foreground">{formatQty(c.remainingQty)}</b> {c.unit ?? ''}
            {isLocked(c) && <span className="font-medium text-warning-ink [overflow-wrap:anywhere]">
              {c.lockedByTaskNo ? ` · 已锁定（${c.lockedByTaskNo}）` : ' · 已锁定，任务待核'}
            </span>}
          </span>
        </div>
      </div>
    </PdaCard>
  )
}

function ProductGroupCard({
  group,
  canBindRack,
  onGoBind,
  pagination,
  limited,
  collapse,
}: {
  group: ProductInventoryQueryGroup
  pagination: InventoryPagination
  limited: boolean
  collapse: boolean
  canBindRack: boolean
  onGoBind: (targetCode?: string) => void
}) {
  const primaryBinding = group.bindings.find(b => b.isPrimary) ?? group.bindings[0] ?? null
  const primaryTargetCode = primaryBinding?.locationCode || primaryBinding?.rackCode || undefined

  return (
    <PdaCard className="space-y-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <PdaProductIdentity code={group.productCode} name={group.productName} view="detail" />
          {(group.articleNumber || group.spec || group.color) && (
            <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {[group.articleNumber ? `货号 ${group.articleNumber}` : null, group.spec, group.color]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </div>
        {canBindRack && (
          <button
            type="button"
            onClick={() => onGoBind(primaryTargetCode)}
            className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2.5 text-xs font-medium text-info-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{group.bindings.length > 0 ? '管理绑定' : '去绑货架'}</span>
          </button>
        )}
      </div>

      {/* 绑定货架/库位区（零库存仍清晰可见） */}
      <div className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2 space-y-1">
        <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Layers className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>本仓绑定货架 / 库位</span>
        </div>
        {group.bindings.length > 0 ? (
          <BindingBadges bindings={group.bindings} />
        ) : (
          <p className="text-xs text-muted-foreground">尚未绑定货架，上架时将按同商品库位或空库位推荐</p>
        )}
      </div>

      {limited ? (
        <p className="text-xs text-warning-ink">旧版清单仅供定位，数量待核</p>
      ) : (
        <div className="grid grid-cols-3 gap-1.5 text-center text-xs tabular-nums [overflow-wrap:anywhere]">
          {([
            ['本仓在库', group.totalQty, 'bg-muted/50 text-foreground'],
            ['未锁定', group.availableQty, 'bg-primary/10 text-info-ink'],
            ['已锁定', group.lockedQty, 'bg-warning/10 text-warning-ink'],
          ] as const).map(([title, amount, style]) => (
            <div key={title} className={`rounded-md px-1 py-1.5 ${style}`}>
              <p>{title}</p>
              <p className="mt-0.5 text-sm font-semibold">{formatQty(amount)}{group.unit ? ` ${group.unit}` : ''}</p>
            </div>
          ))}
        </div>
      )}

      <InventoryQueryDetails
        key={group.productId}
        productId={group.productId}
        rows={group.containers}
        containerPage={group.containerPage}
        pagination={pagination}
        collapse={collapse}
        empty={<p className="rounded-md border border-dashed border-border px-3 py-2.5 text-center text-xs text-muted-foreground">
          {limited || group.totalQty > 0 ? '未返回箱码明细，请单独查询此商品' : '当前无在库现货'}
        </p>}
      >
        {rows => (
          <div className="divide-y divide-border/60 rounded-xl border border-border/70 px-3">
            {rows.map(c => (
              <div key={c.containerId} className="flex items-start justify-between gap-2 py-2 text-xs">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-semibold text-foreground [overflow-wrap:anywhere]">{c.locationCode ?? '未上架/无库位'}</span>
                    <span className="rounded-label bg-muted px-1.5 py-0.5 text-muted-foreground">
                      {c.containerKind === 'plastic_box' ? '散件盒' : c.individual ? '单件' : '整件'}
                    </span>
                  </div>
                  <p className="font-mono text-muted-foreground [overflow-wrap:anywhere]">{c.barcode}</p>
                  {isLocked(c) && (
                    <p className="text-warning-ink [overflow-wrap:anywhere]">{c.lockedByTaskNo ? `已锁定：${c.lockedByTaskNo}` : '已锁定，任务待核'}</p>
                  )}
                </div>
                <span className="max-w-[45%] shrink-0 font-bold tabular-nums text-foreground [overflow-wrap:anywhere]">
                  {formatQty(c.remainingQty)}{group.unit ? ` ${group.unit}` : ''}
                </span>
              </div>
            ))}
          </div>
        )}
      </InventoryQueryDetails>
    </PdaCard>
  )
}

export default function PdaInventoryQueryPage() {
  const user = useAuthStore(s => s.user)
  const generation = useAuthStore(s => s.sessionGeneration)
  const endpoint = useSyncExternalStore(subscribeApiClientBaseURL, getApiClientBaseRevision, getApiClientBaseRevision)
  useSyncExternalStore(subscribeDeviceBinding, getDeviceBindingSnapshot, getDeviceBindingSnapshot)
  const warehouseId = getDeviceSession()?.warehouseId ?? 0
  const { can, canAny } = usePdaRole()
  const canRead = !!user && can(PERMISSIONS.INVENTORY_VIEW)
  const canBindRack = !!user && canAny([
    PERMISSIONS.RACK_UPDATE,
    PERMISSIONS.LOCATION_UPDATE,
    PERMISSIONS.INVENTORY_CONTAINER_MOVE,
  ])

  const key = [endpoint, user?.id, generation, getDeviceBindingGeneration(), warehouseId, canRead, canBindRack].join(':')
  return <InventoryQuerySession key={key} warehouseId={warehouseId} canRead={canRead} canBindRack={canBindRack} />
}

function InventoryQuerySession({ warehouseId, canRead, canBindRack }: {
  warehouseId: number; canRead: boolean; canBindRack: boolean
}) {
  const navigate = useNavigate()
  const { mode, setMode, keyword, setKeyword, revision, querying, flash, result, pagination, doScanQuery, clearAllResults } = useInventoryLookup(warehouseId, canRead)
  const results = result?.kind === 'barcode' ? result.data : null
  const productResults = result?.kind === 'product' ? result.data : null
  const locationResult = result?.kind === 'location' ? result.data : null
  const rackResult = result?.kind === 'rack' ? result.data : null
  const lastQuery = result?.query
  const hasMore = productResults?.some(g => g.hasMoreProducts)
    || (productResults?.length === 20 && productResults.some(g => g.hasMoreProducts == null))
  const limited = !!productResults && productResults.some(g => !g.containerPage)
    && productResults.reduce((n, g) => n + g.containers.length, 0) >= 200

  const handleProductFormSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (keyword.trim()) e.currentTarget.querySelector<HTMLInputElement>('input[type="search"]')?.blur()
    void doScanQuery(keyword)
  }

  const goBindRack = useCallback((targetCode?: string) => {
    const query = targetCode ? `?target=${encodeURIComponent(targetCode)}` : ''
    navigate(`/pda/rack-binding${query}`)
  }, [navigate])

  return (
    <div className="flex min-h-screen flex-1 flex-col bg-background">
      <PdaHeader
        title="库存查询"
        onBack={() => navigate('/pda')}
      />
      <PdaFlash flash={flash} />

      <div className="mx-auto w-full max-w-md flex-1 space-y-3 overflow-y-auto px-4 py-4">
        <PdaSegmentedControl
          ariaLabel="库存查询模式"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'scan', label: '扫码查货' },
            { value: 'product', label: '按商品找货' },
          ]}
        />

        {mode === 'product' && (
          <form onSubmit={handleProductFormSubmit} className="flex items-center gap-2">
            <Input
              type="search"
              inputMode="search"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="输入品号、名称、货号或扫商品码"
              aria-label="商品搜索关键词"
              className="min-h-11 flex-1"
            />
            <Button type="submit" size="pda" disabled={!canRead || querying || !keyword.trim()} className="shrink-0 px-4">
              查找
            </Button>
          </form>
        )}

        {querying && !result ? (
          <PdaCard><p role="status" className="py-4 text-center text-sm text-muted-foreground">正在查询本仓库存…</p></PdaCard>
        ) : !result ? (
          mode === 'product' ? (
            <PdaEmptyCard
              icon={<Package className="h-12 w-12 text-muted-foreground" />}
              title="按商品反查本仓分布"
              description="查货架、库位、未锁定数量和各箱位置。"
            />
          ) : (
            <PdaEmptyCard
              icon={<Search className="h-12 w-12 text-muted-foreground" />}
              title="扫码查库存与位置"
              description="整件 I · 散件盒 B · 商品 P · 库位 R · 货架 H"
            />
          )
        ) : productResults !== null ? (
          <>
            <p className="px-1 text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
              关键词「{lastQuery}」：{hasMore ? '已显示' : '共'} {productResults.length} 种商品
            </p>
            {hasMore && <p role="status" className="px-1 text-xs text-warning-ink">匹配商品较多，请缩小搜索范围</p>}
            {limited && <p role="status" className="px-1 text-xs text-warning-ink">旧版服务返回箱码已达上限，结果可能不完整</p>}
            {productResults.map(group => (
              <ProductGroupCard
                key={group.productId}
                group={group}
                pagination={pagination}
                limited={limited}
                collapse={productResults.length > 3}
                canBindRack={canBindRack}
                onGoBind={goBindRack}
              />
            ))}
          </>
        ) : rackResult !== null ? (
          <>
            <PdaCard active className="space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                    <Layers className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>货架绑定与在库清单</span>
                  </div>
                  <p className="mt-0.5 font-mono text-2xl font-black text-foreground [overflow-wrap:anywhere]">
                    {rackResult.rack.code}
                  </p>
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {rackResult.rack.warehouseName}
                    {rackResult.rack.name ? ` · ${rackResult.rack.name}` : ''}
                    {rackResult.rack.zone ? ` · ${rackResult.rack.zone}区` : ''}
                  </p>
                </div>
                {canBindRack && (
                  <button
                    type="button"
                    onClick={() => goBindRack(rackResult.rack.barcode || rackResult.rack.code)}
                    className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2.5 text-xs font-medium text-info-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>绑商品</span>
                  </button>
                )}
              </div>
              <PlaceTotals place={rackResult} />
            </PdaCard>

            <PdaCard className="space-y-2">
              <p className="text-xs font-semibold text-foreground tabular-nums">
                本货架已绑商品（{rackResult.bindings.length}）
              </p>
              {rackResult.bindings.length === 0 ? (
                <p className="py-2 text-center text-xs text-muted-foreground">该货架暂未绑定商品</p>
              ) : (
                <div className="divide-y divide-border/60">
                  {rackResult.bindings.map(b => (
                    <div key={b.id} className="flex items-start justify-between gap-2 py-2 first:pt-0 last:pb-0 text-xs">
                      <div className="min-w-0 flex-1">
                        <PdaProductIdentity code={b.productCode || `#${b.productId}`} name={b.productName || '未命名商品'} view="overview" />
                      </div>
                      <div className="flex max-w-[50%] shrink-0 flex-wrap items-center justify-end gap-1 [overflow-wrap:anywhere]">
                        {b.isPrimary && (
                          <span className="rounded-label bg-primary/10 px-1.5 py-0.5 font-semibold text-info-ink">主位</span>
                        )}
                        <span className="rounded-label bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">
                          {b.locationCode ?? '整架'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </PdaCard>

            <InventoryQueryDetails
              rows={rackResult.containers} containerPage={rackResult.containerPage} pagination={pagination}
              empty={<PdaCard><p className="py-4 text-center text-sm text-muted-foreground">该货架当前无在库货物。</p></PdaCard>}
            >
              {rows => rows.map(c => <ContainerRow key={c.containerId} c={c} />)}
            </InventoryQueryDetails>
          </>
        ) : locationResult !== null ? (
          <>
            <PdaCard active className="space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                    <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>库位在库清单</span>
                  </div>
                  <p className="mt-0.5 font-mono text-2xl font-black text-foreground [overflow-wrap:anywhere]">
                    {locationResult.location.code}
                  </p>
                  <p className="text-xs text-muted-foreground">{locationResult.location.warehouseName}</p>
                </div>
              </div>
              <PlaceTotals place={locationResult} />
            </PdaCard>

            <InventoryQueryDetails
              rows={locationResult.containers} containerPage={locationResult.containerPage} pagination={pagination}
              empty={<PdaCard><p className="py-4 text-center text-sm text-muted-foreground">该库位当前无在库货物。</p></PdaCard>}
            >
              {rows => rows.map(c => <ContainerRow key={c.containerId} c={c} />)}
            </InventoryQueryDetails>
          </>
        ) : (
          <>
            <p className="px-1 text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
              {results && results.length > 0 ? `查询条码 ${lastQuery}` : `条码 ${lastQuery}：未找到`}
            </p>
            {(results ?? []).map(c => <ContainerRow key={c.containerId} c={c} />)}
          </>
        )}
        {result && (
          <Button type="button" size="pda" variant="outline" className="w-full" onClick={clearAllResults}>清除结果</Button>
        )}
      </div>

      <PdaBottomBar>
        <PdaScanner
          onScan={doScanQuery}
          scanTarget={String(revision)}
          placeholder={mode === 'product' ? '扫商品码（P）查货' : '扫条码、库位或货架'}
          disabled={!canRead || querying}
          busy={querying}
        />
      </PdaBottomBar>
    </div>
  )
}
