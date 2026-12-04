/**
 * PDA 只读库存查询（无副作用）
 * 路由：/pda/inventory-query
 *
 * 扫描库存条码（I…/B…）→ 展示容器在库信息（商品/仓库/库位/批次/效期/剩余量）。
 * 只读查询：不提供改数量、移库位等任何决策入口（守 docs/claude-md-archive-2026-09-04.md「仓库端只执行不决策」）。
 * 数据权限由后端 scopeFilter 按用户仓库范围过滤。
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
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { queryInventoryByBarcodeApi, type InventoryQueryContainer } from '@/api/inventory'
import { formatPdaInventoryError, PDA_INVENTORY_NOT_FOUND } from '@/utils/displayFormatters'
import { formatDisplayDate } from '@/lib/dateTime'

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

export default function PdaInventoryQueryPage() {
  const navigate = useNavigate()
  const { flash, err, ok } = usePdaFeedback()
  const [results, setResults] = useState<InventoryQueryContainer[] | null>(null)
  const [lastBarcode, setLastBarcode] = useState('')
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

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader title="库存查询" subtitle="扫描库存条码查看在库信息" onBack={() => navigate('/pda')} />
      <PdaFlash flash={flash} />
      <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto p-3 w-full">
        {results === null ? (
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
        )}
      </div>
      <PdaBottomBar>
        <PdaScanner onScan={doQuery} placeholder="扫描库存条码（I…/B…）" disabled={querying} busy={querying} />
      </PdaBottomBar>
    </div>
  )
}
