import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { useState, useCallback } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaTaskState } from '@/components/pda/PdaTaskState'
import { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { getReturnTaskByIdApi, receiveReturnApi, checkReturnApi, type ReturnTaskActionResult, type ReturnTaskItem } from '@/api/returns'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { parseBarcode } from '@/utils/barcode'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { qtyStep, quantityInputError, roundQuantity } from '@/lib/qtyStep'

export default function PdaSaleReturnReceivePage() {
  const { id } = useParams<{ id: string }>()
  return <SaleReturnReceive key={id} taskId={Number(id)} />
}

function parseQtyDraft(raw: string): number {
  const trimmed = raw.trim()
  if (!trimmed) return 0
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : Number.NaN
}

function SaleReturnReceive({ taskId }: { taskId: number }) {
  const nav = useNavigate()
  const { flash, ok, err, warn } = usePdaFeedback()
  const [productId, setProductId] = useState<number | null>(null)
  // 「只能整数」的商品把收货/质检数量框的 step 切成 1（迁移 254）
  const allowDecimalOf = useProductQtyPolicies([productId])
  // 数量框存原始输入字符串，避免输入 "0." 或 "1.05" 时被 Number() 截断丢失小数点
  const [boxes, setBoxes] = useState<string[]>([''])
  const [rejectedQty, setRejectedQty] = useState('')
  const [draftPhase, setDraftPhase] = useState<'qty' | 'check' | null>(null)
  const [labelReceipt, setLabelReceipt] = useState<Partial<ReturnTaskActionResult> | null>(null)

  const isOnline = useNetworkStatus() === 'online'
  const { data: task, isLoading, isError, refetch } = useQuery({
    queryKey: ['pda-return-task', taskId],
    queryFn: () => getReturnTaskByIdApi(taskId),
    enabled: !!taskId,
    refetchInterval: isOnline ? 10_000 : false,
  })

  const groupedItems = (task?.items || []).reduce((acc, item) => {
    const key = item.productId
    if (!acc[key]) acc[key] = { ...item, totalExpected: 0, totalReceived: 0, totalChecked: 0 }
    acc[key].totalExpected = roundQuantity(acc[key].totalExpected + item.expectedQty)
    acc[key].totalReceived = roundQuantity(acc[key].totalReceived + item.receivedQty)
    acc[key].totalChecked = roundQuantity(acc[key].totalChecked + item.checkedQty)
    return acc
  }, {} as Record<number, ReturnTaskItem & { totalExpected: number; totalReceived: number; totalChecked: number }>)

  const productList = Object.values(groupedItems)

  const selectedProduct = productId == null ? undefined : groupedItems[productId]
  const taskPhase = task?.status === 1 || task?.status === 2 ? 'qty' : task?.status === 3 ? 'check' : null
  const step = taskPhase && taskPhase === draftPhase && selectedProduct ? taskPhase : 'select'
  const remaining = selectedProduct ? roundQuantity(selectedProduct.totalExpected - selectedProduct.totalReceived) : 0
  const onConfirmed = useCallback((receipt: Partial<ReturnTaskActionResult>) => {
    setLabelReceipt(receipt)
    ok('已提交并记录结果')
    void refetch()
    setProductId(null)
    setBoxes([''])
    setRejectedQty('')
    setDraftPhase(null)
  }, [refetch, ok])
  const receiveAction = useCriticalPdaAction<Partial<ReturnTaskActionResult>>({
    action: `return.receive.${taskId}`,
    requestAction: 'return.receive',
    label: `退货收货 ${task?.taskNo || ''}`,
    onConfirmed,
  })

  const checkAction = useCriticalPdaAction<Partial<ReturnTaskActionResult>>({
    action: `return.check.${taskId}`,
    requestAction: 'return.check',
    label: `退货质检 ${task?.taskNo || ''}`,
    onConfirmed,
  })

  const actions = [receiveAction, checkAction]
  const locked = actions.some(action => action.submitBlocked || action.phase !== 'idle')
  const selectProduct = useCallback((id: number) => {
    if (locked || !taskPhase) return
    setProductId(id)
    setBoxes([''])
    setRejectedQty('')
    setDraftPhase(taskPhase)
  }, [locked, taskPhase])
  const handleScan = useCallback((raw: string): PdaScanOutcome => {
    const trimmed = raw.trim()
    if (!trimmed || locked || !taskPhase) return 'ignored'
    const parsed = parseBarcode(trimmed)
    // 现场标签上印的通常是商品编码（SKU0001），而 ERP 早已不再维护商品条码
    //（见 docs/pda-receive-remove-scan-2026-09-14.md）。此前这里只接受 P<id>/PRD<id>，
    // 扫商品编码一律被拒，退货收货在真机上根本用不了（2026-09-17 续测发现）。
    // 现在：商品编码、P<id>/PRD<id> 商品条码、纯数字 ID 都尝试匹配当前退货任务明细。
    const product =
      productList.find(p => p.productCode === trimmed)
      || productList.find(p => parsed?.type === 'product' && p.productId === Number(parsed.id))
      || (/^\d+$/.test(trimmed) ? productList.find(p => p.productId === Number(trimmed)) : undefined)
    if (!product) {
      err('这件货不在本退货单，请核对条码或点选商品')
      return 'rejected'
    }
    ok(`${product.productName} ${product.productCode}`)
    selectProduct(product.productId)
    return 'accepted'
  }, [productList, err, ok, locked, selectProduct, taskPhase])

  const notices = actions.map((action, index) => {
    // 非当前阶段也可能有待核对的收货或质检记录。
    const currentPhase = index === 0 ? 'qty' : 'check'
    if (taskPhase !== currentPhase && !action.pendingRecord && !action.lastErrorMessage && action.phase === 'idle') return null
    return <PdaCriticalActionNotice key={index} {...action}
      onConfirm={() => void action.confirmPending()} onClear={action.clearPending} onDismissError={action.clearError} />
  })

  const terminalNotice = (
    <div className="mx-auto w-full max-w-md space-y-3 px-4 pt-4">
      {notices}
      <ReturnLabelReceiptView receipt={labelReceipt} />
    </div>
  )

  if (isError || isLoading) return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader title={task && task.status >= 3 ? '退货质检' : '退货收货'} onBack={() => nav('/pda/sale-return')} />
      <div className="mx-auto w-full max-w-md space-y-3 p-4">
        {notices}
        {isError ? <PdaQueryError onRetry={() => { void refetch() }} /> : <PdaLoading className="h-40" />}
        <ReturnLabelReceiptView receipt={labelReceipt} />
      </div>
    </div>
  )

  if (!task) return (
    <PdaTaskState
      notice={terminalNotice}
      title="任务不存在"
      description="未找到该退货任务，请返回退货列表重新选择。"
      actionText="返回退货列表"
      onAction={() => nav('/pda/sale-return')}
    />
  )

  if (!task.submittedAt) return (
    <PdaTaskState
      notice={terminalNotice}
      title="退货单未提交"
      description="请先在 ERP 提交退货单"
      actionText="返回退货列表"
      onAction={() => nav('/pda/sale-return')}
    />
  )

  if (!taskPhase) {
    const hasPending = actions.some(action => !!action.pendingRecord)
    return (
      <PdaTaskState
        notice={terminalNotice}
        title={task.status === 4 ? '退货质检' : '退货任务已结束'}
        description={task.status === 4 ? '质检完成，请贴好对应标签后进入上架' : '退货任务已结束'}
        actionText={task.status === 4 && !hasPending ? '前往退货上架' : '返回退货列表'}
        onAction={() => {
          if (task.status === 4 && !hasPending) nav(`/pda/sale-return/${taskId}/putaway`)
          else nav('/pda/sale-return')
        }}
        secondaryText={task.status === 4 && !hasPending ? '返回退货列表' : undefined}
        onSecondary={task.status === 4 && !hasPending ? () => nav('/pda/sale-return') : undefined}
      />
    )
  }

  const parsedBoxes = boxes.map(parseQtyDraft)
  const allBoxesValid = parsedBoxes.every(q => Number.isFinite(q))
  const totalQty = allBoxesValid ? roundQuantity(parsedBoxes.reduce((sum, qty) => sum + qty, 0)) : 0
  const passedQtyNum = parseQtyDraft(boxes[0] ?? '')
  const rejectedQtyNum = parseQtyDraft(rejectedQty)
  const allowDecimal = allowDecimalOf(productId)

  const canReceive = parsedBoxes.length > 0 && parsedBoxes.every(qty => Number.isFinite(qty) && qty > 0) && totalQty <= remaining
  const canCheck = Boolean(selectedProduct)
    && Number.isFinite(passedQtyNum) && Number.isFinite(rejectedQtyNum)
    && passedQtyNum >= 0 && rejectedQtyNum >= 0 && passedQtyNum + rejectedQtyNum > 0
    && roundQuantity(passedQtyNum + rejectedQtyNum) <= roundQuantity(selectedProduct!.totalReceived - selectedProduct!.totalChecked)

  async function doReceive() {
    if (!selectedProduct || step !== 'qty' || locked || !canReceive) return
    for (let idx = 0; idx < boxes.length; idx++) {
      const precisionErr = quantityInputError(boxes[idx] ?? '', !allowDecimal)
      if (precisionErr) {
        err(`第 ${idx + 1} 箱 ${precisionErr}`)
        return
      }
    }
    const body = { productId: selectedProduct.productId, packages: parsedBoxes.map(qty => ({ qty: roundQuantity(qty) })) }
    try {
      await receiveAction.run(
        (requestKey, config) => receiveReturnApi(taskId, body, requestKey, config),
        { taskId, productName: selectedProduct.productName, requestBody: body },
      )
    } catch (error) { err(error instanceof Error ? error.message : '退货收货失败，请重试') }
  }

  async function doCheck() {
    if (!selectedProduct || step !== 'check' || locked || !canCheck) return
    const passedErr = quantityInputError(boxes[0] ?? '', !allowDecimal)
    if (passedErr) { err(`合格数量：${passedErr}`); return }
    const rejectedErr = quantityInputError(rejectedQty, !allowDecimal)
    if (rejectedErr) { err(`拒收数量：${rejectedErr}`); return }
    const body = { productId: selectedProduct.productId, passedQty: roundQuantity(passedQtyNum), rejectedQty: roundQuantity(rejectedQtyNum) }
    try {
      await checkAction.run(
        (requestKey, config) => checkReturnApi(taskId, body, requestKey, config),
        { taskId, productName: selectedProduct.productName, requestBody: body },
      )
    } catch (error) { err(error instanceof Error ? error.message : '退货质检失败，请重试') }
  }

  const handleBack = () => {
    if (step !== 'select') {
      if (actions.some(a => a.phase === 'submitting' || a.confirming || Boolean(a.pendingRecord))) {
        warn('当前提交处理中或结果待确认，暂不能切换商品')
        return
      }
      setProductId(null)
      setBoxes([''])
      setRejectedQty('')
      setDraftPhase(null)
      return
    }
    nav('/pda/sale-return')
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title={task.status <= 2 ? '退货收货' : '退货质检'}
        subtitle={task.taskNo}
        backLabel={step !== 'select' ? '← 重选商品' : '← 返回'}
        onBack={handleBack}
      />
      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto px-4 py-4 max-w-md mx-auto w-full space-y-3">
        <ReturnLabelReceiptView receipt={labelReceipt} />
        {notices}
        {/* 产品列表 */}
        {step === 'select' && productList.map(p => {
          const isCheckPhase = taskPhase === 'check'
          const targetTotal = isCheckPhase ? p.totalReceived : p.totalExpected
          const doneTotal = isCheckPhase ? p.totalChecked : p.totalReceived
          const pendingLine = targetTotal > doneTotal
          const pct = targetTotal > 0 ? Math.min(100, (doneTotal / targetTotal) * 100) : 0
          return (
            <PdaCard key={p.productId} className="w-full" active={pendingLine} onClick={locked ? undefined : () => selectProduct(p.productId)}>
              <div className="flex justify-between items-center">
                <div className="min-w-0 flex-1 text-left">
                  <PdaProductIdentity code={p.productCode} name={p.productName} view="overview" />
                </div>
                <div className="shrink-0 ml-2 text-right text-sm tabular-nums text-muted-foreground">
                  {isCheckPhase
                    ? `已收 ${p.totalReceived} / 已质检 ${p.totalChecked}`
                    : `应退 ${p.totalExpected} / 已收 ${p.totalReceived}`}
                </div>
              </div>
              {pendingLine && (
                <div className="mt-2 h-1.5 bg-muted rounded-full overflow-hidden">
                  <div className={`h-full rounded-full transition-all motion-reduce:transition-none ${pct >= 100 ? 'bg-success' : 'bg-primary'}`} style={{ width: `${pct}%` }} />
                </div>
              )}
            </PdaCard>
          )
        })}

        {/* 数量录入 */}
        {step === 'qty' && selectedProduct && (
          <PdaCard>
            <div className="mb-3"><PdaProductIdentity code={selectedProduct.productCode} name={selectedProduct.productName} view="detail" /></div>
            <div className="mb-3 flex items-baseline justify-between rounded-xl bg-primary/[0.06] px-3 py-2 text-sm tabular-nums">
              <span className="text-muted-foreground">可收数量</span>
              <span className="text-lg font-black text-primary">{remaining} <span className="text-xs font-medium">{selectedProduct.unit}</span></span>
            </div>
            <div className="space-y-2.5">
              {boxes.map((qty, i) => (
                <div key={i} className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium tabular-nums text-muted-foreground">箱{i + 1}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input aria-label={`箱${i + 1}数量`} data-scanner-manual="true" disabled={locked} quantity type="number" inputMode={allowDecimal ? 'decimal' : 'numeric'} min={0} step={qtyStep(allowDecimal)} value={qty} className="min-h-12 min-w-0 flex-1 font-mono text-lg tabular-nums"
                      onChange={e => {
                        const next = [...boxes]
                        next[i] = e.target.value
                        setBoxes(next)
                      }}
                    />
                    {i === boxes.length - 1 && (
                      <Button className="w-12 shrink-0 px-0" variant="outline" size="pda" disabled={locked} aria-label="添加一箱" onClick={() => setBoxes([...boxes, ''])}>+</Button>
                    )}
                    {boxes.length > 1 && (
                      <Button className="w-12 shrink-0 px-0" variant="outline" size="pda" disabled={locked} aria-label={`删除箱${i + 1}`} onClick={() => setBoxes(boxes.filter((_, j) => j !== i))}>-</Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <div className="text-right text-sm font-semibold tabular-nums mt-3">合计：{totalQty} {selectedProduct.unit}</div>
          </PdaCard>
        )}

        {/* 质检确认 */}
        {step === 'check' && selectedProduct && (
          <PdaCard>
            <div className="mb-3"><PdaProductIdentity code={selectedProduct.productCode} name={selectedProduct.productName} view="detail" /></div>
            <div className="text-sm tabular-nums text-muted-foreground mb-3">
              已收货：{selectedProduct.totalReceived} {selectedProduct.unit} · 待质检：<span className="font-bold text-primary">{roundQuantity(selectedProduct.totalReceived - selectedProduct.totalChecked)}</span> {selectedProduct.unit}
            </div>
            <div className="mb-3">
              <span className="text-sm">质检通过数量：</span>
              <Input aria-label="质检通过数量" data-scanner-manual="true" disabled={locked} quantity type="number" inputMode={allowDecimal ? 'decimal' : 'numeric'} min={0} step={qtyStep(allowDecimal)} value={boxes[0] ?? ''} className="min-h-12 font-mono text-lg tabular-nums mt-1"
                onChange={e => setBoxes([e.target.value])}
              />
            </div>
            <div className="mb-1">
              <span className="text-sm text-destructive-ink">不合格数量：</span>
              <Input aria-label="不合格数量" data-scanner-manual="true" disabled={locked} quantity type="number" inputMode={allowDecimal ? 'decimal' : 'numeric'} min={0} step={qtyStep(allowDecimal)} value={rejectedQty} className="min-h-12 font-mono text-lg tabular-nums mt-1"
                onChange={e => setRejectedQty(e.target.value)}
              />
            </div>
          </PdaCard>
        )}
      </div>

      {(step === 'select' || (step === 'qty' && selectedProduct) || (step === 'check' && selectedProduct)) && (
        <PdaBottomBar>
          {step === 'select' && (
            <PdaScanner onScan={handleScan} disabled={locked} placeholder="扫描商品条码…" />
          )}
          {step === 'qty' && selectedProduct && (
            <>
              <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                <span className="text-muted-foreground">
                  本次 <strong className="font-semibold text-foreground">{boxes.length}</strong> 箱 · 合计{' '}
                  <strong className={totalQty > remaining ? 'font-semibold text-destructive-ink' : 'font-semibold text-foreground'}>
                    {totalQty} {selectedProduct.unit}
                  </strong>
                </span>
                <span className="text-muted-foreground">可收 {remaining} {selectedProduct.unit}</span>
              </div>
              <Button size="pda" className="min-h-11 px-4 w-full text-base font-semibold tabular-nums" disabled={locked || !canReceive}
                onClick={() => void doReceive()}
              >
                {totalQty > 0 ? `确认收货 ${totalQty} ${selectedProduct.unit}` : '请填写收货数量'}
              </Button>
            </>
          )}
          {step === 'check' && selectedProduct && (
            <>
              <div className="flex items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
                <span>
                  待质检 <strong className="font-semibold text-foreground">{roundQuantity(selectedProduct.totalReceived - selectedProduct.totalChecked)} {selectedProduct.unit}</strong>
                </span>
                <span>
                  本次合计 <strong className="font-semibold text-foreground">{roundQuantity((Number.isFinite(passedQtyNum) ? passedQtyNum : 0) + (Number.isFinite(rejectedQtyNum) ? rejectedQtyNum : 0))} {selectedProduct.unit}</strong>
                </span>
              </div>
              <Button size="pda" className="min-h-11 px-4 w-full text-base font-semibold tabular-nums" disabled={locked || !canCheck}
                onClick={() => void doCheck()}
              >
                {((Number.isFinite(passedQtyNum) && passedQtyNum > 0) || (Number.isFinite(rejectedQtyNum) && rejectedQtyNum > 0))
                  ? `确认质检：合格 ${Number.isFinite(passedQtyNum) ? roundQuantity(passedQtyNum) : 0}${Number.isFinite(rejectedQtyNum) && rejectedQtyNum > 0 ? `，不合格 ${roundQuantity(rejectedQtyNum)}` : ''} ${selectedProduct.unit}`
                  : '请填写质检数量'}
              </Button>
            </>
          )}
        </PdaBottomBar>
      )}

    </div>
  )
}

function ReturnLabelReceiptView({ receipt }: { receipt: Partial<ReturnTaskActionResult> | null }) {
  if (!receipt?.containers?.length) return null
  return (
    <section aria-label="退货条码标签" className="space-y-2 rounded-md border p-3 text-sm">
      <p className="font-medium">本次条码标签</p>
      <p className="text-muted-foreground">请按数量分开放置并贴上对应标签；质检拆分后应更换旧标签。</p>
      {/* 2026-09-14 起没有可用打印机也会留一条打印记录，退货容器同样会出现在「打印记录」页，
          现场先解决打印机，再从那里补打（系统内唯一补打入口）。 */}
      {(receipt.noPrinterCount || 0) > 0 ? (
        <p role="alert" className="text-destructive-ink">{receipt.noPrinterCount} 张标签未找到可用标签打印机，收货已记录并留有打印记录；请先配置标签打印机，再到「打印记录」页补打后再扫码上架。</p>
      ) : <p role="status" className="text-muted-foreground">{receipt.printJobIds?.length || 0} 张标签已加入打印队列，请确认出纸后贴标。</p>}
      <ul className="divide-y">
        {receipt.containers.map(container => (
          <li key={container.containerId} className="flex justify-between gap-3 py-2">
            <div className="min-w-0"><p className="font-mono font-semibold [overflow-wrap:anywhere]">{container.barcode}</p><p className="text-muted-foreground">{container.status === 5 ? '待质检' : container.status === 4 ? '待上架' : '不合格'}</p></div>
            <span className="shrink-0 font-medium tabular-nums">数量 {container.qty}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}
