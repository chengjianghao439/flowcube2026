import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { qty as formatQty } from '@/lib/format'
/**
 * PDA 调拨 · 调入仓扫码入库 — 路由 /pda/transfer-in/:id
 * 两步：扫在途库存条码 → 扫目标库位 → POST /transfer/:id/scan-in（容器落库位、翻在库）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDownToLine, CircleAlert, CircleCheck, Hourglass, MapPin } from 'lucide-react'
import { roundQuantity } from '@/lib/qtyStep'
import { useNavigate, useParams } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { parseBarcode } from '@/utils/barcode'
import { scanInTransferApi, type TransferScanResult } from '@/api/transfer'
import { getLocationByCodeApi } from '@/api/locations'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import PdaEmptyState, { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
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

  // 两步扫码：先扫容器，再扫库位
  const [pendingContainer, setPendingContainer] = useState<string | null>(null)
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

  const { data: order, isLoading, isError, refetch } = usePdaTransferInDetail(transferId)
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
    onConfirmed: async () => {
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
      else ok(`✓ 已入库 ${result.data.productName ?? ''} ×${result.data.qty}`)
    },
    onError: (e: unknown, intent) => { if (currentIntent(intent)) err((e as { message?: string })?.message ?? '入库失败') },
  })

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const b = raw.trim()
    if (!b) return 'ignored'
    if (!mounted.current || !inboundEditOwnerCurrent(scanOwner)) { err('原扫码来源已变化，请返回调拨执行重新打开'); return 'rejected' }
    if (!order) { err('调拨单加载中，请稍后扫码'); return 'rejected' }
    if (order.id !== transferId) { err('调拨单读取结果不一致，请返回重新打开'); return 'rejected' }
    if (order.status !== 3) { err(`当前状态「${order.statusName}」不能扫码入库`); return 'rejected' }
    const parsed = parseBarcode(b)
    if (!currentContainer) {
      // 第一步：扫容器
      if (parsed.type !== 'container') { err('请先扫描在途库存条码'); return 'rejected' }
      pendingScan.current = { transferId, barcode: b }
      lookupId.current++
      setPendingContainer(b)
      ok('已扫条码，请扫目标库位')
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
                if (status.status === 'not_found') warn(status.message || '未找到上次入库记录；请刷新后再决定是否重扫')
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
        <PdaHeader title="调入仓扫码入库" onBack={() => navigate('/pda/transfer')} />
        <PdaEmptyState icon={<ArrowDownToLine className="h-12 w-12 text-muted-foreground" />} title="请选择调拨单" description="请从调拨执行列表进入待入库调拨。" actionText="返回调拨执行" onAction={() => navigate('/pda/transfer')} />
      </div>
    )
  }
  if (isError && !order) return <div className="min-h-screen bg-background"><PdaHeader title="调入仓扫码入库" onBack={() => navigate('/pda/transfer')} /><div className="mx-auto max-w-md p-4"><PdaQueryError onRetry={() => { void refetch() }} />{recoveryNotice}</div></div>

  if (isLoading) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调入仓扫码入库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaLoading className="h-40 mt-8" />
      </div>
    )
  }
  if (!order) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调入仓扫码入库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaEmptyState title="未读取到调拨单" description="请重试读取，或返回调拨执行重新选择。" actionText="重试" onAction={() => { void refetch() }} />
      </div>
    )
  }
  if (!isError && order.status !== 3) {
    const forceClosed = order.closedReason === 'force_close'
    const completed = order.status === 4 && !forceClosed
    const description = forceClosed ? '调拨已异常了结，未入库货物已按运输损耗核销。'
      : completed ? '调拨完成，货物已入库。'
        : order.status === 5 ? '该调拨单已取消。' : '尚未出库，请先由调出仓扫码出库。'
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="调入仓扫码入库" onBack={() => navigate('/pda/transfer')} />
        <div className="mx-auto max-w-md px-4 pt-4">{recoveryNotice}</div>
        <PdaEmptyState icon={completed ? <CircleCheck className="h-12 w-12 text-success-ink" /> : forceClosed ? <CircleAlert className="h-12 w-12 text-warning-ink" /> : <Hourglass className="h-12 w-12 text-muted-foreground" />} title={forceClosed ? '异常了结' : order.statusName}
          description={description}
          actionText="返回调拨执行" onAction={() => navigate('/pda/transfer')} />
      </div>
    )
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="调入仓扫码入库"
        subtitle={`${order.orderNo} · ${order.fromWarehouseName} → ${order.toWarehouseName}`}
        onBack={() => navigate('/pda/transfer')}
        right={
          <div className="flex items-center gap-1.5">
            <SoftStatusLabel label={`调入仓：${order.toWarehouseName}`} tone="info" />
            <PdaRefreshButton onRefresh={() => { void refetch() }} />
          </div>
        }
      />
      <PdaFlash flash={flash} />
      <PdaFlowSteps steps={TRANSFER_IN_STEPS} currentId={currentContainer ? 'location' : 'container'} />

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-4 space-y-3">
          {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
          {recoveryNotice}

          <div className={`rounded-2xl border px-4 py-3 ${currentContainer ? 'border-primary/40 bg-primary/5' : 'border-border bg-card'}`}>
            {currentContainer ? (
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                    <MapPin className="h-3.5 w-3.5 shrink-0" />
                    <span>已扫在途条码 · 请扫目标库位</span>
                  </div>
                  <p className="font-mono text-2xl font-black leading-tight text-primary [overflow-wrap:anywhere]">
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
            ) : (
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">第一步：扫描在途库存条码</p>
                <p className="text-xs text-muted-foreground">
                  扫完在途条码后，再扫 <span className="font-medium text-foreground">{order.toWarehouseName}</span> 目标库位完成入库。
                </p>
              </div>
            )}
          </div>

          {(order.items ?? []).map(item => {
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
                      <span className="font-medium text-success-ink">已入库 {formatQty(received)}</span>
                    </div>
                  </div>
                  <div className={`shrink-0 rounded-xl px-2.5 py-1 text-right tabular-nums ${itemDone ? 'bg-success/10 text-success-ink' : 'bg-accent text-accent-foreground'}`}>
                    <p className="text-xs font-medium opacity-80">{itemDone ? '已入库完' : '待入库'}</p>
                    <p className="text-xl font-black leading-tight">
                      {formatQty(remainingIn)}
                      {item.unit ? <span className="ml-0.5 text-xs font-semibold">{item.unit}</span> : null}
                    </p>
                  </div>
                </div>
              </PdaCard>
            )
          })}
        </div>
      </div>

      <PdaBottomBar>
        <PdaScanner
          onScan={handleScan}
          placeholder={currentContainer ? '扫描目标库位条码' : '扫描在途库存条码'}
          disabled={submitMut.isPending || scanAction.submitBlocked || isError || order.id !== transferId || !inboundEditOwnerCurrent(scanOwner)}
          busy={submitMut.isPending}
          allowManualEntry={false}
        />
      </PdaBottomBar>
    </div>
  )
}
