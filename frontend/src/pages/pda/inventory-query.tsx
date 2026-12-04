/**
 * PDA 只读库存查询（无副作用）
 * 路由：/pda/inventory-query
 *
 * 支持两种只读模式：
 * 1. 扫条码（默认）：扫描库存条码（I…/B…）→ 展示容器在库信息（商品/仓库/库位/批次/效期/剩余量）。
 * 2. 按商品查库位：输入商品编码/名称/货号 → 展示各仓库与库位下的在库容器分布。
 * 只读查询：不提供改数量、移库位等任何决策入口。数据权限由后端 scopeFilter 按用户仓库范围过滤。
 */
import { qty as formatQty } from '@/lib/format'
import { useState, useCallback } from 'react'
import { Search } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import {
  queryInventoryByBarcodeApi,
  queryInventoryByProductKeywordApi,
  type InventoryQueryContainer,
  type ProductInventoryQueryGroup,
} from '@/api/inventory'
import { formatPdaInventoryError, PDA_INVENTORY_NOT_FOUND } from '@/utils/displayFormatters'
import { formatDisplayDate } from '@/lib/dateTime'

type QueryMode = 'barcode' | 'product'

function formatDate(v: string | null): string {
  if (!v) return '—'
  return formatDisplayDate(v, v)
}

