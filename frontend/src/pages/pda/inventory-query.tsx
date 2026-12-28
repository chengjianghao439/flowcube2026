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
 *     列出本仓绑定货架/库位（零库存亦可见）、可拣量、锁定占用与实际容器分布。
 */
import { qty as formatQty } from '@/lib/format'
import { useState, useCallback, type FormEvent } from 'react'
import { MapPin, Search, Layers, Star, Link2, Package } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaRole } from '@/hooks/usePdaRole'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import {
  queryInventoryByBarcodeApi,
  queryInventoryByLocationApi,
  queryInventoryByRackApi,
  queryInventoryByProductKeywordApi,
  type InventoryLocationQueryResult,
  type InventoryRackQueryResult,
  type InventoryQueryContainer,
  type InventoryProductBindingSummary,
  type ProductInventoryQueryGroup,
} from '@/api/inventory'
import { parseBarcode } from '@/utils/barcode'
import { formatPdaInventoryError, PDA_INVENTORY_NOT_FOUND } from '@/utils/displayFormatters'

type QueryMode = 'scan' | 'product'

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
          className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium ${
            b.isPrimary
              ? 'bg-primary/10 text-info-ink'
              : 'bg-muted text-muted-foreground'
          }`}
        >
          {b.isPrimary && <Star className="h-3 w-3 shrink-0" aria-hidden="true" />}
          <span>{b.isPrimary ? '主：' : '备：'}{formatBindingLabel(b)}</span>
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
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            {c.containerKind === 'plastic_box' ? '散件盒' : c.individual ? '单件' : '库存'}
            {c.containerStatus === 'waiting_putaway' && (c.inTransit ? ' · 调拨在途' : ' · 待上架')}
          </span>
        </div>
        <PdaProductIdentity code={c.productCode} name={c.productName} view="detail" />
        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs text-muted-foreground [&>span]:min-w-0 [&>span]:[overflow-wrap:anywhere]">
          <span>仓库：{c.warehouseName}</span>
          <span>库位：{c.locationCode ?? '—'}</span>
          <span>条码类型：{c.barcode.startsWith('B') ? '散件盒' : '库存'}</span>
        </div>
        <BindingBadges bindings={c.productBindings} />
        <div className="flex items-center justify-between border-t border-border/60 pt-1.5">
          <span className="text-xs text-muted-foreground">
            剩余 <b className="text-base tabular-nums text-foreground">{formatQty(c.remainingQty)}</b> {c.unit ?? ''}
            {c.lockedByTaskNo ? ` · 已锁定（${c.lockedByTaskNo}）` : ''}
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
}: {
  group: ProductInventoryQueryGroup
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
            className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-xl border border-primary/30 bg-primary/10 px-2.5 text-xs font-medium text-info-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

      {/* 库存三联汇总 */}
      <div className="grid grid-cols-3 gap-2 text-center tabular-nums">
        <div className="rounded-xl bg-muted/50 px-2 py-1.5">
          <p className="text-xs text-muted-foreground">本仓总在库</p>
          <p className="mt-0.5 text-sm font-bold text-foreground">
            {formatQty(group.totalQty)}{group.unit ? ` ${group.unit}` : ''}
          </p>
        </div>
        <div className="rounded-xl bg-primary/10 px-2 py-1.5">
          <p className="text-xs text-info-ink">可拣数量</p>
          <p className="mt-0.5 text-sm font-bold text-info-ink">
            {formatQty(group.availableQty)}{group.unit ? ` ${group.unit}` : ''}
          </p>
        </div>
        <div className="rounded-xl bg-warning/10 px-2 py-1.5">
          <p className="text-xs text-warning-ink">已锁定占用</p>
          <p className="mt-0.5 text-sm font-bold text-warning-ink">
            {formatQty(group.lockedQty)}{group.unit ? ` ${group.unit}` : ''}
          </p>
        </div>
      </div>

      {/* 实际库位分布 */}
      {group.containers.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-3 py-2.5 text-center text-xs text-muted-foreground">
          当前无在库现货
        </p>
      ) : (
        <div className="divide-y divide-border/60 rounded-xl border border-border/70 px-3">
          {group.containers.map(c => (
            <div key={c.containerId} className="flex items-start justify-between gap-2 py-2 text-xs">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-semibold text-foreground">{c.locationCode ?? '未上架/无库位'}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                    {c.containerKind === 'plastic_box' ? '散件盒' : c.individual ? '单件' : '整件'}
                  </span>
                </div>
                <p className="font-mono text-muted-foreground [overflow-wrap:anywhere]">{c.barcode}</p>
                {c.lockedByTaskNo && (
                  <p className="text-warning-ink">已锁定：{c.lockedByTaskNo}</p>
                )}
              </div>
              <span className="shrink-0 font-bold tabular-nums text-foreground">
                {formatQty(c.remainingQty)}{group.unit ? ` ${group.unit}` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </PdaCard>
  )
}

export default function PdaInventoryQueryPage() {
  const navigate = useNavigate()
  const { flash, err, ok } = usePdaFeedback()
  const user = useAuthStore(s => s.user)
  const { canAny } = usePdaRole()
  const canBindRack = !user || canAny([
    PERMISSIONS.RACK_UPDATE,
    PERMISSIONS.LOCATION_UPDATE,
    PERMISSIONS.INVENTORY_CONTAINER_MOVE,
  ])

  const [mode, setMode] = useState<QueryMode>('scan')
  const [keyword, setKeyword] = useState('')
  const [results, setResults] = useState<InventoryQueryContainer[] | null>(null)
  const [locationResult, setLocationResult] = useState<InventoryLocationQueryResult | null>(null)
  const [rackResult, setRackResult] = useState<InventoryRackQueryResult | null>(null)
  const [productResults, setProductResults] = useState<ProductInventoryQueryGroup[] | null>(null)
  const [lastQuery, setLastQuery] = useState('')
  const [querying, setQuerying] = useState(false)

  const clearAllResults = useCallback(() => {
    setResults(null)
    setLocationResult(null)
    setRackResult(null)
    setProductResults(null)
    setLastQuery('')
  }, [])

  const runProductSearch = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const kw = raw.trim()
    if (!kw || querying) return 'ignored'
    setQuerying(true)
    try {
      const list = await queryInventoryByProductKeywordApi(kw)
      setResults(null)
      setLocationResult(null)
      setRackResult(null)
      setProductResults(list)
      setLastQuery(kw)
      if (list.length === 0) {
        err(`未找到匹配「${kw}」的商品`)
        return 'rejected'
      }
      ok(`找到 ${list.length} 种商品`)
      return 'accepted'
    } catch (e: unknown) {
      clearAllResults()
      setLastQuery(kw)
      err(formatPdaInventoryError(e))
      return 'rejected'
    } finally {
      setQuerying(false)
    }
  }, [clearAllResults, err, ok, querying])

  const doScanQuery = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const bc = raw.trim()
    if (!bc || querying) return 'ignored'
    if (mode === 'product') {
      setKeyword(bc)
      return runProductSearch(bc)
    }

    setQuerying(true)
    const parsed = parseBarcode(bc)
    try {
      // 1) 货架条码（H… / RCK…）
      if (parsed.type === 'rack') {
        const rackData = await queryInventoryByRackApi(bc)
        setResults(null)
        setLocationResult(null)
        setProductResults(null)
        setRackResult(rackData)
        setLastQuery(rackData.rack.code)
        ok(`货架 ${rackData.rack.code}：已绑 ${rackData.summary.bindingCount} 项，在库 ${rackData.summary.containerCount} 箱`)
        return 'accepted'
      }

      // 2) 库位条码（R… / LOC…）
      if (parsed.type === 'location') {
        const locData = await queryInventoryByLocationApi(bc)
        if (locData?.location) {
          setResults(null)
          setRackResult(null)
          setProductResults(null)
          setLocationResult(locData)
          setLastQuery(locData.location.code)
          if (locData.summary.containerCount === 0) {
            ok(`库位 ${locData.location.code} 当前无在库货物`)
          } else {
            ok(`库位 ${locData.location.code}：${locData.summary.containerCount} 箱 / ${locData.summary.skuCount} 种商品`)
          }
          return 'accepted'
        }
        clearAllResults()
        setLastQuery(bc)
        err(`未找到库位 ${bc}，请核对库位条码后重试`)
        return 'rejected'
      }

      // 3) 商品条码（P… / PRD…）直接按商品找货
      if (parsed.type === 'product') {
        const list = await queryInventoryByProductKeywordApi(bc)
        setResults(null)
        setLocationResult(null)
        setRackResult(null)
        setProductResults(list)
        setLastQuery(bc)
        if (list.length === 0) {
          err(`未找到商品条码 ${bc}`)
          return 'rejected'
        }
        ok(`找到 ${list.length} 种商品`)
        return 'accepted'
      }

      // 4) 明确容器条码（I… / B… / CNT…）
      if (parsed.type === 'container') {
        const list = await queryInventoryByBarcodeApi(bc)
        setLocationResult(null)
        setRackResult(null)
        setProductResults(null)
        setResults(list)
        setLastQuery(bc)
        if (list.length === 0) {
          err(PDA_INVENTORY_NOT_FOUND)
          return 'rejected'
        }
        ok(`找到 ${list.length} 个库存条码`)
        return 'accepted'
      }

      // 5) 未知格式（可能是库位编码、货架编码、商品 EAN 条码/品号或历史箱码）：按库位 → 货架 → 商品 → 容器依次回退
      try {
        const locData = await queryInventoryByLocationApi(bc)
        if (locData?.location) {
          setResults(null)
          setRackResult(null)
          setProductResults(null)
          setLocationResult(locData)
          setLastQuery(locData.location.code)
          ok(`库位 ${locData.location.code}：${locData.summary.containerCount} 箱`)
          return 'accepted'
        }
      } catch {
        // 继续尝试货架与商品
      }

      try {
        const rackData = await queryInventoryByRackApi(bc)
        if (rackData?.rack) {
          setResults(null)
          setLocationResult(null)
          setProductResults(null)
          setRackResult(rackData)
          setLastQuery(rackData.rack.code)
          ok(`货架 ${rackData.rack.code}：已绑 ${rackData.summary.bindingCount} 项，在库 ${rackData.summary.containerCount} 箱`)
          return 'accepted'
        }
      } catch {
        // 继续尝试商品
      }

      try {
        const prodList = await queryInventoryByProductKeywordApi(bc)
        if (prodList.length > 0) {
          setResults(null)
          setLocationResult(null)
          setRackResult(null)
          setProductResults(prodList)
          setLastQuery(bc)
          ok(`找到 ${prodList.length} 种商品`)
          return 'accepted'
        }
      } catch {
        // 查不到商品时继续按库存条码兜底查询
      }

      const list = await queryInventoryByBarcodeApi(bc)
      setLocationResult(null)
      setRackResult(null)
      setProductResults(null)
      setResults(list)
      setLastQuery(bc)
      if (list.length === 0) {
        err(PDA_INVENTORY_NOT_FOUND)
        return 'rejected'
      }
      ok(`找到 ${list.length} 个库存条码`)
      return 'accepted'
    } catch (e: unknown) {
      clearAllResults()
      setLastQuery(bc)
      err(formatPdaInventoryError(e))
      return 'rejected'
    } finally {
      setQuerying(false)
    }
  }, [clearAllResults, err, mode, ok, querying, runProductSearch])

  const handleProductFormSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (keyword.trim()) e.currentTarget.querySelector<HTMLInputElement>('input[type="search"]')?.blur()
    void runProductSearch(keyword)
  }

  const goBindRack = useCallback((targetCode?: string) => {
    const query = targetCode ? `?target=${encodeURIComponent(targetCode)}` : ''
    navigate(`/pda/rack-binding${query}`)
  }, [navigate])

  const hasAnyResult = results !== null || locationResult !== null || rackResult !== null || productResults !== null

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
          onChange={(next) => {
            setMode(next)
            clearAllResults()
          }}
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
            <Button type="submit" size="pda" disabled={querying || !keyword.trim()} className="shrink-0 px-4">
              查找
            </Button>
          </form>
        )}

        {!hasAnyResult ? (
          mode === 'product' ? (
            <PdaEmptyCard
              icon={<Package className="h-12 w-12 text-muted-foreground" />}
              title="按商品反查本仓分布"
              description="输入品号、名称、货号，或直接扫描商品条码（P…），查看绑定货架/库位、可拣量、占用与各箱实际位置。"
            />
          ) : (
            <PdaEmptyCard
              icon={<Search className="h-12 w-12 text-muted-foreground" />}
              title="扫描条码、库位或货架开始查询"
              description="支持扫描库存码（I…）、散件盒码（B…）、库位码（R…）、货架码（H…）或商品码（P…）查看在库与绑定信息"
            />
          )
        ) : productResults !== null ? (
          <>
            <p className="px-1 text-xs text-muted-foreground tabular-nums">
              关键词「{lastQuery}」：共 {productResults.length} 种商品
            </p>
            {productResults.map(group => (
              <ProductGroupCard
                key={group.productId}
                group={group}
                canBindRack={canBindRack}
                onGoBind={goBindRack}
              />
            ))}
            <button
              type="button"
              onClick={clearAllResults}
              className="min-h-11 w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-muted-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              清除结果
            </button>
          </>
        ) : rackResult !== null ? (
          <>
            <PdaCard active className="space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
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
                    className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-xl border border-primary/30 bg-primary/10 px-2.5 text-xs font-medium text-info-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>绑商品</span>
                  </button>
                )}
              </div>
              <div className="grid grid-cols-3 gap-2 border-t border-border/60 pt-2.5 text-center tabular-nums">
                <div className="rounded-xl bg-muted/50 px-2 py-1.5">
                  <p className="text-xs text-muted-foreground">已绑商品</p>
                  <p className="mt-0.5 text-sm font-bold text-foreground">{rackResult.summary.bindingCount}</p>
                </div>
                <div className="rounded-xl bg-muted/50 px-2 py-1.5">
                  <p className="text-xs text-muted-foreground">在库箱数</p>
                  <p className="mt-0.5 text-sm font-bold text-foreground">{rackResult.summary.containerCount}</p>
                </div>
                <div className="rounded-xl bg-primary/10 px-2 py-1.5">
                  <p className="text-xs text-info-ink">合计数量</p>
                  <p className="mt-0.5 text-sm font-bold text-info-ink">{formatQty(rackResult.summary.totalQty)}</p>
                </div>
              </div>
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
                      <div className="flex shrink-0 items-center gap-1">
                        {b.isPrimary && (
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 font-semibold text-info-ink">主位</span>
                        )}
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">
                          {b.locationCode ?? '整架'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </PdaCard>

            {rackResult.containers.length === 0 ? (
              <PdaCard>
                <p className="py-4 text-center text-sm text-muted-foreground">
                  该货架下当前无在库货物。
                </p>
              </PdaCard>
            ) : (
              rackResult.containers.map(c => <ContainerRow key={c.containerId} c={c} />)
            )}

            <button
              type="button"
              onClick={clearAllResults}
              className="min-h-11 w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-muted-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              清除结果
            </button>
          </>
        ) : locationResult !== null ? (
          <>
            <PdaCard active className="space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                    <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>库位在库清单</span>
                  </div>
                  <p className="mt-0.5 font-mono text-2xl font-black text-foreground [overflow-wrap:anywhere]">
                    {locationResult.location.code}
                  </p>
                  <p className="text-xs text-muted-foreground">{locationResult.location.warehouseName}</p>
                </div>
                <span className="shrink-0 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold tabular-nums text-info-ink">
                  {locationResult.summary.containerCount} 箱
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2 border-t border-border/60 pt-2.5 text-center tabular-nums">
                <div className="rounded-xl bg-muted/50 px-2 py-1.5">
                  <p className="text-xs text-muted-foreground">在库箱数</p>
                  <p className="mt-0.5 text-sm font-bold text-foreground">{locationResult.summary.containerCount}</p>
                </div>
                <div className="rounded-xl bg-muted/50 px-2 py-1.5">
                  <p className="text-xs text-muted-foreground">商品种数</p>
                  <p className="mt-0.5 text-sm font-bold text-foreground">{locationResult.summary.skuCount}</p>
                </div>
                <div className="rounded-xl bg-primary/10 px-2 py-1.5">
                  <p className="text-xs text-info-ink">合计数量</p>
                  <p className="mt-0.5 text-sm font-bold text-info-ink">{formatQty(locationResult.summary.totalQty)}</p>
                </div>
              </div>
            </PdaCard>

            {locationResult.containers.length === 0 ? (
              <PdaCard>
                <p className="py-4 text-center text-sm text-muted-foreground">
                  该库位当前系统记录为空（无在库货物）。
                </p>
              </PdaCard>
            ) : (
              locationResult.containers.map(c => <ContainerRow key={c.containerId} c={c} />)
            )}

            <button
              type="button"
              onClick={clearAllResults}
              className="min-h-11 w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-muted-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              清除结果
            </button>
          </>
        ) : (
          <>
            <p className="px-1 text-xs text-muted-foreground tabular-nums">
              {results && results.length > 0 ? `条码 ${lastQuery}：${results.length} 个库存条码` : `条码 ${lastQuery}：未找到`}
            </p>
            {(results ?? []).map(c => <ContainerRow key={c.containerId} c={c} />)}
            <button
              type="button"
              onClick={clearAllResults}
              className="min-h-11 w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-muted-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              清除结果
            </button>
          </>
        )}
      </div>

      <PdaBottomBar>
        <PdaScanner
          onScan={doScanQuery}
          placeholder={mode === 'product' ? '扫商品码（P）查货' : '扫条码、库位或货架'}
          disabled={querying}
          busy={querying}
        />
      </PdaBottomBar>
    </div>
  )
}
