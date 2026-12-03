import { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import { qty as formatQty } from '@/lib/format'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { getReturnTaskByIdApi, getReturnPutawayContainerApi, getReturnPutawayLocationApi, putawayReturnApi } from '@/api/returns'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { parseBarcode } from '@/utils/barcode'

export default function PdaSaleReturnPutawayPage() {
  const { id } = useParams<{ id: string }>()
  const taskId = Number(id)
  const nav = useNavigate()
  const { flash, ok, err } = usePdaFeedback()
  const [step, setStep] = useState<'container' | 'location'>('container')
  const [containerId, setContainerId] = useState<number | null>(null)
  const [containerBarcode, setContainerBarcode] = useState('')
  const [scanning, setScanning] = useState(false)
  const scanInFlight = useRef(false)
  const scanGeneration = useRef(0)
  const taskLifetime = useMemo(() => ({ taskId, active: true }), [taskId])
  useEffect(() => {
    taskLifetime.active = true
    scanGeneration.current += 1
    scanInFlight.current = false
    setScanning(false)
    setStep('container')
    setContainerId(null)
    setContainerBarcode('')
    return () => { scanGeneration.current += 1; taskLifetime.active = false }
  }, [taskId, taskLifetime])

  const isOnline = useNetworkStatus() === 'online'
  const { data: task, isLoading, isError, refetch } = useQuery({
    queryKey: ['pda-return-task', taskId],
    queryFn: () => getReturnTaskByIdApi(taskId),
    enabled: !!taskId,
    refetchInterval: isOnline ? 10_000 : false,
  })

  // 结果不确定时依照同一操作回执确认，不将扫码当作自动重放。
  const putawayAction = useCriticalPdaAction({
    action: `return.putaway.${taskId}`,
    requestAction: 'return.putaway',
    label: `退货上架 ${task?.taskNo || ''}`,
    onConfirmed: () => {
      if (!taskLifetime.active) return
      setStep('container')
      setContainerId(null)
      setContainerBarcode('')
      void refetch()
    },
  })

  const handleScan = useCallback(async (raw: string) => {
    if (scanInFlight.current || putawayAction.submitBlocked || !task) return
    if (task.status !== 4) { err('只有待上架状态可以执行上架'); return }
    const barcode = raw.trim()
    const parsed = parseBarcode(barcode)
    if (step === 'container') {
      if (parsed.type !== 'container') {
        err('请扫描待上架库存条码')
        return
      }
    } else if (!barcode || parsed.type === 'container' || parsed.type === 'box') {
      err('请扫描或输入库位条码/编码')
      return
    }
    scanInFlight.current = true
    setScanning(true)
    const generation = scanGeneration.current
    try {
      if (step === 'container') {
        const container = await getReturnPutawayContainerApi(taskId, barcode)
        if (generation !== scanGeneration.current) return
        if (!Number.isSafeInteger(container.containerId) || container.containerId <= 0 || container.taskId !== taskId || container.warehouseId !== task.warehouseId || container.status !== 4) {
          throw new Error('该条码不是本退货单的待上架库存条码')
        }
        setContainerId(container.containerId)
        setContainerBarcode(container.barcode)
        setStep('location')
        ok(`库存条码 ${container.barcode}`)
      } else {
        if (containerId == null) throw new Error('请先扫描待上架库存条码')
        const location = await getReturnPutawayLocationApi(taskId, barcode)
        if (generation !== scanGeneration.current) return
        if (!Number.isSafeInteger(location.id) || location.id <= 0 || location.warehouseId !== task.warehouseId || location.status !== 1) {
          throw new Error('库位不可用或不在当前退货任务仓库')
        }
        const result = await putawayAction.run((requestKey, config) =>
          putawayReturnApi(taskId, { containerId, locationId: location.id }, requestKey, config).then(r => r!),
          { taskId, containerId, containerBarcode, locationId: location.id, locationCode: location.code },
        )
        if (generation !== scanGeneration.current) return
        if (result.kind === 'success') ok(`上架成功 → ${location.code}`)
      }
    } catch (error) {
      if (generation === scanGeneration.current) err(error instanceof Error ? error.message : '扫码上架失败，请重试')
    } finally {
      if (generation === scanGeneration.current) {
        scanInFlight.current = false
        setScanning(false)
      }
    }
  }, [step, containerId, containerBarcode, ok, err, putawayAction, taskId, task])

  const recoveryNotice = <PdaCriticalActionNotice {...putawayAction}
    onConfirm={() => void putawayAction.confirmPending()} onClear={putawayAction.clearPending}
    onDismissError={putawayAction.clearError} />

  if (isError) return <div className="flex min-h-screen flex-col bg-background"><PdaHeader title="退货上架" onBack={() => nav('/pda/sale-return')} />{recoveryNotice}<div className="mx-auto w-full max-w-md p-4"><PdaQueryError onRetry={() => { void refetch() }} /></div></div>
  if (isLoading) return <div className="flex min-h-screen flex-col bg-background"><PdaHeader title="退货上架" onBack={() => nav('/pda/sale-return')} />{recoveryNotice}<PdaLoading /></div>
  if (!task) return <div className="flex min-h-screen flex-col bg-background"><PdaHeader title="退货上架" onBack={() => nav('/pda/sale-return')} />{recoveryNotice}<div className="p-4 text-center text-muted-foreground">任务不存在</div></div>

  const totals = (task.items ?? []).reduce((sum, item) => ({
    expected: sum.expected + Number(item.expectedQty),
    putaway: sum.putaway + Number(item.putawayQty),
    rejected: sum.rejected + Number(item.rejectedQty),
    remaining: sum.remaining + Math.max(0, Number(item.checkedQty) - Number(item.rejectedQty) - Number(item.putawayQty)),
  }), { expected: 0, putaway: 0, rejected: 0, remaining: 0 })
  const quantities = (
    <div className="text-sm text-muted-foreground">
      <p>已上架 {formatQty(totals.putaway)} · 合格待上架 {formatQty(totals.remaining)}</p>
      <p>应收 {formatQty(totals.expected)} · 拒收 {formatQty(totals.rejected)}</p>
    </div>
  )
  if (task.status === 5) return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader title="退货上架" subtitle={task.taskNo} onBack={() => nav('/pda/sale-return')} />{recoveryNotice}
      <div className="space-y-2 p-4 text-center">
        <p className="font-semibold text-success-ink">退货入仓已完成</p>
        {quantities}
      </div>
    </div>
  )
  if (task.status !== 4) return <div className="flex min-h-screen flex-col bg-background"><PdaHeader title="退货上架" onBack={() => nav('/pda/sale-return')} />{recoveryNotice}<div className="p-4 text-center text-muted-foreground">当前任务不在待上架状态，请先核对质检进度与任务状态。</div></div>

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader title="退货上架" subtitle={task.taskNo} onBack={() => nav('/pda/sale-return')} />{recoveryNotice}
      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto px-4 py-4 max-w-md mx-auto w-full space-y-3">
        <PdaCard active={step === 'container'} done={!!containerBarcode}>
          <div className="text-sm text-muted-foreground">步骤 1</div>
          <div className="font-semibold">扫描库存条码</div>
          {containerBarcode && (
            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="font-mono text-lg text-success-ink">{containerBarcode}</div>
              {step === 'location' && (
                <button
                  type="button"
                  disabled={scanning || putawayAction.phase === 'submitting' || putawayAction.confirming || Boolean(putawayAction.pendingRecord)}
                  onClick={() => {
                    setContainerId(null)
                    setContainerBarcode('')
                    setStep('container')
                  }}
                  className="min-h-11 shrink-0 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
                >
                  ← 取消重扫
                </button>
              )}
            </div>
          )}
        </PdaCard>
        <PdaCard active={step === 'location'}>
          <div className="text-sm text-muted-foreground">步骤 2</div>
          <div className="font-semibold">扫描库位条码</div>
        </PdaCard>

        {!!task.pendingPutawayContainers?.length && (
          <section aria-label="待上架库存条码" className="space-y-2 text-sm">
            <p className="font-medium">待上架库存条码</p>
            <p className="text-muted-foreground">请核对质检后的条码和数量，贴好对应标签后扫描实物上架。</p>
            <ul className="divide-y rounded-md border px-3">
              {task.pendingPutawayContainers.map(container => (
                <li key={container.id} className="flex justify-between gap-3 py-2">
                  <div><p className="font-mono">{container.barcode}</p><p className="text-muted-foreground">{container.productName}</p></div>
                  <span className="shrink-0">数量 {formatQty(container.qty)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {quantities}
      </div>

      <PdaBottomBar>
        <PdaScanner onScan={handleScan} disabled={scanning || putawayAction.submitBlocked || task.status !== 4}
          placeholder={step === 'container' ? '扫描库存条码…' : '扫描库位条码或输入库位编码…'}
        />
      </PdaBottomBar>
    </div>
  )
}
