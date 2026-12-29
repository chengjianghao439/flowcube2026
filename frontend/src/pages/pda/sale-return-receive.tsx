import { progressPercent } from '@/lib/progressPercent'
import { useState, useCallback, useLayoutEffect, useRef } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Layers,
  Package,
  Plus,
  Printer,
  Trash2,
} from 'lucide-react'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import PdaDialog from '@/components/pda/PdaDialog'
import { PdaTaskState } from '@/components/pda/PdaTaskState'
import { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { getReturnTaskByIdApi, getReturnScanProductApi, receiveReturnApi, checkReturnApi, type ReturnTaskActionResult, type ReturnTaskItem } from '@/api/returns'
import { pdaQuantityInput } from '@/lib/pdaInput'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { qty as formatQty } from '@/lib/format'
import { quantityInputError, roundQuantity } from '@/lib/qtyStep'
import { validateBatchSplitInput } from '@/lib/batchSplitInput'

export default function PdaSaleReturnReceivePage() {
  const { id } = useParams<{ id: string }>()
  return <SaleReturnReceive key={id} taskId={Number(id)} />
}

function parseQtyDraft(raw: string): number {
  const trimmed = raw.trim().replace(/,/g, '')
  if (!trimmed) return 0
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : Number.NaN
}

function defaultBoxFill(boxRate?: number | null): string {
  return boxRate && boxRate > 1 && Number.isInteger(boxRate) ? String(boxRate) : ''
}

function SaleReturnReceive({ taskId }: { taskId: number }) {
  const nav = useNavigate()
  const { flash, ok, err, warn } = usePdaFeedback()
  const canExecuteReturn = usePdaWriteAccess(PERMISSIONS.RETURN_ORDER_EXECUTE)
  const [productId, setProductId] = useState<number | null>(null)
  // 「只能整数」的商品把收货/质检数量框的 step 切成 1（迁移 254）
  const allowDecimalOf = useProductQtyPolicies(canExecuteReturn ? [productId] : [])
  // 收货阶段：仅点收实收数量（不提前打标）
  const [receiveQtyStr, setReceiveQtyStr] = useState('')
  // 质检阶段：合格品逐箱录入（与采购收货同款，每箱打印 1 张上架标签）+ 不合格数量
  const [boxes, setBoxes] = useState<string[]>([''])
  const [rejectedQty, setRejectedQty] = useState('')
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchCount, setBatchCount] = useState('')
  const [batchPerBox, setBatchPerBox] = useState('')
  const [draftPhase, setDraftPhase] = useState<'qty' | 'check' | null>(null)
  const [labelReceipt, setLabelReceipt] = useState<Partial<ReturnTaskActionResult> | null>(null)
  const [putawayWarnOpen, setPutawayWarnOpen] = useState(false)
  const [duplicateArmed, setDuplicateArmed] = useState<{ phase: 'qty' | 'check'; productId: number; signature: string } | null>(null)
  const [allRejectConfirmOpen, setAllRejectConfirmOpen] = useState(false)
  const [submitAllRejectConfirmOpen, setSubmitAllRejectConfirmOpen] = useState(false)

  const isOnline = useNetworkStatus() === 'online'
  const { data: task, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-return-task', taskId],
    queryFn: () => getReturnTaskByIdApi(taskId),
    enabled: !!taskId,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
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

  const remainingReceive = selectedProduct ? Math.max(0, roundQuantity(selectedProduct.totalExpected - selectedProduct.totalReceived)) : 0
  const remainingCheck = selectedProduct ? Math.max(0, roundQuantity(selectedProduct.totalReceived - selectedProduct.totalChecked)) : 0

  const resetDraft = useCallback(() => {
    setProductId(null)
    setReceiveQtyStr('')
    setBoxes([''])
    setRejectedQty('')
    setBatchOpen(false)
    setBatchCount('')
    setBatchPerBox('')
    setDraftPhase(null)
    setDuplicateArmed(null)
    setAllRejectConfirmOpen(false)
    setSubmitAllRejectConfirmOpen(false)
  }, [])

  const onReceiveConfirmed = useCallback((receipt: Partial<ReturnTaskActionResult>) => {
    const hasLabels = (receipt.printJobIds?.length || 0) > 0
      || (receipt.noPrinterCount || 0) > 0
      || (receipt.containers?.some(c => c.status === 4) ?? false)
    if (hasLabels) setLabelReceipt(receipt)
    ok(receipt.status === 3 ? '退货收货已点齐，进入退货质检与分箱打标' : '已登记退货收货数量')
    void refetch()
    resetDraft()
  }, [refetch, ok, resetDraft])

  const onCheckConfirmed = useCallback((receipt: Partial<ReturnTaskActionResult>) => {
    setLabelReceipt(receipt)
    const printed = receipt.printJobIds?.length || 0
    ok(printed > 0 ? `质检完成，已登记 ${printed} 张待打印上架标签，请点击打印` : '质检已提交并记录结果')
    void refetch()
    resetDraft()
  }, [refetch, ok, resetDraft])

  const receiveAction = useCriticalPdaAction<Partial<ReturnTaskActionResult>>({
    action: `return.receive.${taskId}`,
    requestAction: 'return.receive',
    label: `退货收货 ${task?.taskNo || ''}`,
    onConfirmed: onReceiveConfirmed,
    retryExecutor: (record, requestKey, config) => {
      const body = record.metadata?.requestBody as { productId?: number; qty?: number; packages?: { qty: number }[] } | undefined
      if (!body || record.metadata?.taskId !== taskId || !body.productId) {
        throw new Error('原退货收货内容不完整，请先核对明细')
      }
      return receiveReturnApi(taskId, body as { productId: number; qty?: number; packages?: { qty: number }[] }, requestKey, config)
    },
  })

  const checkAction = useCriticalPdaAction<Partial<ReturnTaskActionResult>>({
    action: `return.check.${taskId}`,
    requestAction: 'return.check',
    label: `退货质检 ${task?.taskNo || ''}`,
    onConfirmed: onCheckConfirmed,
    retryExecutor: (record, requestKey, config) => {
      const body = record.metadata?.requestBody as { productId?: number; passedQty?: number; passedPackages?: { qty: number }[]; rejectedQty?: number } | undefined
      if (!body || record.metadata?.taskId !== taskId || !body.productId) {
        throw new Error('原退货质检内容不完整，请先核对明细')
      }
      return checkReturnApi(taskId, body as { productId: number; passedQty?: number; passedPackages?: { qty: number }[]; rejectedQty?: number }, requestKey, config)
    },
  })

  const actions = [receiveAction, checkAction]
  const locked = actions.some(action => action.submitBlocked || action.phase !== 'idle')

  const lookup = useRef<AbortController | null>(null)
  const cancelLookup = useCallback(() => {
    lookup.current?.abort()
    lookup.current = null
  }, [])
  // 点选、权限或任务变化、离页后，旧扫码结果不能切换商品或清除已经填写的数量。
  useLayoutEffect(() => cancelLookup, [cancelLookup, task, locked, canExecuteReturn, isError])

  const selectProduct = useCallback((id: number) => {
    if (locked || !taskPhase) return
    cancelLookup()
    const item = groupedItems[id]
    setProductId(id)
    setReceiveQtyStr('')
    setBoxes([''])
    setRejectedQty('')
    setBatchOpen(Boolean(item?.boxRate && item.boxRate > 1))
    setBatchCount('')
    setBatchPerBox(defaultBoxFill(item?.boxRate))
    setDraftPhase(taskPhase)
    setDuplicateArmed(null)
  }, [locked, taskPhase, groupedItems, cancelLookup])

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const trimmed = raw.trim()
    if (!trimmed || !canExecuteReturn || locked || !taskPhase || lookup.current) return 'ignored'
    const request = new AbortController()
    lookup.current = request
    const phase = taskPhase === 'check' ? 'check' : 'receive'
    try {
      const match = await getReturnScanProductApi(taskId, trimmed, phase, request.signal)
      if (request.signal.aborted) return 'ignored'
      const product = productList.find(p => p.productId === match?.productId)
      if (!product || match.taskId !== taskId || match.phase !== phase) {
        err('无法核对本单商品，请重扫或点选商品')
        return 'rejected'
      }
      const targetTotal = taskPhase === 'check' ? product.totalReceived : product.totalExpected
      const doneTotal = taskPhase === 'check' ? product.totalChecked : product.totalReceived
      if (roundQuantity(targetTotal - doneTotal) <= 0) {
        warn(`${product.productName} 已${taskPhase === 'check' ? '质检完成' : '收齐'}，无需重复操作`)
        return 'rejected'
      }
      lookup.current = null
      ok(`${product.productName} ${product.productCode}`)
      selectProduct(product.productId)
      return 'accepted'
    } catch (error) {
      if (request.signal.aborted) return 'ignored'
      const code = (error as { code?: string })?.code
      if (code === 'RETURN_TASK_PHASE_CHANGED') {
        err('退货任务已变化，请刷新后核对当前环节')
      } else if (code === 'PRODUCT_BARCODE_AMBIGUOUS') {
        err('该标签对应多个商品，请核对后点选商品')
      } else if (code === 'RETURN_PRODUCT_NOT_FOUND') {
        err('这件货不在本退货单，请核对条码或点选商品')
      } else {
        err('无法核对本单商品，请重扫或点选商品')
      }
      return 'rejected'
    } finally {
      if (lookup.current === request) lookup.current = null
    }
  }, [productList, err, ok, warn, locked, selectProduct, taskPhase, taskId, canExecuteReturn])

  const notices = actions.map((action, index) => {
    const currentPhase = index === 0 ? 'qty' : 'check'
    if (taskPhase !== currentPhase && !action.pendingRecord && !action.lastErrorMessage && action.phase === 'idle') return null
    return (
      <PdaCriticalActionNotice
        key={index}
        {...action}
        onConfirm={() => void action.confirmPending()}
        onRetry={canExecuteReturn && action.canRetry ? () => { void action.retryPending().catch(e => err(e instanceof Error ? e.message : '重试失败')) } : undefined}
        onClear={action.clearPending}
        onDismissError={action.clearError}
      />
    )
  })

  const awaitingPrintJobIds = [...new Set([
    ...(task?.awaitingPrintJobIds ?? []),
    ...(labelReceipt?.printJobIds ?? []),
  ].map(Number).filter(n => Number.isSafeInteger(n) && n > 0))]

  const handleLabelsPrinted = useCallback(() => {
    setLabelReceipt(prev => (prev ? { ...prev, printJobIds: [] } : null))
    void refetch()
  }, [refetch])

  const labelNotice = (
    <ReturnLabelReceiptView receipt={labelReceipt} awaitingPrintJobIds={awaitingPrintJobIds} onPrinted={handleLabelsPrinted} />
  )
  const terminalNotice = (
    <div className="mx-auto w-full max-w-md space-y-3 px-4 pt-4">
      {notices}
      {labelNotice}
    </div>
  )

  if (isError || isLoading) return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader title={task && task.status >= 3 ? '退货质检' : '退货收货'} onBack={() => nav('/pda/sale-return')} />
      <div className="mx-auto w-full max-w-md space-y-3 p-4">
        {notices}
        {isError ? <PdaQueryError onRetry={() => { void refetch() }} /> : <PdaLoading className="h-40" />}
        {labelNotice}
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
      <>
        <PdaTaskState
          notice={terminalNotice}
          title={task.status === 4 ? '退货质检' : '退货任务已结束'}
          description={task.status === 4
            ? (canExecuteReturn ? '质检与分箱打标已完成，请贴好标签后进入扫码上架' : '质检已完成，等待上架')
            : '退货任务已结束'}
          actionText={task.status === 4 && !hasPending ? (canExecuteReturn ? '前往退货上架' : '查看上架进度') : '返回退货列表'}
          onAction={() => {
            if (task.status === 4 && !hasPending) {
              if (canExecuteReturn && awaitingPrintJobIds.length > 0) setPutawayWarnOpen(true)
              else nav(`/pda/sale-return/${taskId}/putaway`)
            } else {
              nav('/pda/sale-return')
            }
          }}
          secondaryText={task.status === 4 && !hasPending ? '返回退货列表' : undefined}
          onSecondary={task.status === 4 && !hasPending ? () => nav('/pda/sale-return') : undefined}
        />
        {canExecuteReturn && putawayWarnOpen && (
          <PdaDialog
            title="还有退货标签未打印"
            description={`本单尚有 ${awaitingPrintJobIds.length} 张上架标签未点击打印，建议先出纸贴标再上架。`}
            onDismiss={() => setPutawayWarnOpen(false)}
            footer={(
              <div className="space-y-2">
                <PdaManualPrintButton
                  jobIds={awaitingPrintJobIds}
                  label="立即打印上架标签"
                  onPrinted={() => {
                    handleLabelsPrinted()
                    setPutawayWarnOpen(false)
                  }}
                />
                <div className="flex gap-2">
                  <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => setPutawayWarnOpen(false)}>
                    稍后再说
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 flex-1"
                    onClick={() => {
                      setPutawayWarnOpen(false)
                      nav(`/pda/sale-return/${taskId}/putaway`)
                    }}
                  >
                    仍去上架
                  </Button>
                </div>
              </div>
            )}
          />
        )}
      </>
    )
  }

  const allowDecimal = allowDecimalOf(productId)

  // ── 收货阶段计算 ──
  const receiveQtyNum = parseQtyDraft(receiveQtyStr)
  const canReceive = canExecuteReturn && Boolean(selectedProduct)
    && Number.isFinite(receiveQtyNum)
    && receiveQtyNum > 0
    && roundQuantity(receiveQtyNum) <= remainingReceive

  // ── 质检阶段分箱计算（同采购收货 ReceiveEditor） ──
  const rejectedQtyNum = parseQtyDraft(rejectedQty)
  const rejectedValid = Number.isFinite(rejectedQtyNum) && rejectedQtyNum >= 0
  const availableForPass = rejectedValid
    ? Math.max(0, roundQuantity(remainingCheck - rejectedQtyNum))
    : remainingCheck

  const nonEmptyBoxes = boxes.filter(b => b.trim() !== '')
  const hasBlankBox = boxes.some(b => b.trim() === '')
  const parsedBoxes = nonEmptyBoxes.map(parseQtyDraft)
  const allEnteredBoxesValid = parsedBoxes.every(q => Number.isFinite(q) && q > 0)
  const passedTotal = allEnteredBoxesValid
    ? roundQuantity(parsedBoxes.reduce((sum, q) => sum + q, 0))
    : 0
  const totalCheckQty = rejectedValid && allEnteredBoxesValid
    ? roundQuantity(passedTotal + rejectedQtyNum)
    : 0
  const remainingAfterCheck = roundQuantity(remainingCheck - totalCheckQty)
  const overChecked = remainingAfterCheck < 0
  // 如果录入了任意非空合格箱，不允许同时夹带未填的空箱（防止误点+后直接提交漏掉一箱）；全拒收（无合格箱且不合格 > 0）允许保留单个默认空箱
  const hasStrayBlankBox = nonEmptyBoxes.length > 0 && hasBlankBox
  const isSingleFullPass = boxes.length === 1 && nonEmptyBoxes.length === 1 && passedTotal === availableForPass && availableForPass > 0
  const canCheck = canExecuteReturn && Boolean(selectedProduct)
    && rejectedValid
    && allEnteredBoxesValid
    && !hasStrayBlankBox
    && totalCheckQty > 0
    && !overChecked

  // 批量等量分箱计算（禁止 Math.floor 静默截断小数箱数）
  const batchCheck = validateBatchSplitInput(batchCount, batchPerBox, {
    maxBoxes: 100,
    allowDecimalPerBox: allowDecimal,
  })
  const parsedBatchCount = batchCheck.boxCount ?? 0
  const batchValid = batchCheck.valid
  const batchPreviewTotal = batchCheck.previewTotal
  const batchOverAvailable = batchValid && batchPreviewTotal > availableForPass

  const taskTotals = productList.reduce(
    (acc, item) => ({
      expected: roundQuantity(acc.expected + item.totalExpected),
      received: roundQuantity(acc.received + item.totalReceived),
      checked: roundQuantity(acc.checked + item.totalChecked),
    }),
    { expected: 0, received: 0, checked: 0 },
  )

  async function doReceive() {
    if (!selectedProduct || step !== 'qty' || locked || !canReceive) return
    const precisionErr = quantityInputError(receiveQtyStr, !allowDecimal)
    if (precisionErr) {
      err(`收货数量：${precisionErr}`)
      return
    }
    const qtyVal = roundQuantity(receiveQtyNum)
    const sig = String(qtyVal)
    const confirmDuplicate = duplicateArmed?.phase === 'qty' && duplicateArmed.productId === selectedProduct.productId && duplicateArmed.signature === sig
    const body = {
      productId: selectedProduct.productId,
      qty: qtyVal,
      ...(confirmDuplicate ? { confirmDuplicate: true } : {}),
    }
    try {
      await receiveAction.run(
        (requestKey, config) => receiveReturnApi(taskId, body, requestKey, config),
        { taskId, productName: selectedProduct.productName, requestBody: body },
      )
      setDuplicateArmed(null)
    } catch (error) {
      const code = (error as { code?: string })?.code
      const message = error instanceof Error ? error.message : '退货收货失败，请重试'
      if (code === 'DUPLICATE_SCAN_CONFIRM_REQUIRED') {
        receiveAction.clearError()
        setDuplicateArmed({ phase: 'qty', productId: selectedProduct.productId, signature: sig })
        warn(`${message}——再次点击提交确认`)
        return
      }
      setDuplicateArmed(null)
      err(message)
    }
  }

  async function doCheck(bypassAllRejectConfirm = false) {
    if (!selectedProduct || step !== 'check' || locked || !canCheck) return
    for (let idx = 0; idx < boxes.length; idx++) {
      if (!boxes[idx]?.trim()) continue
      const precisionErr = quantityInputError(boxes[idx] ?? '', !allowDecimal)
      if (precisionErr) {
        err(`第 ${idx + 1} 箱 ${precisionErr}`)
        return
      }
    }
    if (rejectedQty.trim()) {
      const rejectedErr = quantityInputError(rejectedQty, !allowDecimal)
      if (rejectedErr) {
        err(`不合格数量：${rejectedErr}`)
        return
      }
    }
    const passedPackages = parsedBoxes.map(q => ({ qty: roundQuantity(q) }))
    if (passedPackages.length > 100) {
      err('单次最多录入 100 箱，请分批质检')
      return
    }
    if (!bypassAllRejectConfirm && passedTotal === 0 && rejectedQtyNum > 0) {
      setSubmitAllRejectConfirmOpen(true)
      return
    }
    const rejVal = roundQuantity(rejectedQtyNum)
    const sig = `${passedPackages.length}:${passedTotal}:${rejVal}`
    const confirmDuplicate = duplicateArmed?.phase === 'check' && duplicateArmed.productId === selectedProduct.productId && duplicateArmed.signature === sig
    const body = {
      productId: selectedProduct.productId,
      passedQty: passedTotal,
      ...(passedPackages.length > 0 ? { passedPackages } : {}),
      rejectedQty: rejVal,
      ...(confirmDuplicate ? { confirmDuplicate: true } : {}),
    }
    try {
      await checkAction.run(
        (requestKey, config) => checkReturnApi(taskId, body, requestKey, config),
        { taskId, productName: selectedProduct.productName, requestBody: body },
      )
      setDuplicateArmed(null)
    } catch (error) {
      const code = (error as { code?: string })?.code
      const message = error instanceof Error ? error.message : '退货质检失败，请重试'
      if (code === 'DUPLICATE_SCAN_CONFIRM_REQUIRED') {
        checkAction.clearError()
        setDuplicateArmed({ phase: 'check', productId: selectedProduct.productId, signature: sig })
        warn(`${message}——再次点击提交确认`)
        return
      }
      setDuplicateArmed(null)
      err(message)
    }
  }

  const handleBack = () => {
    if (step !== 'select') {
      if (actions.some(a => a.phase === 'submitting' || a.confirming || Boolean(a.pendingRecord))) {
        warn('当前提交处理中或结果待确认，暂不能切换商品')
        return
      }
      resetDraft()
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
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />
      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto px-4 py-3.5 max-w-md mx-auto w-full space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {task.warehouseName && (
              <span className="rounded-md bg-primary/10 px-2 py-0.5 font-semibold text-info-ink">
                {task.warehouseName}
              </span>
            )}
            <span className="font-medium text-foreground [overflow-wrap:anywhere]">
              {task.partyName || task.returnNo}
            </span>
          </div>
          <span className="shrink-0 font-medium tabular-nums text-muted-foreground">
            {taskPhase === 'check'
              ? `已检 ${formatQty(taskTotals.checked)} / ${formatQty(taskTotals.received)}`
              : `已收 ${formatQty(taskTotals.received)} / ${formatQty(taskTotals.expected)}`}
          </span>
        </div>
        {labelNotice}
        {notices}

        {/* 商品列表 */}
        {step === 'select' && (
          <>
            {canExecuteReturn && (
              <p className="text-xs text-muted-foreground">
                {taskPhase === 'check'
                  ? '点选或扫码选择待质检商品，按合格品分箱录入并打印最终上架标签。'
                  : '点选或扫码选择商品登记实收数量。收完后在「退货质检」环节分箱打标。'}
              </p>
            )}
            {productList.map(p => {
              const isCheckPhase = taskPhase === 'check'
              const targetTotal = isCheckPhase ? p.totalReceived : p.totalExpected
              const doneTotal = isCheckPhase ? p.totalChecked : p.totalReceived
              const rem = Math.max(0, roundQuantity(targetTotal - doneTotal))
              const done = rem <= 0
              const pct = progressPercent(doneTotal, targetTotal)
              return (
                <PdaCard
                  key={p.productId}
                  className="w-full"
                  active={!done}
                  done={done}
                  onClick={locked || done ? undefined : () => selectProduct(p.productId)}
                >
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex min-w-0 flex-1 items-start gap-2 text-left">
                      <span className="mt-0.5 shrink-0" aria-hidden="true">
                        {done ? (
                          <CheckCircle2 className="h-4 w-4 text-success-ink" />
                        ) : (
                          <span className="mt-1 block h-2.5 w-2.5 rounded-full bg-primary" />
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <PdaProductIdentity code={p.productCode} name={p.productName} view="overview" />
                      </div>
                    </div>
                    <div className="shrink-0 text-right tabular-nums">
                      <span
                        className={`inline-block rounded-md px-2 py-0.5 text-xs font-semibold ${
                          done ? 'bg-success/10 text-success-ink' : 'bg-primary/10 text-info-ink'
                        }`}
                      >
                        {done ? (isCheckPhase ? '已质检' : '已收齐') : (isCheckPhase ? `待检 ${formatQty(rem)}` : `待收 ${formatQty(rem)}`)}
                      </span>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {isCheckPhase
                          ? `已收 ${formatQty(p.totalReceived)} · 已质检 ${formatQty(p.totalChecked)}`
                          : `应退 ${formatQty(p.totalExpected)} · 已收 ${formatQty(p.totalReceived)}`}
                      </p>
                    </div>
                  </div>
                  {!done && (
                    <div className="mt-2.5 h-1.5 bg-muted rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all motion-reduce:transition-none ${pct >= 100 ? 'bg-success' : 'bg-primary'}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}
                </PdaCard>
              )
            })}
          </>
        )}

        {!canExecuteReturn && step !== 'select' && selectedProduct && (
          <PdaCard className="space-y-3 text-sm tabular-nums">
            <PdaProductIdentity code={selectedProduct.productCode} name={selectedProduct.productName} view="detail" />
            <p>应退 {formatQty(selectedProduct.totalExpected)} {selectedProduct.unit}</p>
            <p>已收货：{formatQty(selectedProduct.totalReceived)} {selectedProduct.unit}</p>
            <p>已质检：{formatQty(selectedProduct.totalChecked)} {selectedProduct.unit}</p>
          </PdaCard>
        )}

        {/* 收货数量点收（不提前打标） */}
        {canExecuteReturn && step === 'qty' && selectedProduct && (
          <PdaCard className="space-y-3.5">
            <div className="border-b border-border/60 pb-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <PdaProductIdentity code={selectedProduct.productCode} name={selectedProduct.productName} view="detail" />
                </div>
                <div className="shrink-0 text-right tabular-nums">
                  <p className="text-xs text-muted-foreground">待收数量</p>
                  <p className="text-xl font-bold leading-tight text-primary">
                    {formatQty(remainingReceive)}
                    {selectedProduct.unit ? <span className="ml-0.5 text-xs font-medium text-muted-foreground">{selectedProduct.unit}</span> : null}
                  </p>
                </div>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
                <span>应退 {formatQty(selectedProduct.totalExpected)}</span>
                <span>已收 {formatQty(selectedProduct.totalReceived)}</span>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-muted-foreground">本次实收数量</span>
                {remainingReceive > 0 && receiveQtyNum !== remainingReceive && (
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => { setDuplicateArmed(null); setReceiveQtyStr(String(remainingReceive)) }}
                    className="inline-flex min-h-11 items-center rounded-lg border border-primary/30 bg-primary/5 px-2.5 text-xs font-medium text-info-ink transition-colors motion-reduce:transition-none hover:bg-primary/10 active:bg-primary/15 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    全部实收（{formatQty(remainingReceive)}）
                  </button>
                )}
              </div>
              <div className="relative">
                <Input
                  aria-label="本次收货数量"
                  disabled={locked}
                  quantity
                  {...pdaQuantityInput(allowDecimal)}
                  min={0}
                  value={receiveQtyStr}
                  placeholder="输入实收数量"
                  className={`min-h-12 w-full font-mono text-lg font-semibold tabular-nums ${selectedProduct.unit ? 'pr-12' : ''}`}
                  onChange={e => { setDuplicateArmed(null); setReceiveQtyStr(e.target.value) }}
                />
                {selectedProduct.unit && (
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                    {selectedProduct.unit}
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                收货环节只点收实收数量，不提前打印标签；待收齐后在「退货质检」按合格品分箱打印上架标签。
              </p>
            </div>
          </PdaCard>
        )}

        {/* 质检确认 + 合格品分箱打标（采购收货同款录入器） */}
        {canExecuteReturn && step === 'check' && selectedProduct && (
          <PdaCard className="space-y-3.5">
            {/* 商品信息与待质检概览 */}
            <div className="border-b border-border/60 pb-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <PdaProductIdentity code={selectedProduct.productCode} name={selectedProduct.productName} view="detail" />
                </div>
                <div className="shrink-0 text-right tabular-nums">
                  <p className="text-xs text-muted-foreground">待质检</p>
                  <p className="text-xl font-bold leading-tight text-primary">
                    {formatQty(remainingCheck)}
                    {selectedProduct.unit ? <span className="ml-0.5 text-xs font-medium text-muted-foreground">{selectedProduct.unit}</span> : null}
                  </p>
                </div>
              </div>

              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
                <span>已收货：{formatQty(selectedProduct.totalReceived)} {selectedProduct.unit}</span>
                <span>已质检：{formatQty(selectedProduct.totalChecked)} {selectedProduct.unit}</span>
              </div>

              {selectedProduct.boxRate && selectedProduct.boxRate > 1 && (
                <div className="mt-2.5 flex items-start gap-2 rounded-xl bg-primary/5 px-3 py-2 text-xs text-info-ink">
                  <Package className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="leading-relaxed">
                    1 {selectedProduct.boxUnit} = {selectedProduct.boxRate} {selectedProduct.unit}，可使用下方「等量批量」快速按箱生成上架标签
                  </span>
                </div>
              )}
            </div>

            {/* 不合格（拒收）数量区 */}
            <div className="space-y-2 border-b border-border/60 pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-destructive-ink">不合格数量（选填）</span>
                {remainingCheck > 0 && rejectedQtyNum !== remainingCheck && (
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => setAllRejectConfirmOpen(true)}
                    className="inline-flex min-h-11 items-center rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 text-xs font-medium text-destructive-ink transition-colors motion-reduce:transition-none hover:bg-destructive/10 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    全部不合格（{formatQty(remainingCheck)}）
                  </button>
                )}
              </div>
              <div className="relative">
                <Input
                  aria-label="不合格数量"
                  disabled={locked}
                  quantity
                  {...pdaQuantityInput(allowDecimal)}
                  min={0}
                  value={rejectedQty}
                  placeholder="0（全部合格可留空）"
                  className={`min-h-11 w-full font-mono text-base font-semibold tabular-nums ${selectedProduct.unit ? 'pr-12' : ''}`}
                  onChange={e => { setDuplicateArmed(null); setRejectedQty(e.target.value) }}
                />
                {selectedProduct.unit && (
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                    {selectedProduct.unit}
                  </span>
                )}
              </div>
            </div>

            {/* 合格品逐箱分箱录入（与采购收货一致，每箱打印 1 张标签） */}
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-muted-foreground">合格品分箱（每箱打印 1 张标签）</p>
                <div className="flex items-center gap-1.5">
                  {!isSingleFullPass && availableForPass > 0 && (
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => { setDuplicateArmed(null); setBoxes([String(availableForPass)]) }}
                      className="inline-flex min-h-11 items-center rounded-lg border border-primary/30 bg-primary/5 px-2.5 text-xs font-medium text-info-ink transition-colors motion-reduce:transition-none hover:bg-primary/10 active:bg-primary/15 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      一箱装完（{formatQty(availableForPass)}）
                    </button>
                  )}
                  {availableForPass > 0 && (
                    <button
                      type="button"
                      aria-expanded={batchOpen}
                      disabled={locked}
                      onClick={() => setBatchOpen(o => !o)}
                      className={`inline-flex min-h-11 items-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition-colors motion-reduce:transition-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        batchOpen
                          ? 'border-primary/30 bg-primary/5 text-info-ink'
                          : 'border-border bg-muted/40 text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>等量批量</span>
                      {batchOpen ? <ChevronUp className="h-3 w-3" aria-hidden="true" /> : <ChevronDown className="h-3 w-3" aria-hidden="true" />}
                    </button>
                  )}
                </div>
              </div>

              {availableForPass <= 0 && rejectedQtyNum > 0 ? (
                <p className="rounded-xl bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
                  本次全部登记为不合格，无需打印上架标签，直接点击下方确认即可。
                </p>
              ) : (
                <>
                  {batchOpen && (
                    <div className="overflow-hidden rounded-xl border border-border bg-background/70">
                      <div data-pda-quantity-group className="grid grid-cols-[1fr_auto_1fr] items-stretch">
                        <label className="flex cursor-text flex-col justify-between px-3 py-2 transition-colors motion-reduce:transition-none focus-within:bg-primary/5">
                          <span className="text-xs font-medium text-muted-foreground">箱数</span>
                          <div className="mt-1 flex items-baseline gap-1">
                            <input
                              {...pdaQuantityInput(false, true)}
                              min="1"
                              max="100"
                              aria-label="快捷批量箱数"
                              placeholder="0"
                              value={batchCount}
                              disabled={locked}
                              onChange={e => setBatchCount(e.target.value)}
                              className="w-full min-w-0 bg-transparent font-mono text-lg font-semibold tabular-nums text-foreground placeholder:text-muted-foreground/45 focus:outline-none disabled:opacity-50"
                            />
                            <span className="shrink-0 text-xs text-muted-foreground">箱</span>
                          </div>
                        </label>

                        <div className="flex items-center justify-center border-x border-border/60 bg-muted/30 px-2.5 text-sm font-medium text-muted-foreground select-none" aria-hidden="true">
                          ×
                        </div>

                        <label className="flex cursor-text flex-col justify-between px-3 py-2 transition-colors motion-reduce:transition-none focus-within:bg-primary/5">
                          <span className="text-xs font-medium text-muted-foreground">每箱数量</span>
                          <div className="mt-1 flex items-baseline gap-1">
                            <input
                              {...pdaQuantityInput(allowDecimal)}
                              min="0"
                              aria-label="快捷每箱件数"
                              placeholder="0"
                              value={batchPerBox}
                              disabled={locked}
                              onChange={e => setBatchPerBox(e.target.value)}
                              className="w-full min-w-0 bg-transparent font-mono text-lg font-semibold tabular-nums text-foreground placeholder:text-muted-foreground/45 focus:outline-none disabled:opacity-50"
                            />
                            {selectedProduct.unit ? <span className="shrink-0 text-xs text-muted-foreground">{selectedProduct.unit}</span> : null}
                          </div>
                        </label>
                      </div>

                      <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/30 px-3 py-2">
                        <p
                          role={batchCheck.error ? 'alert' : undefined}
                          className={`min-w-0 text-xs tabular-nums [overflow-wrap:anywhere] ${
                            batchCheck.error || batchOverAvailable ? 'font-medium text-destructive-ink' : 'text-muted-foreground'
                          }`}
                        >
                          {batchCheck.error ? (
                            batchCheck.error
                          ) : batchValid ? (
                            batchOverAvailable
                              ? `共 ${formatQty(batchPreviewTotal)}${selectedProduct.unit ? ` ${selectedProduct.unit}` : ''}，超出可合格数 +${formatQty(roundQuantity(batchPreviewTotal - availableForPass))}`
                              : `将生成 ${parsedBatchCount} 箱 · 共 ${formatQty(batchPreviewTotal)}${selectedProduct.unit ? ` ${selectedProduct.unit}` : ''}`
                          ) : (
                            '输入箱数与每箱数后一键填入'
                          )}
                        </p>
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11 shrink-0 px-3.5 text-xs font-semibold"
                          disabled={locked || !batchValid}
                          onClick={() => {
                            if (!batchValid) return
                            setDuplicateArmed(null)
                            setBoxes(Array.from({ length: parsedBatchCount }, () => batchPerBox.trim()))
                            setBatchCount('')
                            setBatchOpen(false)
                          }}
                        >
                          填入
                        </Button>
                      </div>
                    </div>
                  )}

                  <div data-pda-quantity-group className="space-y-2">
                    {boxes.map((value, index) => (
                      <div key={index} className="flex items-center gap-2">
                        <span className="flex min-h-11 w-12 shrink-0 items-center justify-center rounded-xl bg-muted/50 text-xs font-medium tabular-nums text-muted-foreground">
                          箱 {index + 1}
                        </span>
                        <div className="relative min-w-0 flex-1">
                          <Input
                            quantity
                            aria-label={`箱 ${index + 1} 数量`}
                            {...pdaQuantityInput(allowDecimal, index + 1 < boxes.length)}
                            min="0"
                            value={value}
                            disabled={locked}
                            onChange={e => {
                              setDuplicateArmed(null)
                              const next = [...boxes]
                              next[index] = e.target.value
                              setBoxes(next)
                            }}
                            placeholder="输入本箱合格数"
                            className={`min-h-11 w-full font-mono text-base font-semibold tabular-nums ${selectedProduct.unit ? 'pr-10' : ''}`}
                          />
                          {selectedProduct.unit && (
                            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                              {selectedProduct.unit}
                            </span>
                          )}
                        </div>
                        {boxes.length > 1 && (
                          <button
                            type="button"
                            aria-label={`删除箱 ${index + 1}`}
                            onClick={() => { setDuplicateArmed(null); setBoxes(boxes.filter((_, j) => j !== index)) }}
                            disabled={locked}
                            className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-destructive/10 hover:text-destructive-ink active:bg-destructive/15 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <Trash2 className="h-4 w-4" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>

                  <button
                    type="button"
                    aria-label="增加一箱"
                    onClick={() => { setDuplicateArmed(null); setBoxes([...boxes, '']) }}
                    disabled={locked}
                    className="flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-border bg-transparent text-xs font-medium text-muted-foreground transition-colors motion-reduce:transition-none hover:border-primary/40 hover:bg-primary/5 hover:text-primary active:bg-primary/10 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>增加一箱</span>
                  </button>
                </>
              )}
            </div>

            {/* 紧凑核算底栏 */}
            <div className="border-t border-border/60 pt-3 text-xs tabular-nums flex flex-wrap items-center justify-between gap-2">
              <span className="text-muted-foreground">
                合格 <strong className="font-semibold text-foreground">{parsedBoxes.length}</strong> 箱共{' '}
                <strong className="font-semibold text-foreground">{formatQty(passedTotal)}</strong>
                {rejectedValid && rejectedQtyNum > 0 && (
                  <> · 不合格 <strong className="font-semibold text-destructive-ink">{formatQty(rejectedQtyNum)}</strong></>
                )}
              </span>
              <span className={overChecked ? 'font-semibold text-destructive-ink' : remainingAfterCheck === 0 && totalCheckQty > 0 ? 'font-semibold text-success-ink' : 'text-muted-foreground'}>
                {overChecked
                  ? `超出待检 +${formatQty(Math.abs(remainingAfterCheck))}`
                  : `提交后余 ${formatQty(remainingAfterCheck)}`}
              </span>
            </div>
          </PdaCard>
        )}
      </div>

      {canExecuteReturn ? (step === 'select' || (step === 'qty' && selectedProduct) || (step === 'check' && selectedProduct)) && (
        <PdaBottomBar>
          {step === 'select' && (
            <PdaScanner onScan={handleScan} disabled={locked} placeholder="扫描商品条码…" />
          )}
          {step === 'qty' && selectedProduct && (
            <>
              <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                <span className="text-muted-foreground">
                  本次收货{' '}
                  <strong className={receiveQtyNum > remainingReceive ? 'font-semibold text-destructive-ink' : 'font-semibold text-foreground'}>
                    {Number.isFinite(receiveQtyNum) ? formatQty(receiveQtyNum) : 0} {selectedProduct.unit}
                  </strong>
                </span>
                <span className="text-muted-foreground">可收 {formatQty(remainingReceive)} {selectedProduct.unit}</span>
              </div>
              <Button
                size="pda"
                className="min-h-12 h-auto whitespace-normal px-4 py-2 w-full text-base font-semibold tabular-nums disabled:bg-muted disabled:text-foreground disabled:border-border disabled:opacity-100"
                disabled={locked || !canReceive}
                onClick={() => void doReceive()}
              >
                {Number.isFinite(receiveQtyNum) && receiveQtyNum > 0
                  ? `确认收货 ${formatQty(receiveQtyNum)} ${selectedProduct.unit}`
                  : '请填写收货数量'}
              </Button>
            </>
          )}
          {step === 'check' && selectedProduct && (
            <>
              <div className="flex items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
                <span>
                  {parsedBoxes.length > 0
                    ? <>将生成 <strong className="font-semibold text-foreground">{parsedBoxes.length}</strong> 张待打上架标签</>
                    : '无需打印上架标签'}
                </span>
                <span>
                  合计 <strong className={overChecked ? 'font-semibold text-destructive-ink' : 'font-semibold text-foreground'}>{formatQty(totalCheckQty)}</strong> / 待检 {formatQty(remainingCheck)} {selectedProduct.unit}
                </span>
              </div>
              <Button
                size="pda"
                className="min-h-12 h-auto whitespace-normal px-4 py-2 w-full text-base font-semibold tabular-nums disabled:bg-muted disabled:text-foreground disabled:border-border disabled:opacity-100 gap-1.5"
                disabled={locked || !canCheck}
                onClick={() => void doCheck()}
              >
                {parsedBoxes.length > 0 && <Printer className="h-4 w-4 shrink-0" aria-hidden="true" />}
                <span>
                  {parsedBoxes.length > 0
                    ? `确认质检并生成 ${parsedBoxes.length} 张待打标签`
                    : (rejectedValid && rejectedQtyNum > 0
                        ? `确认质检（不合格 ${formatQty(rejectedQtyNum)} ${selectedProduct.unit}）`
                        : '请填写质检与分箱数量')}
                </span>
              </Button>
            </>
          )}
        </PdaBottomBar>
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备销售退货执行权限的仓员可收货与质检。
          </p>
        </div>
      )}
      {canExecuteReturn && allRejectConfirmOpen && selectedProduct && (
        <PdaDialog
          title="确认全部标记为不合格？"
          description={`将把「${selectedProduct.productName}」待检数量 ${formatQty(remainingCheck)} ${selectedProduct.unit} 全部填为不合格，并清空已填合格分箱。`}
          onDismiss={() => setAllRejectConfirmOpen(false)}
          footer={(
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => setAllRejectConfirmOpen(false)}>
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                className="min-h-11 flex-1"
                onClick={() => {
                  setDuplicateArmed(null)
                  setRejectedQty(String(remainingCheck))
                  setBoxes([''])
                  setAllRejectConfirmOpen(false)
                }}
              >
                确认全部不合格
              </Button>
            </div>
          )}
        />
      )}
      {canExecuteReturn && submitAllRejectConfirmOpen && selectedProduct && (
        <PdaDialog
          title="确认提交「全部不合格」质检结果？"
          description={`本次提交「${selectedProduct.productName}」不合格 ${formatQty(rejectedQtyNum)} ${selectedProduct.unit}、合格 0。不合格品不会入库上架且不可直接撤销，请确认核对无误。`}
          onDismiss={() => setSubmitAllRejectConfirmOpen(false)}
          footer={(
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => setSubmitAllRejectConfirmOpen(false)}>
                返回检查
              </Button>
              <Button
                type="button"
                variant="destructive"
                className="min-h-11 flex-1"
                onClick={() => {
                  setSubmitAllRejectConfirmOpen(false)
                  void doCheck(true)
                }}
              >
                确认提交不合格
              </Button>
            </div>
          )}
        />
      )}
    </div>
  )
}

function ReturnLabelReceiptView({
  receipt,
  awaitingPrintJobIds = [],
  onPrinted,
}: {
  receipt: Partial<ReturnTaskActionResult> | null
  awaitingPrintJobIds?: number[]
  onPrinted?: () => void
}) {
  const putawayContainers = (receipt?.containers ?? []).filter(c => c.status === 4)
  const rejectedContainers = (receipt?.containers ?? []).filter(c => c.status === 6)
  const mergedJobIds = [...new Set([...awaitingPrintJobIds, ...(receipt?.printJobIds ?? [])].map(Number).filter(n => Number.isSafeInteger(n) && n > 0))]
  if (!putawayContainers.length && !rejectedContainers.length && !(receipt?.noPrinterCount) && mergedJobIds.length === 0) return null
  return (
    <section aria-label="退货条码标签" className="space-y-2.5 rounded-2xl border border-border bg-card p-3.5 text-sm">
      <div className="flex items-center justify-between gap-2">
        <p className="font-semibold text-foreground">
          {putawayContainers.length > 0 ? '本次质检上架标签' : '本单待打印上架标签'}
        </p>
        {(putawayContainers.length > 0 || mergedJobIds.length > 0) && (
          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold tabular-nums text-info-ink">
            {putawayContainers.length || mergedJobIds.length} 张
          </span>
        )}
      </div>
      {(putawayContainers.length > 0 || mergedJobIds.length > 0) && (
        <p className="text-xs text-muted-foreground">每箱对应一张上架标签，贴标后可扫码上架。</p>
      )}
      {(receipt?.noPrinterCount || 0) > 0 ? (
        <p role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-xs leading-5 text-destructive-ink">
          {receipt?.noPrinterCount} 张标签未找到可用标签打印机，质检已记录并留有打印记录；请先配置标签打印机，再到「条码打印查询」补打后再扫码上架。
        </p>
      ) : mergedJobIds.length > 0 ? (
        <PdaManualPrintButton jobIds={mergedJobIds} label="打印上架标签" onPrinted={onPrinted} />
      ) : putawayContainers.length > 0 ? (
        <p role="status" className="rounded-xl bg-muted/50 px-3 py-2 text-xs leading-5 text-muted-foreground">
          已生成 {putawayContainers.length} 张合格条码，可在「条码打印查询」补打后贴标上架。
        </p>
      ) : null}
      {putawayContainers.length > 0 && (
        <ul className="divide-y divide-border/60">
          {putawayContainers.map(container => (
            <li key={container.containerId} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="font-mono text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{container.barcode}</p>
                <p className="text-xs text-muted-foreground">合格待上架</p>
              </div>
              <span className="shrink-0 text-xs font-semibold tabular-nums text-primary">数量 {formatQty(container.qty)}</span>
            </li>
          ))}
        </ul>
      )}
      {rejectedContainers.length > 0 && (
        <p className="text-xs text-muted-foreground tabular-nums">
          不合格已登记：{rejectedContainers.map(c => `${c.barcode}（${formatQty(c.qty)}）`).join('、')}，不进入上架。
        </p>
      )}
    </section>
  )
}
