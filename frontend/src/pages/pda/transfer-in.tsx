import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { qty as formatQty } from '@/lib/format'
/**
 * PDA 调拨 · 调入仓扫码入库 — 路由 /pda/transfer-in/:id
 * 两步：扫在途库存条码 → 扫目标库位 → POST /transfer/:id/scan-in（容器落库位、翻在库）。
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ArrowDownToLine, ArrowRight, CircleAlert, CircleCheck, Hourglass, MapPin } from 'lucide-react'
import { roundQuantity } from '@/lib/qtyStep'
import { useNavigate, useParams } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { parseBarcode } from '@/utils/barcode'
import {
  executeTransferDiscrepancyApi,
  reportTransferDiscrepancyApi,
  scanInTransferApi,
  type TransferScanResult,
} from '@/api/transfer'
import { createRequestKey } from '@/lib/requestKey'
import { TRANSFER_ORDER_STATUS } from '@/constants/pdaDocumentStatus'
import { getContainerByBarcodeApi } from '@/api/inventory'
import { getLocationByCodeApi } from '@/api/locations'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import PdaEmptyState, { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { usePdaTransferInDetail } from '@/hooks/usePdaTransferIn'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { captureInboundEditOwner, inboundEditConfig, inboundEditOwnerCurrent } from '@/hooks/useInboundTaskEditRecovery'

interface ScanInIntent { transferId: number; containerBarcode: string; locationId: number; lookupId: number }

const TRANSFER_IN_STEPS = [
  { id: 'container', label: '扫在途条码' },
  { id: 'location', label: '扫目标库位' },
] as const

export default function PdaTransferInPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { id } = useParams<{ id?: string }>()
  const transferId = id ? Number(id) : 0
  const { flash, ok, err, warn } = usePdaFeedback()
  const canExecuteTransfer = usePdaWriteAccess(PERMISSIONS.TRANSFER_ORDER_EXECUTE)

  // 两步扫码：先扫容器，再扫库位
  const [pendingContainer, setPendingContainer] = useState<string | null>(null)
  const discrepancyFormId = useId()
  const [discFormOpen, setDiscFormOpen] = useState(false)
  const [discReason, setDiscReason] = useState('')
  const [discResponsibleWhId, setDiscResponsibleWhId] = useState<number | null>(null)
  const [scanOwner] = useState(captureInboundEditOwner)
  const mounted = useRef(true), currentTransferId = useRef(transferId), currentOrderId = useRef<number | null>(null), lookupId = useRef(0)
  const pendingScan = useRef<{ transferId: number; barcode: string } | null>(null)
  currentTransferId.current = transferId
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const currentIntent = useCallback((intent: Omit<ScanInIntent, 'locationId'>) => mounted.current
    && currentTransferId.current === intent.transferId && currentOrderId.current === intent.transferId && lookupId.current === intent.lookupId
    && pendingScan.current?.transferId === intent.transferId && pendingScan.current.barcode === intent.containerBarcode
    && inboundEditOwnerCurrent(scanOwner), [scanOwner])
  const resetContainer = useCallback(() => { lookupId.current++; pendingScan.current = null; setPendingContainer(null) }, [])

  const { data: order, isLoading, isFetching, isError, refetch } = usePdaTransferInDetail(transferId)
  currentOrderId.current = order?.id ?? null
  const currentContainer = pendingScan.current?.transferId === transferId ? pendingContainer : null

  const scanAction = useCriticalPdaAction<TransferScanResult>({
    action: `transfer.scanIn.${transferId}`,
    requestAction: `transfer.scanIn.${transferId}`,
    label: `调拨单 ${transferId} 入库`,
    retryExecutor: (record, key, config) => {
      const body = record.metadata?.requestBody as { transferId?: number; containerBarcode?: string; locationId?: number } | undefined
      if (!body?.transferId || body.transferId !== transferId || !body.containerBarcode || !body.locationId) {
        throw Error('原入库条码或库位不完整，请只查询原结果')
      }
      return scanInTransferApi(body.transferId, body.containerBarcode, body.locationId, key, config).then(r => r!)
    },
    onConfirmed: async (data, { recovered }) => {
      if (recovered && mounted.current && currentTransferId.current === data.transferId &&
        currentOrderId.current === data.transferId && inboundEditOwnerCurrent(scanOwner)) {
        ok(`已确认入库 ${data.containerBarcode}`, 2500)
      }
      await qc.invalidateQueries({ queryKey: ['pda-transfer', transferId] })
      await qc.invalidateQueries({ queryKey: ['pda-transfers'] })
    },
    // 调拨结果必须由绑定单据的回执确认；容器当前所在仓/库位不能证明本次操作成功。
  })

  const submitMut = useMutation({
    mutationFn: async (intent: ScanInIntent) => {
      if (!currentIntent(intent)) throw Error('原扫码来源已变化，请返回调拨执行重新打开')
      return scanAction.run((requestKey, config) => {
        if (!currentIntent(intent)) throw Error('原扫码来源已变化，本次不提交')
        return scanInTransferApi(intent.transferId, intent.containerBarcode, intent.locationId, requestKey, config).then(r => r!)
      }, {
        barcode: intent.containerBarcode,
        requestBody: {
          transferId: intent.transferId,
          containerBarcode: intent.containerBarcode,
          locationId: intent.locationId,
        },
      })
    },
    onSuccess: (result, intent) => {
      if (!currentIntent(intent)) return
      resetContainer()
      if (result.kind === 'pending') { warn('网络中断，入库结果待确认。请先确认结果，避免重复扫码。'); return }
      if (result.data.completed) ok('调拨完成，全部入库')
      else ok(`已入库 ${result.data.productName ?? ''} ×${result.data.qty}`)
    },
    onError: (e: unknown, intent) => { if (currentIntent(intent)) err((e as { message?: string })?.message ?? '入库失败') },
  })

  const reportDiscMut = useMutation({
    mutationFn: () => reportTransferDiscrepancyApi(
      transferId,
      { reason: discReason.trim(), responsibleWarehouseId: discResponsibleWhId },
      createRequestKey(`transfer.discrepancy.report.${transferId}`),
    ),
    onSuccess: async () => {
      setDiscFormOpen(false)
      setDiscReason('')
      setDiscResponsibleWhId(null)
      ok('已提交到货差异，等待 ERP 审批')
      await qc.invalidateQueries({ queryKey: ['pda-transfer', transferId] })
      await qc.invalidateQueries({ queryKey: ['pda-transfers'] })
    },
    onError: (e: unknown) => err((e as { message?: string })?.message ?? '提交到货差异失败'),
  })

  const executeDiscMut = useMutation({
    mutationFn: () => executeTransferDiscrepancyApi(
      transferId,
      createRequestKey(`transfer.discrepancy.execute.${transferId}`),
    ),
    onSuccess: async () => {
      ok('已完成到货差异损耗核销')
      await qc.invalidateQueries({ queryKey: ['pda-transfer', transferId] })
      await qc.invalidateQueries({ queryKey: ['pda-transfers'] })
    },
    onError: (e: unknown) => err((e as { message?: string })?.message ?? '执行损耗核销失败'),
  })

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const b = raw.trim()
    if (!b) return 'ignored'
    if (!mounted.current || !inboundEditOwnerCurrent(scanOwner)) { err('原扫码来源已变化，请返回调拨执行重新打开'); return 'rejected' }
    if (!order) { err('调拨单加载中，请稍后扫码'); return 'rejected' }
    if (order.id !== transferId) { err('调拨单读取结果不一致，请返回重新打开'); return 'rejected' }
    if (order.status !== TRANSFER_ORDER_STATUS.IN_TRANSIT) { err(`当前状态「${order.statusName}」不能扫码入库`); return 'rejected' }
    const parsed = parseBarcode(b)
    if (!currentContainer) {
      // 第一步：扫在途库存条码并即时向服务端核验归属本调拨单且处于在途状态，非本单/已失效当场拒绝
      if (parsed.type !== 'container') { err('请先扫描在途库存条码'); return 'rejected' }
      const checkLookupId = ++lookupId.current
      try {
        const container = await getContainerByBarcodeApi(b, { ...inboundEditConfig(scanOwner), skipGlobalError: true })
        if (!mounted.current || currentTransferId.current !== transferId || lookupId.current !== checkLookupId || !inboundEditOwnerCurrent(scanOwner)) {
          return 'ignored'
        }
        if (container.containerStatus !== 'waiting_putaway' || Number(container.transferOrderId) !== transferId) {
          err(container.transferOrderId && Number(container.transferOrderId) !== transferId
            ? `该条码属于其他调拨单，非本单（${order.orderNo}）在途货`
            : container.containerStatus === 'stored'
              ? '该条码已在库，不是本调拨单在途货'
              : `该条码不是本调拨单（${order.orderNo}）的在途库存条码`)
          return 'rejected'
        }
        if (Number(container.warehouseId) !== Number(order.toWarehouseId)) {
          err(`该条码不属于目标仓库「${order.toWarehouseName}」`)
          return 'rejected'
        }
      } catch (e) {
        if (!mounted.current || currentTransferId.current !== transferId || lookupId.current !== checkLookupId || !inboundEditOwnerCurrent(scanOwner)) {
          return 'ignored'
        }
        err((e as { message?: string })?.message ?? '该条码无法识别或不属于本调拨单')
        return 'rejected'
      }
      pendingScan.current = { transferId, barcode: b }
      lookupId.current++
      setPendingContainer(b)
      ok('已核验在途条码，请扫目标库位')
      return 'accepted'
    }
    // 第二步：扫库位
    // 库位交给后端按「编码或条码」解析：现场标签可能是 R000123 条码，也可能是
    // 库位编码（如 SH-A01）。前端再用 R/LOC 前缀卡格式会把历史库位挡死
    //（2026-09-17 验收 ISSUE-018）；归属仓与状态仍由服务端校验。
    const intent = { transferId, containerBarcode: currentContainer, lookupId: ++lookupId.current }
    if (!currentIntent(intent)) { err('原条码或调拨单已变化，请重新扫码'); return 'rejected' }
    try {
      const loc = await getLocationByCodeApi(b, inboundEditConfig(scanOwner))
      if (!currentIntent(intent)) return 'ignored'
      if (!loc?.id) { err(`库位不对：${b}，请重扫`); return 'rejected' }
      const res = await submitMut.mutateAsync({ ...intent, locationId: loc.id })
      return res.kind === 'pending' ? { kind: 'pending', requestKey: res.requestKey } : 'accepted'
    } catch (e) {
      if (!currentIntent(intent)) return 'ignored'
      err((e as { message?: string })?.message ?? '库位查询失败')
      return 'rejected'
    }
  }, [order, currentContainer, submitMut, err, ok, scanOwner, transferId, currentIntent])

  const recoveryNotice = (
          <PdaCriticalActionNotice
            blockedReason={scanAction.blockedReason}
            pendingRecord={scanAction.pendingRecord}
            confirming={scanAction.confirming}
            phase={scanAction.phase}
            phaseMessage={scanAction.phaseMessage}
            lastErrorMessage={scanAction.lastErrorMessage}
            onConfirm={() => {
              void scanAction.confirmPending().then((status) => {
                if (!status) return
                if (status.status === 'pending') warn(status.message || '系统还未确认结果，请稍后再查')
                if (status.status === 'not_found') warn('暂未查到上次入库结果，请保留原记录，勿重复扫码')
                if (status.status === 'failed') err(status.message || '上次入库未成功，请检查后重试')
              })
            }}
            onRetry={scanAction.canRetry ? () => { void scanAction.retryPending() } : undefined}
            onClear={() => scanAction.clearPending()}
            onDismissError={() => scanAction.clearError()}
          />
  )

  if (!transferId) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调拨入库" onBack={() => navigate('/pda/transfer')} />
        <PdaEmptyState icon={<ArrowDownToLine className="h-12 w-12 text-muted-foreground" />} title="请选择调拨单" description="请从调拨执行列表进入待入库调拨。" actionText="返回调拨执行" onAction={() => navigate('/pda/transfer')} />
      </div>
    )
  }
  if (isError && !order) return <div className="min-h-screen bg-background"><PdaHeader title="调拨入库" onBack={() => navigate('/pda/transfer')} /><div className="mx-auto max-w-md p-4"><PdaQueryError onRetry={() => { void refetch() }} />{recoveryNotice}</div></div>

  if (isLoading) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调拨入库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaLoading className="h-40 mt-8" />
      </div>
    )
  }
  if (!order) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调拨入库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaEmptyState title="未读取到调拨单" description="请重试读取，或返回调拨执行重新选择。" actionText="重试" onAction={() => { void refetch() }} />
      </div>
    )
  }
  if (!isError && order.status !== TRANSFER_ORDER_STATUS.IN_TRANSIT) {
    const forceClosed = order.closedReason === 'force_close' || order.closedReason === 'discrepancy_closed'
    const completed = order.status === TRANSFER_ORDER_STATUS.COMPLETED && !forceClosed
    const description = order.closedReason === 'discrepancy_closed'
      ? '调拨到货差异已经 ERP 审批并由调入仓 PDA 完成损耗核销。'
      : order.closedReason === 'force_close'
        ? '调拨已短发结案，已发出货物全部入库。'
        : completed ? '调拨完成，货物已入库。'
          : order.status === TRANSFER_ORDER_STATUS.CANCELLED ? '该调拨单已取消。' : '尚未出库，请先由调出仓扫码出库。'
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调拨入库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaEmptyState icon={completed ? <CircleCheck className="h-12 w-12 text-success-ink" /> : forceClosed ? <CircleAlert className="h-12 w-12 text-warning-ink" /> : <Hourglass className="h-12 w-12 text-muted-foreground" />} title={forceClosed ? '异常了结' : order.statusName}
          description={description}
          actionText="返回调拨执行" onAction={() => navigate('/pda/transfer')} />
      </div>
    )
  }

  const items = order.items ?? []
  const totalDeducted = roundQuantity(items.reduce((sum, item) => sum + Number(item.deductedQty ?? 0), 0))
  const totalReceived = roundQuantity(items.reduce((sum, item) => sum + Number(item.receivedQty ?? 0), 0))

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="调拨入库"
        subtitle={order.orderNo}
        onBack={() => navigate('/pda/transfer')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />
      <PdaFlash flash={flash?.type === 'warn' && scanAction.phase === 'failed' ? null : flash} />

      {canExecuteTransfer && <PdaFlowSteps steps={TRANSFER_IN_STEPS} currentId={currentContainer ? 'location' : 'container'} />}

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="font-medium text-muted-foreground">{order.fromWarehouseName}</span>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="rounded-md bg-primary/10 px-2 py-0.5 font-semibold text-primary">
                调入 {order.toWarehouseName}
              </span>
            </div>
            <span className="shrink-0 font-medium tabular-nums text-muted-foreground">
              已入 {formatQty(totalReceived)} / {formatQty(totalDeducted)}
            </span>
          </div>
          {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
          {recoveryNotice}

          {currentContainer && (
            <div className="rounded-2xl border border-primary/40 bg-primary/5 px-4 py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                    <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>已扫在途条码 · 请扫目标库位</span>
                  </div>
                  <p className="font-mono text-2xl font-bold leading-tight text-primary [overflow-wrap:anywhere]">
                    {currentContainer}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    目标仓库：<span className="font-medium text-foreground">{order.toWarehouseName}</span>（扫本仓库位标签或库位码）
                  </p>
                </div>
                <button
                  type="button"
                  disabled={submitMut.isPending || scanAction.submitBlocked}
                  className="inline-flex min-h-11 shrink-0 items-center rounded-xl border border-primary/30 bg-background px-3 text-xs font-medium text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={resetContainer}
                >重扫</button>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 px-0.5">
            <p className="text-xs font-semibold text-muted-foreground">待入库商品</p>
            <span className="text-xs tabular-nums text-muted-foreground">{items.length} 种</span>
          </div>

          {items.map(item => {
            const deducted = item.deductedQty ?? 0
            const received = item.receivedQty ?? 0
            const remainingIn = Math.max(0, roundQuantity(deducted - received))
            const itemDone = deducted > 0 && remainingIn <= 0
            return (
              <PdaCard key={item.id} done={itemDone}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <PdaProductIdentity code={item.productCode} name={item.productName} view="detail" />
                    <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
                      <span>计划 {formatQty(item.quantity)}</span>
                      <span>已出库 {formatQty(deducted)}</span>
                      <span className={received > 0 ? 'font-medium text-success-ink' : ''}>
                        已入库 {formatQty(received)}
                      </span>
                    </div>
                  </div>
                  <div className={`shrink-0 rounded-xl px-2.5 py-1.5 text-right tabular-nums ${itemDone ? 'bg-success/10 text-success-ink' : 'bg-primary/10 text-primary'}`}>
                    <p className="text-xs font-medium">{itemDone ? '已入完' : '待入库'}</p>
                    <p className="text-lg font-bold leading-tight">
                      {formatQty(remainingIn)}
                      {item.unit ? <span className="ml-0.5 text-xs font-semibold">{item.unit}</span> : null}
                    </p>
                  </div>
                </div>
              </PdaCard>
            )
          })}

          {order.discrepancyStatus === 1 && (
            <div className="rounded-2xl border border-warning/40 bg-warning/10 px-4 py-3 text-xs space-y-1.5">
              <p className="font-semibold text-warning-ink">已登记到货差异，等待 ERP 审批</p>
              <p className="text-muted-foreground">
                原因：{order.discrepancy?.reason || '—'} · 涉及在途条码 {order.discrepancy?.missingContainers?.length ?? order.inTransitContainers?.length ?? 0} 个
              </p>
              <p className="text-muted-foreground">审批期间暂停扫码入库；若货物已找回可由 ERP 驳回后继续扫码。</p>
            </div>
          )}

          {order.discrepancyStatus === 2 && (
            <div className="rounded-2xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs space-y-2">
              <p className="font-semibold text-destructive">ERP 已批准到货差异 · 待调入仓 PDA 核销</p>
              <p className="text-muted-foreground">
                原因：{order.discrepancy?.reason || '—'}（审批人：{order.discrepancy?.approvedByName || 'ERP'}）
              </p>
              {!!order.discrepancy?.missingContainers?.length && (
                <p className="font-mono text-[11px] text-foreground break-all">
                  核销条码：{order.discrepancy.missingContainers.map(c => `${c.barcode}×${c.qty}`).join('、')}
                </p>
              )}
              {canExecuteTransfer && (
                <button
                  type="button"
                  disabled={executeDiscMut.isPending}
                  onClick={() => executeDiscMut.mutate()}
                  className="w-full min-h-11 rounded-xl bg-destructive px-4 text-sm font-semibold text-destructive-foreground disabled:opacity-50"
                >
                  {executeDiscMut.isPending ? '正在核销…' : '确认执行运输损耗核销'}
                </button>
              )}
            </div>
          )}

          {canExecuteTransfer && Number(order.discrepancyStatus || 0) === 0 && (order.inTransitContainers?.length ?? 0) > 0 && (
            <div className="rounded-2xl border border-border bg-card px-4 py-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold text-foreground">在途货物丢失 / 无法送达？</p>
                  <p className="text-[11px] text-muted-foreground">
                    剩余未入库在途条码 {order.inTransitContainers?.length} 个，可登记到货差异提交 ERP 审批
                  </p>
                </div>
                <button
                  type="button"
                  aria-expanded={discFormOpen}
                  aria-controls={discFormOpen ? discrepancyFormId : undefined}
                  onClick={() => setDiscFormOpen(v => !v)}
                  className="min-h-11 shrink-0 rounded-xl border border-border px-3 py-1.5 text-xs font-medium text-foreground"
                >
                  {discFormOpen ? '收起' : '登记差异'}
                </button>
              </div>
              {discFormOpen && (
                <div id={discrepancyFormId} className="space-y-2 pt-1 border-t border-border">
                  <div className="text-[11px] text-muted-foreground break-all">
                    未入库在途条码：{order.inTransitContainers?.map(c => `${c.barcode}×${c.qty}`).join('、')}
                  </div>
                  <select
                    aria-label="责任仓库"
                    value={discResponsibleWhId ?? ''}
                    onChange={e => setDiscResponsibleWhId(e.target.value ? Number(e.target.value) : null)}
                    className="w-full min-h-11 rounded-xl border border-input bg-background px-3 text-xs"
                  >
                    <option value="">责任仓库（可选）</option>
                    <option value={order.fromWarehouseId}>调出仓：{order.fromWarehouseName}</option>
                    <option value={order.toWarehouseId}>调入仓：{order.toWarehouseName}</option>
                  </select>
                  <textarea
                    rows={2}
                    maxLength={300}
                    aria-label="差异原因"
                    required
                    placeholder="填写差异/损耗原因（必填，提交 ERP 审批）"
                    value={discReason}
                    onChange={e => setDiscReason(e.target.value)}
                    className="w-full rounded-xl border border-input bg-background px-3 py-2 text-xs"
                  />
                  <button
                    type="button"
                    disabled={reportDiscMut.isPending || !discReason.trim()}
                    onClick={() => reportDiscMut.mutate()}
                    className="w-full min-h-11 rounded-xl bg-primary px-4 text-xs font-semibold text-primary-foreground disabled:opacity-50"
                  >
                    {reportDiscMut.isPending ? '提交中…' : '提交到货差异待 ERP 审批'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {canExecuteTransfer ? (
        <PdaBottomBar>
          <PdaScanner
            key={transferId}
            resolution={scanAction.recoveryResolution}
            onScan={handleScan}
            placeholder={order.discrepancyStatus ? '差异审批中，暂停扫码入库' : currentContainer ? '扫描目标库位条码' : '扫描在途库存条码'}
            disabled={Boolean(order.discrepancyStatus) || submitMut.isPending || scanAction.submitBlocked || isError || order.id !== transferId || !inboundEditOwnerCurrent(scanOwner)}
            busy={submitMut.isPending}
            allowManualEntry={false}
          />
        </PdaBottomBar>
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备调拨执行权限的仓员可扫码入库。
          </p>
        </div>
      )}
    </div>
  )
}
