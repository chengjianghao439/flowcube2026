import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'
/**
 * PDA 调拨 · 调出仓扫码出库 — 路由 /pda/transfer-out/:id
 * 扫调出仓容器条码 → POST /transfer/:id/scan-out（整容器移到调入仓，标记在途）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowRight, ArrowUpFromLine, CircleCheck, Hourglass } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getTransferDetailApi, scanOutTransferApi, type TransferScanResult } from '@/api/transfer'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaEmptyState, { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { captureInboundEditOwner, inboundEditOwnerCurrent } from '@/hooks/useInboundTaskEditRecovery'

export default function PdaTransferOutPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { id } = useParams<{ id?: string }>()
  const transferId = id ? Number(id) : 0
  const { flash, ok, err, warn } = usePdaFeedback()
  const canExecuteTransfer = usePdaWriteAccess(PERMISSIONS.TRANSFER_ORDER_EXECUTE)
  const isOnline = useNetworkStatus() === 'online'
  const [scanOwner] = useState(captureInboundEditOwner)
  const mounted = useRef(true), currentTransferId = useRef(transferId), currentOrderId = useRef<number | null>(null)
  currentTransferId.current = transferId
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const currentOrder = useCallback((originalId: number) => mounted.current && currentTransferId.current === originalId
    && currentOrderId.current === originalId && inboundEditOwnerCurrent(scanOwner), [scanOwner])

  const { data: order, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-transfer', transferId],
    queryFn: () => getTransferDetailApi(transferId),
    enabled: transferId > 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: query => isOnline && (query.state.data?.status === 2 || query.state.data?.status === 3) ? 15_000 : false,
  })
  currentOrderId.current = order?.id ?? null
  const paused = Boolean(order?.discrepancyStatus)
  const pausedRef = useRef(paused)
  pausedRef.current = paused

  const scanAction = useCriticalPdaAction<TransferScanResult>({
    action: `transfer.scanOut.${transferId}`,
    requestAction: `transfer.scanOut.${transferId}`,
    label: `调拨单 ${transferId} 出库`,
    retryExecutor: (record, key, config) => {
      const body = record.metadata?.requestBody as { transferId?: number; barcode?: string } | undefined
      if (!body?.transferId || body.transferId !== transferId || !body.barcode) {
        throw Error('原出库条码不完整，请只查询原结果')
      }
      return scanOutTransferApi(body.transferId, body.barcode, key, config).then(r => r!)
    },
    onConfirmed: async (data, { recovered }) => {
      if (recovered && currentOrder(data.transferId)) ok(`已确认出库 ${data.containerBarcode}`, 2500)
      await qc.invalidateQueries({ queryKey: ['pda-transfer', transferId] })
      await qc.invalidateQueries({ queryKey: ['pda-transfers'] })
    },
    // 调拨结果必须由绑定单据的回执确认；容器当前所在仓/库位不能证明本次操作成功。
  })

  const scanMut = useMutation({
    mutationFn: async ({ barcode, originalId }: { barcode: string; originalId: number }) => {
      if (!currentOrder(originalId)) throw Error('原扫码来源已变化，请返回调拨执行重新打开')
      const result = await scanAction.run((requestKey, config) => {
        if (!currentOrder(originalId)) throw Error('原扫码来源已变化，本次不提交')
        // 本机保存请求期间可能刚收到暂停通知，此时尚未发出 POST，须按明确拒绝释放待确认记录。
        if (pausedRef.current) throw Object.assign(Error('到货差异处理中，暂停出库'), { status: 409, code: 'TRANSFER_DISCREPANCY_LOCKED' })
        return scanOutTransferApi(originalId, barcode, requestKey, config).then(r => r!)
      }, { barcode, requestBody: { transferId: originalId, barcode } })
      return result
    },
    onSuccess: (result, { originalId }) => {
      if (!currentOrder(originalId)) return
      if (result.kind === 'pending') { warn('网络中断，出库结果待确认。请先确认结果，避免重复扫码。'); return }
      ok(`已出库 ${result.data.productName ?? ''} ×${result.data.qty}`)
    },
    onError: (e: unknown, { originalId }) => {
      if (!currentOrder(originalId)) return
      const error = e as { message?: string; code?: string } | null
      if (error?.code === 'TRANSFER_DISCREPANCY_LOCKED') {
        // 已确认本次未出库。保留失败反馈，当前操作状态按最新单据显示，避免提示立即重试。
        scanAction.clearError()
        void qc.invalidateQueries({ queryKey: ['pda-transfer', originalId] })
        void qc.invalidateQueries({ queryKey: ['pda-transfers'] })
        err('本次未出库，扫码时已登记到货差异。')
        return
      }
      err(error?.message ?? '出库失败')
    },
  })

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const b = raw.trim()
    if (!b) return 'ignored'
    if (!currentOrder(transferId)) { err('原扫码来源已变化，请返回调拨执行重新打开'); return 'rejected' }
    if (!order) { err('调拨单加载中，请稍后扫码'); return 'rejected' }
    if (pausedRef.current) return 'rejected'
    if (order.status !== 2 && order.status !== 3) { err('该单不在待出库，不能扫码'); return 'rejected' }
    try {
      const res = await scanMut.mutateAsync({ barcode: b, originalId: transferId })
      return res.kind === 'pending' ? { kind: 'pending', requestKey: res.requestKey } : 'accepted'
    } catch {
      return 'rejected'
    }
  }, [order, scanMut, err, transferId, currentOrder])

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
                if (status.status === 'not_found') warn('暂未查到上次出库结果，请保留原记录，勿重复扫码')
                if (status.status === 'failed') err(status.message || '上次出库未成功，请检查后重试')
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
        <PdaHeader title="调拨出库" onBack={() => navigate('/pda/transfer')} />
        <PdaEmptyState icon={<ArrowUpFromLine className="h-12 w-12 text-muted-foreground" />} title="请选择调拨单" description="请从调拨执行列表进入待出库调拨。" actionText="返回调拨执行" onAction={() => navigate('/pda/transfer')} />
      </div>
    )
  }
  if (isError && !order) return <div className="min-h-screen bg-background"><PdaHeader title="调拨出库" onBack={() => navigate('/pda/transfer')} /><div className="mx-auto max-w-md p-4"><PdaQueryError onRetry={() => { void refetch() }} />{recoveryNotice}</div></div>

  if (isLoading) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调拨出库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaLoading className="h-40 mt-8" />
      </div>
    )
  }
  if (!order) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调拨出库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaEmptyState title="未读取到调拨单" description="请重试读取，或返回调拨执行重新选择。" actionText="重试" onAction={() => { void refetch() }} />
      </div>
    )
  }
  if (!isError && order.status !== 2 && order.status !== 3) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调拨出库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaEmptyState icon={order.status >= 4 ? <CircleCheck className="h-12 w-12 text-success-ink" /> : <Hourglass className="h-12 w-12 text-muted-foreground" />} title={order.statusName}
          description={order.status === 1 ? '调拨单尚未派发，请先在 ERP 确认派发。' : '该调拨单不在待出库状态。'}
          actionText="返回调拨执行" onAction={() => navigate('/pda/transfer')} />
      </div>
    )
  }

  const items = order.items ?? []
  const totalPlanned = roundQuantity(items.reduce((sum, item) => sum + Number(item.quantity || 0), 0))
  const totalDeducted = roundQuantity(items.reduce((sum, item) => sum + Number(item.deductedQty ?? 0), 0))

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="调拨出库"
        subtitle={order.orderNo}
        onBack={() => navigate('/pda/transfer')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />
      <PdaFlash flash={flash?.type === 'warn' && scanAction.phase === 'failed' ? null : flash} />

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="rounded-md bg-primary/10 px-2 py-0.5 font-semibold text-primary">
                调出 {order.fromWarehouseName}
              </span>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="font-medium text-muted-foreground">{order.toWarehouseName}</span>
            </div>
            <span className="shrink-0 font-medium tabular-nums text-muted-foreground">
              已出 {formatQty(totalDeducted)} / {formatQty(totalPlanned)}
            </span>
          </div>
          {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
          {recoveryNotice}

          {paused && (
            <div role="status" className="space-y-1 rounded-2xl border border-warning/40 bg-warning/10 px-4 py-3 text-xs">
              <p className="font-semibold text-warning-ink">
                暂停出库 · {order.discrepancyStatus === 1 ? '到货差异待 ERP 审批' : '等待调入仓核销差异'}
              </p>
              <p className="text-muted-foreground">如 ERP 驳回差异申请，刷新后可继续扫码。</p>
            </div>
          )}

          {/*
            整容器调拨要求「容器数量 ≤ 该商品剩余可调量」，扫到更大的容器会被系统拒绝。
            页面直接把待出库余量作为主数字摆出来，避免现场拿大箱去凑小计划
            （2026-09-17 验收 ISSUE-016）。
          */}
          <div className="flex items-center justify-between gap-2 px-0.5">
            <p className="text-xs font-semibold text-muted-foreground">待出库商品</p>
            <span className="text-xs tabular-nums text-muted-foreground">{items.length} 种 · 按整条码出库</span>
          </div>

          {items.map(item => {
            const planned = Number(item.quantity || 0)
            const deducted = Number(item.deductedQty ?? 0)
            const remaining = Math.max(0, roundQuantity(planned - deducted))
            const itemDone = planned > 0 && remaining <= 0
            return (
              <PdaCard key={item.id} done={itemDone} padding="sm">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <PdaProductIdentity code={item.productCode} name={item.productName} view="detail" />
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
                      <span>计划 {formatQty(planned)}</span>
                      <span className={deducted > 0 ? 'font-medium text-success-ink' : ''}>
                        已出库 {formatQty(deducted)}
                      </span>
                    </div>
                  </div>
                  <div className={`shrink-0 rounded-xl px-2.5 py-1.5 text-right tabular-nums ${itemDone ? 'bg-success/10 text-success-ink' : 'bg-primary/10 text-primary'}`}>
                    <p className="text-xs font-medium">{itemDone ? '已出完' : '待出库'}</p>
                    <p className="text-lg font-bold leading-tight">
                      {formatQty(remaining)}
                      {item.unit ? <span className="ml-0.5 text-xs font-semibold">{item.unit}</span> : null}
                    </p>
                  </div>
                </div>
              </PdaCard>
            )
          })}
        </div>
      </div>

      {canExecuteTransfer ? (
        <PdaBottomBar>
          <PdaScanner key={transferId} resolution={scanAction.recoveryResolution}
            onScan={handleScan} placeholder="扫描调出仓库存条码" disabled={paused || scanMut.isPending || scanAction.submitBlocked || isError || !currentOrder(transferId)}
            disabledReason={paused ? '到货差异处理中，请勿扫出' : undefined} busy={scanMut.isPending} allowManualEntry={false} />
        </PdaBottomBar>
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备调拨执行权限的仓员可扫码调出。
          </p>
        </div>
      )}
    </div>
  )
}
