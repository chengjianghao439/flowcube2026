/**
 * PDA 多箱合并整件（多 I → 1 I，不依赖散件盒）
 *
 * 将同商品、同仓的 2 个及以上普通整件库存条码（I 码）合并为 1 个新整件 I 码，
 * 原条码自动清空，新整件默认继承首扫条码所在库位，并可选打印新整件条码。
 */
import { PdaQuantityBadge } from '@/components/pda/PdaQuantityBadge'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Layers, MapPin, Printer, Trash2 } from 'lucide-react'
import {
  getContainerByBarcodeApi,
  mergeContainersToCasesApi,
  type MergeContainerCasesResult,
} from '@/api/inventory'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaNewBarcodeConfirmCard, {
  PdaNewBarcodeConfirmBottomBar,
} from '@/components/pda/PdaNewBarcodeConfirmCard'
import { useNewBarcodeConfirm } from '@/hooks/useNewBarcodeConfirm'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { usePendingRequests } from '@/hooks/usePendingRequests'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { parseBarcode } from '@/utils/barcode'
import { formatPdaActionError, formatPdaInventoryError } from '@/utils/displayFormatters'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'

interface ScannedMergeBox {
  containerId: number
  barcode: string
  productId: number
  productCode: string
  productName: string
  warehouseId: number
  warehouseName: string
  locationId: number | null
  locationCode: string | null
  remainingQty: number
  unit: string
}