function ContainerRow({ c }: { c: InventoryQueryContainer }) {
  return (
    <PdaCard>
      <div className="space-y-1.5 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 text-doc-code font-medium text-foreground [overflow-wrap:anywhere]">{c.barcode}</span>
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            {c.containerKind === 'plastic_box' ? '塑料盒' : c.individual ? '单件' : '库存'}
            {c.containerStatus === 'waiting_putaway' ? ' · 待上架' : ''}
          </span>
        </div>
        <PdaProductIdentity code={c.productCode} name={c.productName} view="detail" />
        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs text-muted-foreground [&>span]:min-w-0 [&>span]:[overflow-wrap:anywhere]">
          <span>仓库：{c.warehouseName}</span>
          <span>库位：{c.locationCode ?? '—'}</span>
          <span>批次：{c.batchNo ?? '—'}</span>
          <span>效期：{formatDate(c.expDate)}</span>
          <span>生产日期：{formatDate(c.mfgDate)}</span>
          <span>条码类型：{c.barcode.startsWith('B') ? '塑料盒' : '库存'}</span>
        </div>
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

function ProductGroupCard({ group }: { group: ProductInventoryQueryGroup }) {
  return (
    <PdaCard className="space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium text-sm text-foreground [overflow-wrap:anywhere]">{group.productName}</p>
          <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {group.productCode}
            {group.articleNumber ? ` · 货号 ${group.articleNumber}` : ''}
          </p>
        </div>
        <span className="shrink-0 text-xs font-semibold tabular-nums text-primary">
          共 {formatQty(group.totalQty)} {group.unit ?? ''}
        </span>
      </div>
      <div className="divide-y divide-border/60 border-t border-border/60">
        {group.containers.map(c => (
          <div key={c.containerId} className="flex items-start justify-between gap-2 py-2 last:pb-0 text-xs">
            <div className="min-w-0 space-y-0.5">
              <p className="font-mono font-semibold text-foreground [overflow-wrap:anywhere]">
                库位：{c.locationCode ?? '未上架/无库位'}
              </p>
              <p className="font-mono text-muted-foreground [overflow-wrap:anywhere]">
                {c.barcode} · {c.warehouseName}
              </p>
              {(c.batchNo || c.lockedByTaskNo) && (
                <p className="text-muted-foreground [overflow-wrap:anywhere]">
                  {c.batchNo ? `批次 ${c.batchNo}` : ''}
                  {c.batchNo && c.lockedByTaskNo ? ' · ' : ''}
                  {c.lockedByTaskNo ? `已锁定（${c.lockedByTaskNo}）` : ''}
                </p>
              )}
            </div>
            <span className="shrink-0 font-semibold tabular-nums text-foreground">
              {formatQty(c.remainingQty)} {group.unit ?? ''}
            </span>
          </div>
        ))}
      </div>
    </PdaCard>
  )
}

export default function PdaInventoryQueryPage() {
  const navigate = useNavigate()
  const { flash, err, ok } = usePdaFeedback()
  const [mode, setMode] = useState<QueryMode>('barcode')
  const [results, setResults] = useState<InventoryQueryContainer[] | null>(null)
  const [lastBarcode, setLastBarcode] = useState('')
  const [keyword, setKeyword] = useState('')
  const [lastKeyword, setLastKeyword] = useState('')
  const [productGroups, setProductGroups] = useState<ProductInventoryQueryGroup[] | null>(null)
  const [querying, setQuerying] = useState(false)

  const doQuery = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const bc = raw.trim()
    if (!bc || querying) return 'ignored'
    setQuerying(true)
    try {
      const list = await queryInventoryByBarcodeApi(bc)
      setResults(list)
      setLastBarcode(bc)
      if (list.length === 0) {
        err(PDA_INVENTORY_NOT_FOUND)
        return 'rejected'
      } else {
        ok(`找到 ${list.length} 个库存条码`)
        return 'accepted'
      }
    } catch (e: unknown) {
      setResults(null)
      setLastBarcode(bc)
      err(formatPdaInventoryError(e))
      return 'rejected'
    } finally {
      setQuerying(false)
    }
  }, [querying, err, ok])

  const doProductSearch = useCallback(async (raw?: string) => {
    const kw = (raw ?? keyword).trim()
    if (!kw || querying) return
    setQuerying(true)
    try {
      const groups = await queryInventoryByProductKeywordApi(kw)
      setProductGroups(groups)
      setLastKeyword(kw)
      if (groups.length === 0) {
        err('未找到该商品的在库库存')
      } else {
        const containerCount = groups.reduce((s, g) => s + g.containers.length, 0)
        ok(`找到 ${groups.length} 种商品，共 ${containerCount} 个在库条码`)
      }
    } catch (e: unknown) {
      setProductGroups(null)
      setLastKeyword(kw)
      err(formatPdaInventoryError(e))
    } finally {
      setQuerying(false)
    }
  }, [err, keyword, ok, querying])

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="库存查询"
        subtitle={mode === 'barcode' ? '扫描库存条码查看在库信息' : '输入商品编码、名称或货号查库位'}
        onBack={() => navigate('/pda')}
      />
      <PdaFlash flash={flash} />

      <div className="max-w-md mx-auto w-full px-3 pt-3">
        <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-muted p-1">
          <button
            type="button"
            onClick={() => setMode('barcode')}
            className={`min-h-10 rounded-lg text-xs font-medium transition-colors ${
              mode === 'barcode' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground'
            }`}
          >
            扫条码
          </button>
          <button
            type="button"
            onClick={() => setMode('product')}
            className={`min-h-10 rounded-lg text-xs font-medium transition-colors ${
              mode === 'product' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground'
            }`}
          >
            按商品查库位
          </button>
        </div>
      </div>

      <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto p-3 w-full">
        {mode === 'barcode' ? (
          results === null ? (
            <PdaEmptyCard
              icon={<Search className="h-12 w-12 text-muted-foreground" />}
              title="扫描库存条码开始查询"
              description="支持扫描整件库存码（I…）或塑料盒条码（B…）查看在库信息"
            />
          ) : (
            <>
              <p className="px-1 text-xs text-muted-foreground tabular-nums">
                {results.length > 0 ? `条码 ${lastBarcode}：${results.length} 个库存条码` : `条码 ${lastBarcode}：未找到`}
              </p>
              {results.map(c => <ContainerRow key={c.containerId} c={c} />)}
              <button
                type="button"
                onClick={() => { setResults(null); setLastBarcode('') }}
                className="min-h-11 w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-muted-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                清除结果
              </button>
            </>
          )
        ) : (
          productGroups === null ? (
            <PdaEmptyCard
              icon={<Search className="h-12 w-12 text-muted-foreground" />}
              title="按商品查询在库库位"
              description="输入商品编码、名称或货号，查看各仓及库位分布"
            />
          ) : (
            <>
              <p className="px-1 text-xs text-muted-foreground tabular-nums">
                {productGroups.length > 0
                  ? `关键词「${lastKeyword}」：命中 ${productGroups.length} 种商品`
                  : `关键词「${lastKeyword}」：未找到在库库存`}
              </p>
              {productGroups.map(g => <ProductGroupCard key={g.productId} group={g} />)}
              <button
                type="button"
                onClick={() => { setProductGroups(null); setLastKeyword(''); setKeyword('') }}
                className="min-h-11 w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-muted-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                清除结果
              </button>
            </>
          )
        )}
      </div>

      <PdaBottomBar>
        {mode === 'barcode' ? (
          <PdaScanner onScan={doQuery} placeholder="扫描库存条码（I…/B…）" disabled={querying} busy={querying} />
        ) : (
          <form
            className="flex items-center gap-2"
            onSubmit={e => {
              e.preventDefault()
              void doProductSearch()
            }}
          >
            <input
              type="text"
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              placeholder="输入商品编码、名称或货号"
              aria-label="商品搜索关键词"
              disabled={querying}
              className="min-h-11 flex-1 rounded-xl border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <Button type="submit" size="pda" disabled={querying || !keyword.trim()}>
              {querying ? '查询中…' : '查库位'}
            </Button>
          </form>
        )}
      </PdaBottomBar>
    </div>
  )
}
