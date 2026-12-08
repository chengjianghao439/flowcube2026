import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
/**
 * PDA 扫码盘点（文档13 §4.3）
 * 路由：/pda/stockcheck（进行中的盘点单）、/pda/stockcheck/:id（逐商品扫容器码）
 *
 * 盘点一律扫容器码：
 *  - 个体条码（一件一码）：扫到即计 1，没扫到的判盘亏；
 *  - 数量容器（库存条码/塑料盒）：扫码后填该容器实盘数（预填账面数，多数情况一扫即过）。
 * 实盘数不是人填的总数，而是各容器实盘之和，由扫码集派生。
 * 仓库端只负责如实扫，盈亏判定与提交在 ERP 侧（守 docs/claude-md-archive-2026-09-04.md「仓库端只执行不决策」）。
 *
 * 提交为**整行替换语义**：一次提交该商品扫到的全部容器，天然幂等，断网重来直接重扫覆盖。
 */
import { useState, useCallback, useMemo } from 'react'
import { ScanSearch } from 'lucide-react'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { PdaEmptyCard, PdaListSkeleton, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { PdaTaskState } from '@/components/pda/PdaTaskState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { getPendingScanChecksApi, getScanCheckItemsApi, saveCheckItemScansApi } from '@/api/stockcheck'
import { getContainerByBarcodeApi } from '@/api/inventory'
import type { PendingScanCheck, ScanCheckItem } from '@/types/stockcheck'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { formatPdaActionError, formatPdaErrorMessage } from '@/utils/displayFormatters'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { qtyStep, quantityInputError, roundQuantity } from '@/lib/qtyStep'

interface ScannedContainer {
  barcode: string
  individual: boolean
  bookQty: number | null
  countedQty: number
  countedQtyText: string
}

// ── 待盘点单列表 ──
function CheckList() {
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-stockcheck-pending'],
    // 重进列表必须立刻取最新数据（2026-09-17 验收 ISSUE-017：新派发单据长时间看不到）
    refetchOnMount: 'always',
    queryFn: () => getPendingScanChecksApi().then(r => r ?? []),
    refetchInterval: isOnline ? 15_000 : false,
  })
  const list: PendingScanCheck[] = data ?? []
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="扫码盘点"
        subtitle="逐商品扫描在架库存条码"
        onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />
      <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] w-full">
        {isLoading && <PdaListSkeleton />}
        {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
        {!isLoading && !isError && list.length === 0 && (
          <PdaEmptyCard
            icon={<ScanSearch className="h-12 w-12 text-muted-foreground" />}
            title="暂无进行中的盘点单"
            description="请在 ERP 下发盘点单后再回来扫码。"
          />
        )}
        {!isLoading && !isError && list.map(c => (
          <button key={c.id} type="button" className="w-full rounded-2xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => navigate(`/pda/stockcheck/${c.id}`)}>
            <PdaCard>
              <div className="flex items-center justify-between">
                <div className="text-left">
                  <p className="font-medium text-foreground">{c.checkNo}</p>
                  <p className="text-xs text-muted-foreground">{c.warehouseName}</p>
                </div>
                {c.itemCount === 0
                  // 空盘点单（历史数据）：在 PDA 上明说无法盘点，并指出收口入口，
                  // 不要显示「待盘 0/0」这种看不出怎么办的状态（2026-09-17 验收 ISSUE-009）。
                  ? <span className="text-xs text-warning-ink text-right">无盘点明细<br />请在 ERP 取消后重建</span>
                  : <span className="text-sm tabular-nums">待盘 <b className="text-warning-ink">{c.pendingCount}</b>/{c.itemCount}</span>}
              </div>
            </PdaCard>
          </button>
        ))}
      </div>
    </div>
  )
}

