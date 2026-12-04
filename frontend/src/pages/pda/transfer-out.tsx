import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'
/**
 * PDA 调拨 · 调出仓扫码出库 — 路由 /pda/transfer-out/:id
 * 扫调出仓容器条码 → POST /transfer/:id/scan-out（整容器移到调入仓，标记在途）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpFromLine, CircleCheck, Hourglass } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getTransferDetailApi, scanOutTransferApi, type TransferScanResult } from '@/api/transfer'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaEmptyState, { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { captureInboundEditOwner, inboundEditOwnerCurrent } from '@/hooks/useInboundTaskEditRecovery'

export default function PdaTransferOutPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { id } = useParams<{ id?: string }>()
  const transferId = id ? Number(id) : 0
  const { flash, ok, err, warn } = usePdaFeedback()
  const [scanOwner] = useState(captureInboundEditOwner)
  const mounted = useRef(true), currentTransferId = useRef(transferId), currentOrderId = useRef<number | null>(null)
  currentTransferId.current = transferId
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const currentOrder = useCallback((originalId: number) => mounted.current && currentTransferId.current === originalId
    && currentOrderId.current === originalId && inboundEditOwnerCurrent(scanOwner), [scanOwner])

  const { data: order, isLoading, isError, refetch } = useQuery({
    queryKey: ['pda-transfer', transferId],
    queryFn: () => getTransferDetailApi(transferId),
    enabled: transferId > 0,
  })
  currentOrderId.current = order?.id ?? null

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
    onConfirmed: async () => {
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
        return scanOutTransferApi(originalId, barcode, requestKey, config).then(r => r!)
      }, { barcode, requestBody: { transferId: originalId, barcode } })
      return result
    },
    onSuccess: (result, { originalId }) => {
      if (!currentOrder(originalId)) return
      if (result.kind === 'pending') { warn('网络中断，出库结果待确认。请先确认结果，避免重复扫码。'); return }
      ok(`✓ 已出库 ${result.data.productName ?? ''} ×${result.data.qty}`)
    },
    onError: (e: unknown, { originalId }) => { if (currentOrder(originalId)) err((e as { message?: string })?.message ?? '出库失败') },
  })

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const b = raw.trim()
    if (!b) return 'ignored'
    if (!currentOrder(transferId)) { err('原扫码来源已变化，请返回调拨执行重新打开'); return 'rejected' }
    if (!order) { err('调拨单加载中，请稍后扫码'); return 'rejected' }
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
                if (status.status === 'not_found') warn(status.message || '未找到上次出库记录；请刷新后再决定是否重扫')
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
        <PdaHeader title="调出仓扫码出库" onBack={() => navigate('/pda/transfer')} />
        <PdaEmptyState icon={<ArrowUpFromLine className="h-12 w-12 text-muted-foreground" />} title="请选择调拨单" description="请从调拨执行列表进入待出库调拨。" actionText="返回调拨执行" onAction={() => navigate('/pda/transfer')} />
      </div>
    )
  }
  if (isError && !order) return <div className="min-h-screen bg-background"><PdaHeader title="调出仓扫码出库" onBack={() => navigate('/pda/transfer')} /><div className="mx-auto max-w-md p-4"><PdaQueryError onRetry={() => { void refetch() }} />{recoveryNotice}</div></div>

  if (isLoading) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调出仓扫码出库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaLoading className="h-40 mt-8" />
      </div>
    )
  }
  if (!order) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调出仓扫码出库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaEmptyState title="未读取到调拨单" description="请重试读取，或返回调拨执行重新选择。" actionText="重试" onAction={() => { void refetch() }} />
      </div>
    )
  }
  if (!isError && order.status !== 2 && order.status !== 3) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调出仓扫码出库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaEmptyState icon={order.status >= 4 ? <CircleCheck className="h-12 w-12 text-success-ink" /> : <Hourglass className="h-12 w-12 text-muted-foreground" />} title={order.statusName}
          description={order.status === 1 ? '调拨单尚未派发，请先在 ERP 确认派发。' : '该调拨单不在待出库状态。'}
          actionText="返回调拨执行" onAction={() => navigate('/pda/transfer')} />
      </div>
    )
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="调出仓扫码出库"
        subtitle={`${order.orderNo} · ${order.fromWarehouseName} → ${order.toWarehouseName}`}
        onBack={() => navigate('/pda/transfer')}
        right={
          <div className="flex items-center gap-1.5">
            <SoftStatusLabel label={`调出仓：${order.fromWarehouseName}`} tone="info" />
            <PdaRefreshButton onRefresh={() => { void refetch() }} />
          </div>
        }
      />
      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-4 space-y-3">
          {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
          {recoveryNotice}

          {/*
            整容器调拨要求「容器数量 ≤ 该商品剩余可调量」，扫到更大的容器会被系统拒绝。
            页面直接把剩余可调量摆出来，避免现场拿 5 件/100 件的整箱去凑 1 件的计划
            （2026-09-17 验收 ISSUE-016）。
          */}
          <p className="text-xs text-muted-foreground">扫描调出仓库存条码，按整条码调拨出库（数量需不超过剩余可调量）</p>
          {(order.items ?? []).map(item => {
            const remaining = Math.max(0, roundQuantity(Number(item.quantity || 0) - Number(item.deductedQty ?? 0)))
            return (
            <PdaCard key={item.id}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <PdaProductIdentity code={item.productCode} name={item.productName} view="detail" />
                </div>
                <div className="text-right shrink-0 tabular-nums">
                  <p className="text-xs text-muted-foreground">计划 {formatQty(item.quantity)}</p>
                  <p className="text-sm font-semibold text-warning-ink">已出库 {formatQty(item.deductedQty ?? 0)}</p>
                  <p className="text-xs text-muted-foreground">剩余可调 {formatQty(remaining)}</p>
                </div>
              </div>
            </PdaCard>
            )
          })}
        </div>
      </div>

      <PdaBottomBar>
        <PdaScanner onScan={handleScan} placeholder="扫描调出仓库存条码" disabled={scanMut.isPending || scanAction.submitBlocked || isError || !currentOrder(transferId)} busy={scanMut.isPending} allowManualEntry={false} />
      </PdaBottomBar>
    </div>
  )
}