export default function PdaMergeCasesPage({
  active = true,
  onBack,
  onWorkStateChange,
}: {
  active?: boolean
  onBack?: () => void
  onWorkStateChange?: (state: { hasInput: boolean; pending: boolean }) => void
} = {}) {
  const navigate = useNavigate()
  const { can } = usePermission()
  const canExecute = can(PERMISSIONS.INVENTORY_CONTAINER_SPLIT)
  const { flash, ok, err } = usePdaFeedback()

  const [scanned, setScanned] = useState<ScannedMergeBox[]>([])
  const [scanning, setScanning] = useState(false)
  const [lastResult, setLastResult] = useState<(MergeContainerCasesResult & { productName: string; unit: string; locationCode: string | null }) | null>(null)
  const [restoredPrimaryId, setRestoredPrimaryId] = useState<number>(0)
  const { records: pendingRecords } = usePendingRequests()

  useEffect(() => {
    if (scanned.length > 0 || restoredPrimaryId > 0) return
    const rec = pendingRecords.find((r) => {
      if (r.unverifiedOwner || !r.action.startsWith('inventory.container.merge-cases.')) return false
      const cid = Number((r.metadata as { containerId?: number } | undefined)?.containerId)
      return Number.isSafeInteger(cid) && cid > 0 && r.action === `inventory.container.merge-cases.${cid}`
    })
    if (!rec) return
    const cid = Number((rec.metadata as { containerId?: number }).containerId)
    if (cid > 0) setRestoredPrimaryId(cid)
  }, [pendingRecords, scanned.length, restoredPrimaryId])

  const primaryResourceId = useMemo(() => {
    if (scanned.length > 0) return Math.min(...scanned.map(s => s.containerId))
    return restoredPrimaryId
  }, [scanned, restoredPrimaryId])

  const mergeAction = useCriticalPdaAction<MergeContainerCasesResult>({
    active,
    action: primaryResourceId > 0 ? `inventory.container.merge-cases.${primaryResourceId}` : 'inventory.container.merge-cases',
    requestAction: 'inventory.container.merge-cases',
    label: '多箱合并整件',
    onConfirmed: (res) => {
      const first = scanned[0]
      setLastResult({
        ...res,
        productName: first?.productName ?? '',
        unit: first?.unit ?? '',
        locationCode: first?.locationCode ?? null,
      })
      const printMsg = res.printJobIds?.length
        ? '，请打印新整件条码并扫码确认生效'
        : res.noPrinterCount > 0
          ? '（未找到标签打印机，请到打印记录补打）'
          : ''
      ok(`合并完成：生成 ${res.newBarcode}（数量 ${formatQty(res.totalQty)}）${printMsg}`)
      setScanned([])
      setRestoredPrimaryId(0)
    },
    retryExecutor: (record, key, config) => {
      const body = record.metadata?.requestBody as { sourceContainerIds?: number[]; locationId?: number | null; printLabel?: boolean } | undefined
      if (!body?.sourceContainerIds?.length) throw Error('原合并参数不完整，请核对原结果')
      return mergeContainersToCasesApi(
        { sourceContainerIds: body.sourceContainerIds, locationId: body.locationId ?? null, printLabel: body.printLabel },
        key,
        'pda',
        config,
      )
    },
  })

  const locked = mergeAction.phase === 'submitting'
    || mergeAction.phase === 'pending'
    || mergeAction.phase === 'confirming'
    || Boolean(mergeAction.pendingRecord)

  useEffect(() => {
    onWorkStateChange?.({ hasInput: scanned.length > 0, pending: locked })
  }, [scanned.length, locked, onWorkStateChange])

  const totalQty = useMemo(
    () => roundQuantity(scanned.reduce((sum, s) => sum + s.remainingQty, 0)),
    [scanned],
  )
  const anchor = scanned[0] ?? null

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const trimmed = raw.trim()
    if (!trimmed || scanning || locked || !active || !canExecute) return 'ignored'
    const parsed = parseBarcode(trimmed)
    if (parsed.type !== 'container') {
      err('请扫描有效的整件库存条码（I…）')
      return 'rejected'
    }
    if (scanned.some(s => s.barcode.toUpperCase() === trimmed.toUpperCase())) {
      err(`条码 ${trimmed} 已在合并清单中`)
      return 'rejected'
    }
    setScanning(true)
    try {
      const c = await getContainerByBarcodeApi(trimmed, { skipGlobalError: true })
      if (c.containerKind === 'plastic_box') {
        err('散件盒不可直接合并整件，请使用「盒还原整件」')
        return 'rejected'
      }
      if (c.individual) {
        err(`条码 ${c.barcode} 是单件条码（一件一码），不可合并`)
        return 'rejected'
      }
      if (c.containerStatus !== 'stored') {
        err(`条码 ${c.barcode} 不是在库状态，无法合并`)
        return 'rejected'
      }
      if (c.lockedByTaskId != null) {
        err(`条码 ${c.barcode} 已被拣货任务锁定，无法合并`)
        return 'rejected'
      }
      if (!(c.remainingQty > 0)) {
        err(`条码 ${c.barcode} 余量为 0，无法合并`)
        return 'rejected'
      }
      if (anchor) {
        if (c.productId !== anchor.productId) {
          err(`条码 ${c.barcode} 是「${c.productName}」，与首箱「${anchor.productName}」商品不一致`)
          return 'rejected'
        }
        if (c.warehouseId !== anchor.warehouseId) {
          err(`条码 ${c.barcode} 所在仓库与首箱不一致，仅支持同仓合并`)
          return 'rejected'
        }
      }
      setLastResult(null)
      setScanned(prev => [...prev, {
        containerId: c.containerId,
        barcode: c.barcode,
        productId: c.productId,
        productCode: c.productCode,
        productName: c.productName,
        warehouseId: c.warehouseId,
        warehouseName: c.warehouseName,
        locationId: c.locationId,
        locationCode: c.locationCode,
        remainingQty: roundQuantity(c.remainingQty),
        unit: c.unit,
      }])
      ok(`已加入 ${c.barcode}（${formatQty(c.remainingQty)} ${c.unit}）`)
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaInventoryError(e))
      return 'rejected'
    } finally {
      setScanning(false)
    }
  }, [active, anchor, canExecute, err, locked, ok, scanned, scanning])

  const handleSubmit = async () => {
    if (scanned.length < 2 || locked || !canExecute) return
    const sourceContainerIds = scanned.map(s => s.containerId)
    const body = {
      sourceContainerIds,
      locationId: anchor?.locationId ?? null,
      printLabel: true,
    }
    try {
      await mergeAction.run(
        (requestKey, config) => mergeContainersToCasesApi(body, requestKey, 'pda', config),
        {
          containerId: primaryResourceId,
          productName: anchor?.productName ?? '',
          requestBody: body,
        },
      )
    } catch (e: unknown) {
      err(formatPdaActionError(e, '合并失败，请刷新核对后重试'))
    }
  }

  const showConfirm = Boolean(lastResult && scanned.length === 0)
  const confirmItems = useMemo(
    () => (showConfirm && lastResult ? [{
      containerId: lastResult.newContainerId,
      productId: lastResult.productId,
      barcode: lastResult.newBarcode,
      qty: lastResult.totalQty,
      unit: lastResult.unit,
      label: '合并新整件',
      productName: lastResult.productName,
      locationCode: lastResult.locationCode,
    }] : []),
    [showConfirm, lastResult],
  )
  const confirmOldBarcodes = useMemo(
    () => (showConfirm && lastResult ? lastResult.sources.map(s => s.barcode) : []),
    [showConfirm, lastResult],
  )
  const barcodeConfirm = useNewBarcodeConfirm({
    items: confirmItems,
    oldBarcodes: confirmOldBarcodes,
    active: active && canExecute && showConfirm,
  })

  return (
    <div className="flex min-h-screen flex-1 flex-col bg-background">
      <PdaHeader
        title="多箱合并整件"
        onBack={onBack ?? (() => navigate('/pda'))}
        right={scanned.length > 0 ? (
          <PdaQuantityBadge tone="info">已扫 {scanned.length} 箱</PdaQuantityBadge>
        ) : undefined}
      />
      <PdaFlash flash={active ? flash : null} />

      <div className="flex-1 overflow-y-auto px-4 py-3.5 max-w-md mx-auto w-full space-y-3">
        {!canExecute && (
          <p className="rounded-xl bg-warning/10 px-3 py-2 text-xs text-warning-ink">
            当前账号无拆合执行权限，仅可查看或核对原提交结果。
          </p>
        )}

        <PdaCriticalActionNotice
          {...mergeAction}
          onConfirm={() => void mergeAction.confirmPending()}
          onRetry={mergeAction.canRetry ? () => { void mergeAction.retryPending() } : undefined}
          onClear={() => {
            mergeAction.clearPending()
            setRestoredPrimaryId(0)
          }}
          onDismissError={mergeAction.clearError}
        />

        {showConfirm && lastResult && (
          <PdaNewBarcodeConfirmCard
            title="多箱合并完成 · 请打印并扫码确认新整件"
            subtitle={`${lastResult.productName ? `${lastResult.productName} · ` : ''}合并总数 ${formatQty(lastResult.totalQty)}${lastResult.unit ? ` ${lastResult.unit}` : ''}${lastResult.locationCode ? ` · 库位 ${lastResult.locationCode}` : ''}`}
            oldBarcodes={confirmOldBarcodes}
            printJobIds={lastResult.printJobIds}
            printLabel="打印新整件条码"
            confirm={barcodeConfirm}
          />
        )}

        {scanned.length === 0 && !lastResult ? (
          <PdaEmptyCard
            icon={<Layers className="h-12 w-12 text-muted-foreground" />}
            title="连续扫描待合并的整件条码"
            description="扫入 2 个及以上同商品、同仓的整件 I 码，合并为 1 个新整件 I 码并继承首箱库位（不依赖散件盒）"
          />
        ) : scanned.length === 0 ? null : (
          <>
            {/* 合并目标预览卡 */}
            {anchor && (
              <PdaCard padding="sm" className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <PdaProductIdentity code={anchor.productCode} name={anchor.productName} view="detail" />
                  </div>
                  <span className="shrink-0 rounded-label bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
                    {anchor.warehouseName}
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-2 text-center tabular-nums">
                  <div className="rounded-xl bg-muted/50 px-2 py-2">
                    <p className="text-xs text-muted-foreground">已扫箱数</p>
                    <p className="mt-0.5 text-base font-bold text-foreground">{scanned.length}</p>
                  </div>
                  <div className="rounded-xl bg-primary/10 px-2 py-2">
                    <p className="text-xs text-primary/80">合并总数</p>
                    <p className="mt-0.5 text-base font-bold text-primary">
                      {formatQty(totalQty)}{anchor.unit ? ` ${anchor.unit}` : ''}
                    </p>
                  </div>
                  <div className="rounded-xl bg-muted/50 px-2 py-2">
                    <p className="text-xs text-muted-foreground">合并库位</p>
                    <p className="mt-0.5 break-all font-mono text-xs font-bold leading-6 text-foreground">
                      {anchor.locationCode ?? '无库位'}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 border-t border-border/60 pt-2 text-xs text-muted-foreground">
                  <Printer className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>确认合并后原旧条码立即失效（无识别），打印新整件条码并扫码确认生效</span>
                </div>
              </PdaCard>
            )}

            {/* 已扫待合并列表 */}
            <PdaCard padding="sm" className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-foreground">待合并整件清单（{scanned.length}）</p>
                {scanned.length > 0 && (
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => setScanned([])}
                    className="text-xs text-muted-foreground hover:text-destructive-ink disabled:opacity-40"
                  >
                    清空重扫
                  </button>
                )}
              </div>
              <div className="space-y-2">
                {scanned.map((box, idx) => (
                  <div
                    key={box.containerId}
                    className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted/20 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-label bg-muted px-1.5 py-0.5 font-mono text-xs font-medium tabular-nums text-muted-foreground">
                          #{idx + 1}
                        </span>
                        <span className="font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                          {box.barcode}
                        </span>
                        {idx === 0 && (
                          <span className="rounded-label bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
                            继承库位
                          </span>
                        )}
                      </div>
                      {box.locationCode && (
                        <p className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
                          <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>{box.locationCode}</span>
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-sm font-bold tabular-nums text-primary">
                        {formatQty(box.remainingQty)} {box.unit}
                      </span>
                      <button
                        type="button"
                        aria-label={`移除 ${box.barcode}`}
                        disabled={locked}
                        onClick={() => setScanned(prev => prev.filter(x => x.containerId !== box.containerId))}
                        className="flex min-h-9 min-w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive-ink disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </PdaCard>
          </>
        )}
      </div>

      {showConfirm ? (
        <PdaNewBarcodeConfirmBottomBar
          confirm={barcodeConfirm}
          onDismiss={() => setLastResult(null)}
        />
      ) : (
        <PdaBottomBar>
          {scanned.length > 0 && (
            <Button
              size="pda"
              className="w-full font-semibold tabular-nums"
              disabled={!canExecute || locked || scanned.length < 2}
              onClick={() => void handleSubmit()}
            >
              {mergeAction.phase === 'submitting'
                ? '合并中…'
                : scanned.length < 2
                  ? '请再扫至少 1 个整件条码'
                  : `确认合并（${scanned.length} 箱 → ${formatQty(totalQty)} ${anchor?.unit ?? ''}）`}
            </Button>
          )}
          <PdaScanner
            onScan={handleScan}
            placeholder={scanned.length === 0 ? '扫描第 1 个整件条码（I…）' : '继续扫描同商品整件条码（I…）'}
            busy={scanning}
            disabled={!active || !canExecute || scanning || locked}
            onDuplicate={() => err('重复扫码，请稍候')}
          />
        </PdaBottomBar>
      )}
    </div>
  )
}