// ── 单盘点单作业：选商品 → 逐只扫容器码 → 提交该商品 ──
function CheckWork({ checkId }: { checkId: number }) {
  const navigate = useNavigate()
  const { flash, ok, err } = usePdaFeedback()
  const [activeItem, setActiveItem] = useState<ScanCheckItem | null>(null)
  // 「只能整数」的商品把实盘数量框的 step 切成 1（迁移 254）
  const allowDecimalOf = useProductQtyPolicies([activeItem?.productId])
  const [scanned, setScanned] = useState<ScannedContainer[]>([])
  const [checking, setChecking] = useState(false)
  const [zeroSubmitConfirmOpen, setZeroSubmitConfirmOpen] = useState(false)

  const { data: detail, isLoading, isError, refetch } = useQuery({
    queryKey: ['pda-stockcheck', checkId],
    queryFn: () => getScanCheckItemsApi(checkId),
  })

  const saveAction = useCriticalPdaAction<{ scannedContainers: number; actualQty: number; bookQty: number; diffQty: number }>({
    action: `stockcheck.scan.${checkId}`,
    requestAction: 'stockcheck.scan',
    label: `扫码盘点 ${detail?.checkNo || ''}`,
    onConfirmed: (data) => {
      ok(`已记录 ${data.scannedContainers} 个条码、实盘 ${data.actualQty}（账面 ${data.bookQty}，差异 ${data.diffQty > 0 ? '+' : ''}${data.diffQty}）`)
      setActiveItem(null)
      setScanned([])
      refetch()
    },
    retryExecutor: (record, requestKey, config) => {
      const itemId = Number(record.metadata?.itemId)
      const body = record.metadata?.requestBody as { scans: { barcode: string; countedQty?: number }[] } | undefined
      if (!itemId || record.metadata?.checkId !== checkId || !body || !Array.isArray(body.scans)) throw Error('原盘点内容不完整，请只查询并核对原操作')
      return saveCheckItemScansApi(checkId, itemId, body.scans, requestKey, config)
    },
  })

  // 扫到容器码：先查容器——个体直接计 1；数量容器预填账面剩余、现场可改
  const addContainer = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const bc = raw.trim()
    if (!bc || !activeItem || checking) return 'ignored'
    if (scanned.some(s => s.barcode.toUpperCase() === bc.toUpperCase())) {
      err(`条码 ${bc} 已扫过`)
      return 'rejected'
    }
    setChecking(true)
    try {
      const d = await getContainerByBarcodeApi(bc, { skipGlobalError: true })
      if (d.productId !== activeItem.productId) {
        err(`条码 ${bc} 不是商品「${activeItem.productName}」的库存条码`)
        return 'rejected'
      }
      if (d.containerStatus !== 'stored') {
        err(`${bc} 不是在库条码，不能盘点`)
        return 'rejected'
      }
      if (d.lockedByTaskId) {
        err(`${bc} 正在拣货占用中，不能录入盘点`)
        return 'rejected'
      }
      if (d.individual) {
        setScanned(prev => [...prev, { barcode: d.barcode, individual: true, bookQty: 1, countedQty: 1, countedQtyText: '1' }])
        ok(`单件 ${d.barcode} 计 1（已扫 ${scanned.length + 1} 个）`)
      } else {
        setScanned(prev => [...prev, { barcode: d.barcode, individual: false, bookQty: d.remainingQty, countedQty: d.remainingQty, countedQtyText: String(d.remainingQty) }])
        ok(`已扫 ${d.barcode}（账面 ${d.remainingQty}，请核对实物数量）`)
      }
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaActionError(e, '条码查询失败'))
      return 'rejected'
    } finally {
      setChecking(false)
    }
  }, [activeItem, checking, scanned, err, ok])

  const submit = useCallback(() => {
    if (!activeItem) return
    if (saveAction.submitBlocked) { err(saveAction.blockedReason || '当前不可提交'); return }
    const allowDecimal = allowDecimalOf(activeItem.productId)
    for (const s of scanned) {
      if (s.individual) continue
      const raw = s.countedQtyText.trim()
      if (!raw) { err(`请填写 ${s.barcode} 的实盘数量（盘亏请显式填 0）`); return }
      const precisionErr = quantityInputError(raw, !allowDecimal)
      if (precisionErr) { err(`${s.barcode} ${precisionErr}`); return }
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 0) { err(`${s.barcode} 实盘数量不能为负数`); return }
      if (!allowDecimal && !Number.isInteger(n)) { err(`${s.barcode} 该商品只允许填写整数数量`); return }
      if (s.bookQty != null && n > s.bookQty + 1e-9) { err(`${s.barcode} 实盘数量不能大于账面数 ${s.bookQty}`); return }
    }
    const requestBody = { scans: scanned.map(s => s.individual ? { barcode: s.barcode } : { barcode: s.barcode, countedQty: roundQuantity(Number(s.countedQtyText.trim())) }) }
    saveAction.run(
      (requestKey, config, metadata) => saveCheckItemScansApi(checkId, Number(metadata!.itemId), (metadata!.requestBody as typeof requestBody).scans, requestKey, config),
      { checkId, itemId: activeItem.id, productName: activeItem.productName, requestBody },
    ).catch((e: unknown) => err(formatPdaErrorMessage((e as { message?: string })?.message, '记录失败，请重试')))
  }, [activeItem, allowDecimalOf, scanned, checkId, saveAction, err])

  const totalCounted = useMemo(() => roundQuantity(scanned.reduce((sum, s) => sum + s.countedQty, 0)), [scanned])
  const diffPreview = useMemo(() => {
    if (!activeItem) return null
    return roundQuantity(totalCounted - activeItem.bookQty)
  }, [activeItem, totalCounted])

  const recoveryNotice = <PdaCriticalActionNotice blockedReason={saveAction.blockedReason} pendingRecord={saveAction.pendingRecord}
    confirming={saveAction.confirming} phase={saveAction.phase} phaseMessage={saveAction.phaseMessage} lastErrorMessage={saveAction.lastErrorMessage}
    onConfirm={() => { void saveAction.confirmPending() }} onRetry={saveAction.canRetry ? () => { void saveAction.retryPending().catch(e => err(e.message)) } : undefined}
    onClear={() => saveAction.clearPending()}
    onDismissError={() => saveAction.clearError()} />

  if (isLoading) return <div className="flex min-h-screen flex-col bg-background"><PdaHeader title="扫码盘点" onBack={() => navigate('/pda/stockcheck')} /><div className="mx-auto w-full max-w-md p-4">{recoveryNotice}<PdaLoading /></div></div>
  if (isError) return <div className="min-h-screen bg-background"><PdaHeader title="扫码盘点" onBack={() => navigate('/pda/stockcheck')} /><div className="mx-auto max-w-md p-4">{recoveryNotice}<PdaQueryError onRetry={() => { void refetch() }} /></div></div>
  if (!detail) return (
    <PdaTaskState
      title="盘点单不存在"
      notice={recoveryNotice}
      description="未找到该盘点单，请返回列表刷新查看。"
      actionText="返回盘点列表"
      onAction={() => navigate('/pda/stockcheck')}
    />
  )

  // ── 作业中：某商品逐只扫容器 ──
  if (activeItem) {
    const allowDecimal = allowDecimalOf(activeItem.productId)
    return (
      <div className="flex min-h-screen flex-col bg-background">
        <PdaHeader title={activeItem.productCode || '盘点作业'} subtitle={`账面 ${activeItem.bookQty} ${activeItem.unit} · ${activeItem.bookContainerCount} 个在库条码`}
          backLabel="← 商品列表" onBack={() => {
            if (saveAction.phase === 'submitting' || saveAction.confirming || Boolean(saveAction.pendingRecord)) {
              err(saveAction.blockedReason || '盘点正在提交或待确认，暂不能退出当前商品')
              return
            }
            setActiveItem(null)
            setScanned([])
          }} />
        <PdaFlash flash={flash} />
        <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto px-4 py-3 w-full">
          {recoveryNotice}
          <PdaCard>
            <div className="mb-3"><PdaProductIdentity code={activeItem.productCode} name={activeItem.productName} view="detail" /></div>
            <p className="text-sm">
              扫描<b>在架的每一个库存条码</b>：已扫 <b className="tabular-nums text-primary">{scanned.length}</b> 个 · 实盘 <b className="tabular-nums text-primary">{totalCounted}</b>
              {diffPreview !== null && diffPreview !== 0 && (
                <span className={diffPreview > 0 ? ' text-success-ink' : ' text-warning-ink'}>
                  （账面 {activeItem.bookQty}，差 {diffPreview > 0 ? '+' : ''}{diffPreview}）
                </span>
              )}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">扫完该商品的全部实物后点「提交本商品」；<b>没扫到的条码会被判为盘亏</b>，请务必扫全。数量框预填账面数，实物少了就改成实际数。</p>
          </PdaCard>

          <PdaCard>
            <p className="mb-2 text-sm font-medium">已扫条码（{scanned.length}）</p>
            {scanned.length === 0 && <p className="py-4 text-center text-xs text-muted-foreground">尚未扫描（扫码枪对准库存条码 / 塑料盒条码）</p>}
            <div className="space-y-2">
              {scanned.map(s => (
                <div key={s.barcode} className="rounded-xl border border-border/60 bg-background px-3 py-2 text-sm space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-doc-code min-w-0 font-mono [overflow-wrap:anywhere]">{s.barcode}</span>
                    <button type="button" className="min-h-11 min-w-11 shrink-0 rounded-md px-2 text-xs text-destructive-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={saveAction.submitBlocked} onClick={() => { if (!saveAction.submitBlocked) setScanned(prev => prev.filter(x => x.barcode !== s.barcode)) }}
                    >移除</button>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    {s.individual ? (
                      <span>单件 ×1</span>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <span>实盘</span>
                        <Input quantity
                          type="number" inputMode={allowDecimal ? 'decimal' : 'numeric'} min={0} max={s.bookQty ?? undefined} step={qtyStep(allowDecimal)}
                          data-scanner-manual="true"
                          aria-label={`${s.barcode} 实盘数量`} className="min-h-11 w-24 text-right tabular-nums"
                          disabled={saveAction.submitBlocked}
                          value={s.countedQtyText}
                          onChange={e => {
                            if (saveAction.submitBlocked) return
                            const text = e.target.value
                            const v = text.trim() === '' ? 0 : Number(text)
                            setScanned(prev => prev.map(x => x.barcode === s.barcode ? { ...x, countedQtyText: text, countedQty: Number.isFinite(v) ? v : 0 } : x))
                          }}
                        />
                        <span className={`tabular-nums ${s.countedQty !== s.bookQty ? 'text-warning-ink' : ''}`}>/ 账面 {s.bookQty ?? '待核对'}</span>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </PdaCard>
        </div>
        <PdaBottomBar>
          <PdaScanner onScan={addContainer} placeholder="扫描在架库存条码" busy={checking} disabled={checking || saveAction.submitBlocked} />
          <Button
            size="pda"
            className="w-full"
            disabled={saveAction.submitBlocked || saveAction.phase === 'submitting' || checking}
            onClick={() => {
              if (scanned.length === 0) setZeroSubmitConfirmOpen(true)
              else void submit()
            }}
          >
            {saveAction.phase === 'submitting' ? '提交中…' : `提交本商品（${scanned.length} 个条码 / 实盘 ${totalCounted}）`}
          </Button>
        </PdaBottomBar>
        {zeroSubmitConfirmOpen && (
          <PdaDialog
            title="确认按 0 实盘提交"
            description="继续提交将把未扫条码全部判为盘亏。"
            onDismiss={() => setZeroSubmitConfirmOpen(false)}
            footer={
              <div className="flex gap-2">
                <Button variant="outline" size="pda" className="flex-1" onClick={() => setZeroSubmitConfirmOpen(false)}>继续扫码</Button>
                <Button
                  variant="destructive"
                  size="pda"
                  className="flex-1"
                  onClick={() => {
                    setZeroSubmitConfirmOpen(false)
                    void submit()
                  }}
                >
                  确认按 0 提交
                </Button>
              </div>
            }
          >
            <p className="text-sm text-foreground">
              当前尚未扫描「{activeItem.productName}」的任何在架条码（账面 <span className="tabular-nums font-semibold">{activeItem.bookQty}</span> {activeItem.unit}），确定按 0 实盘提交吗？
            </p>
          </PdaDialog>
        )}
      </div>
    )
  }

  // ── 商品列表 ──
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title={detail.checkNo}
        subtitle={`${detail.warehouseName} · 扫码盘点`}
        onBack={() => navigate('/pda/stockcheck')}
        right={<PdaRefreshButton onRefresh={() => { void refetch() }} />}
      />
      <PdaFlash flash={flash} />
      <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] w-full">
        {recoveryNotice}
        {detail.items.length === 0 && <PdaCard><p className="py-8 text-center text-sm text-muted-foreground">该盘点单没有明细</p></PdaCard>}
        {detail.items.map(it => {
          const done = it.actualQty != null
          const diff = done && it.actualQty != null ? roundQuantity(it.actualQty - it.bookQty) : 0
          return (
            <button key={it.id} type="button" className="w-full rounded-2xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" disabled={saveAction.submitBlocked} onClick={() => {
              if (saveAction.submitBlocked) return
              setActiveItem(it)
              // 断点续扫：回显已扫集（整行替换语义要求带全量重提交）
              setScanned(it.scans.map(s => ({ barcode: s.barcode, individual: s.individual, bookQty: s.containerBookQty ?? null, countedQty: s.countedQty, countedQtyText: String(s.countedQty) })))
            }}>
              <PdaCard>
                <div className="flex items-center justify-between">
                  <div className="min-w-0 text-left">
                    <PdaProductIdentity code={it.productCode} name={it.productName} view="overview" />
                    <p className="text-xs text-muted-foreground">账面 {it.bookQty} {it.unit} · {it.bookContainerCount} 个在库条码</p>
                  </div>
                  <div className="shrink-0 text-right text-sm">
                    {done
                      ? <span className={diff === 0 ? 'text-success-ink' : 'text-warning-ink'}>
                          已扫 {it.scannedContainerCount} 个{diff !== 0 ? `（${diff > 0 ? '+' : ''}${diff}）` : '（账实一致）'}
                        </span>
                      : <span className="text-muted-foreground">待盘</span>}
                  </div>
                </div>
              </PdaCard>
            </button>
          )
        })}
      </div>
      <PdaBottomBar>
        <p className="w-full text-center text-xs text-muted-foreground">选商品后逐一扫描在架库存条码；盈亏由系统比对账面得出</p>
      </PdaBottomBar>
    </div>
  )
}

export default function PdaStockcheckPage() {
  const { id } = useParams<{ id?: string }>()
  return id ? <CheckWork key={id} checkId={Number(id)} /> : <CheckList />
}
