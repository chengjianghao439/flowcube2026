/**
 * PDA 只读库存查询（无副作用）
 * 路由：/pda/inventory-query
 *
 * 扫描库存条码（I…/B…）→ 展示在库信息（商品/仓库/库位/剩余量）。
 * 只读查询：不提供改数量、移库位等任何决策入口。数据权限由后端 scopeFilter 按用户仓库范围过滤。
 */
import { qty as formatQty } from '@/lib/format'
import { useState, useCallback } from 'react'
import { MapPin, Search } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import {
  queryInventoryByBarcodeApi,
  queryInventoryByLocationApi,
  type InventoryLocationQueryResult,
  type InventoryQueryContainer,
} from '@/api/inventory'
import { parseBarcode } from '@/utils/barcode'
import { formatPdaInventoryError, PDA_INVENTORY_NOT_FOUND } from '@/utils/displayFormatters'

function ContainerRow({ c }: { c: InventoryQueryContainer }) {
  return (
    <PdaCard>
      <div className="space-y-1.5 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 text-doc-code font-medium text-foreground [overflow-wrap:anywhere]">{c.barcode}</span>
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            {c.containerKind === 'plastic_box' ? '散件盒' : c.individual ? '单件' : '库存'}
            {c.containerStatus === 'waiting_putaway' ? ' · 待上架' : ''}
          </span>
        </div>
        <PdaProductIdentity code={c.productCode} name={c.productName} view="detail" />
        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs text-muted-foreground [&>span]:min-w-0 [&>span]:[overflow-wrap:anywhere]">
          <span>仓库：{c.warehouseName}</span>
          <span>库位：{c.locationCode ?? '—'}</span>
          <span>条码类型：{c.barcode.startsWith('B') ? '散件盒' : '库存'}</span>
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

export default function PdaInventoryQueryPage() {
  const navigate = useNavigate()
  const { flash, err, ok } = usePdaFeedback()
  const [results, setResults] = useState<InventoryQueryContainer[] | null>(null)
  const [locationResult, setLocationResult] = useState<InventoryLocationQueryResult | null>(null)
  const [lastBarcode, setLastBarcode] = useState('')
  const [querying, setQuerying] = useState(false)

  const doQuery = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const bc = raw.trim()
    if (!bc || querying) return 'ignored'
    setQuerying(true)
    const parsed = parseBarcode(bc)
    try {
      if (parsed.type === 'location') {
        const locData = await queryInventoryByLocationApi(bc)
        if (locData?.location) {
          setResults(null)
          setLocationResult(locData)
          setLastBarcode(locData.location.code)
          if (locData.summary.containerCount === 0) {
            ok(`库位 ${locData.location.code} 当前无在库货物`)
          } else {
            ok(`库位 ${locData.location.code}：${locData.summary.containerCount} 箱 / ${locData.summary.skuCount} 种商品`)
          }
          return 'accepted'
        }
        setResults(null)
        setLocationResult(null)
        setLastBarcode(bc)
        err(`未找到库位 ${bc}，请核对库位条码后重试`)
        return 'rejected'
      }
      if (parsed.type === 'unknown') {
        // 非标准前缀（如手写库位编码 A01-01 / SH-A01）：优先按库位查，查不到再按库存条码兜底
        try {
          const locData = await queryInventoryByLocationApi(bc)
          if (locData?.location) {
            setResults(null)
            setLocationResult(locData)
            setLastBarcode(locData.location.code)
            if (locData.summary.containerCount === 0) {
              ok(`库位 ${locData.location.code} 当前无在库货物`)
            } else {
              ok(`库位 ${locData.location.code}：${locData.summary.containerCount} 箱 / ${locData.summary.skuCount} 种商品`)
            }
            return 'accepted'
          }
        } catch {
          // 查不到库位时继续按库存条码兜底查询
        }
      }
      const list = await queryInventoryByBarcodeApi(bc)
      setLocationResult(null)
      setResults(list)
      setLastBarcode(bc)
      if (list.length === 0) {
        err(PDA_INVENTORY_NOT_FOUND)
        return 'rejected'
      }
      ok(`找到 ${list.length} 个库存条码`)
      return 'accepted'
    } catch (e: unknown) {
      setResults(null)
      setLocationResult(null)
      setLastBarcode(bc)
      err(formatPdaInventoryError(e))
      return 'rejected'
    } finally {
      setQuerying(false)
    }
  }, [querying, err, ok])

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="库存查询"
        onBack={() => navigate('/pda')}
      />
      <PdaFlash flash={flash} />

      <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto px-4 py-4 w-full">
        {results === null && locationResult === null ? (
          <PdaEmptyCard
            icon={<Search className="h-12 w-12 text-muted-foreground" />}
            title="扫描条码或库位开始查询"
            description="支持扫描整件库存码（I…）、散件盒条码（B…）或货架库位条码/编码（R…）查看在库信息"
          />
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
                <span className="shrink-0 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold tabular-nums text-primary">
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
                  <p className="text-xs text-primary/80">合计数量</p>
                  <p className="mt-0.5 text-sm font-bold text-primary">{formatQty(locationResult.summary.totalQty)}</p>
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
              onClick={() => { setLocationResult(null); setLastBarcode('') }}
              className="min-h-11 w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-muted-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              清除结果
            </button>
          </>
        ) : (
          <>
            <p className="px-1 text-xs text-muted-foreground tabular-nums">
              {results && results.length > 0 ? `条码 ${lastBarcode}：${results.length} 个库存条码` : `条码 ${lastBarcode}：未找到`}
            </p>
            {(results ?? []).map(c => <ContainerRow key={c.containerId} c={c} />)}
            <button
              type="button"
              onClick={() => { setResults(null); setLastBarcode('') }}
              className="min-h-11 w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-muted-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              清除结果
            </button>
          </>
        )}
      </div>

      <PdaBottomBar>
        <PdaScanner onScan={doQuery} placeholder="扫描库存条码（I…/B…）或库位码（R…）" disabled={querying} busy={querying} />
      </PdaBottomBar>
    </div>
  )
}
