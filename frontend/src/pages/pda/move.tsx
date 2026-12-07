/**
 * PDA 库内移库（容器换库位）
 * 路由：/pda/move
 *
 * 两步闭环：
 * 1. 扫描在库容器条码（I… / B…），校验非待上架且未被拣货任务锁定；
 * 2. 扫描目标库位条码或手动输入库位编码，调用 PUT /inventory/containers/:id/location 完成同仓移库。
 *    仅调整库位，不改变库存数量；权限由 INVENTORY_CONTAINER_MOVE 与后端仓库范围守卫。
 */
import { ArrowRight, MapPin } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import { Button } from '@/components/ui/button'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { ApiClientError } from '@/api/client'
import { assignContainerLocationApi, getContainerByBarcodeApi } from '@/api/inventory'
import { getLocationByCodeApi } from '@/api/locations'
import { parseBarcode } from '@/utils/barcode'
import { formatPdaActionError, formatPdaInventoryError } from '@/utils/displayFormatters'
import { qty as formatQty } from '@/lib/format'

interface SelectedContainer {
  containerId: number
  barcode: string
  productCode: string
  productName: string
  warehouseName: string
  locationId: number | null
  locationCode: string | null
  remainingQty: number
  unit: string
  containerKind?: 'inventory' | 'plastic_box'
}

interface LastMoveRecord {
  barcode: string
  productName: string
  fromLocation: string
  toLocation: string
}

export default function PdaMovePage() {
  const navigate = useNavigate()
  const networkStatus = useNetworkStatus()
  const { flash, ok, err, warn } = usePdaFeedback()
  const [selected, setSelected] = useState<SelectedContainer | null>(null)
  const [busy, setBusy] = useState(false)
  const [lastMove, setLastMove] = useState<LastMoveRecord | null>(null)

  const handleScanContainer = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const trimmed = raw.trim()
    if (!trimmed || busy) return 'ignored'
    const parsed = parseBarcode(trimmed)
    if (parsed.type !== 'container') {
      err('请扫描有效的库存条码或塑料盒条码（I… / B…）')
      return 'rejected'
    }
    setBusy(true)
    try {
      const c = await getContainerByBarcodeApi(trimmed, { skipGlobalError: true })
      if (c.containerStatus === 'waiting_putaway') {
        err('该条码尚未上架，请使用「扫码上架」完成首次上架')
        return 'rejected'
      }
      if (c.lockedByTaskId != null) {
        err(`该条码已被拣货任务${c.lockedByTaskNo ? `（${c.lockedByTaskNo}）` : ''}锁定，无法移库`)
        return 'rejected'
      }
      setSelected({
        containerId: c.containerId,
        barcode: c.barcode,
        productCode: c.productCode,
        productName: c.productName,
        warehouseName: c.warehouseName,
        locationId: c.locationId,
        locationCode: c.locationCode,
        remainingQty: c.remainingQty,
        unit: c.unit,
        containerKind: c.containerKind,
      })
      ok(`已锁定 ${c.barcode}，请扫描目标库位`)
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaInventoryError(e))
      return 'rejected'
    } finally {
      setBusy(false)
    }
  }, [busy, err, ok])

  const inFlightRef = useRef(false)
  const handleScanLocation = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const trimmed = raw.trim()
    if (!trimmed || busy || inFlightRef.current || !selected) return 'ignored'
    if (networkStatus !== 'online') {
      warn('网络中断，请恢复网络后再提交移库')
      return 'rejected'
    }
    inFlightRef.current = true
    setBusy(true)
    try {
      const loc = await getLocationByCodeApi(trimmed).catch((error: unknown) => {
        if (error instanceof ApiClientError && error.status === 404) return null
        throw error
      })
      if (!loc?.id) {
        err('未找到该库位，请扫描本仓库位条码或输入库位编码')
        return 'rejected'
      }
      if (selected.locationId != null && loc.id === selected.locationId) {
        warn(`该条码当前已在库位 ${loc.code}，无需重复移库`)
        return 'rejected'
      }
      const res = await assignContainerLocationApi(selected.containerId, loc.id)
      const toCode = res.locationCode || loc.code
      setLastMove({
        barcode: selected.barcode,
        productName: selected.productName,
        fromLocation: selected.locationCode ?? '无库位',
        toLocation: toCode,
      })
      setSelected(null)
      ok(`移库成功：${selected.barcode} → ${toCode}`)
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaActionError(e, '移库失败，请检查库位后重试'))
      return 'rejected'
    } finally {
      inFlightRef.current = false
      setBusy(false)
    }
  }, [busy, err, networkStatus, ok, selected, warn])

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="库内移库"
        subtitle={selected ? '第 2 步：扫描目标库位' : '第 1 步：扫描在库条码'}
        onBack={() => navigate('/pda')}
      />
      <PdaFlash flash={flash} />

      <div className="max-w-md mx-auto flex-1 w-full px-4 py-4 space-y-3 overflow-y-auto">
        {/* 步骤指示 */}
        <div className="grid grid-cols-2 gap-2 text-xs">
          <div className={`rounded-xl border px-3 py-2 font-medium ${!selected ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card text-muted-foreground'}`}>
            1. 扫在库条码
          </div>
          <div className={`rounded-xl border px-3 py-2 font-medium ${selected ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card text-muted-foreground'}`}>
            2. 扫目标库位
          </div>
        </div>

        {selected ? (
          <PdaCard className="space-y-2.5 border-primary/40">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-mono text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{selected.barcode}</p>
                <p className="text-sm font-medium text-foreground mt-0.5 [overflow-wrap:anywhere]">{selected.productName}</p>
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{selected.productCode}</p>
              </div>
              <span className="shrink-0 rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                {selected.containerKind === 'plastic_box' ? '塑料盒' : '库存'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
              <span className="[overflow-wrap:anywhere]">仓库：{selected.warehouseName}</span>
              <span className="[overflow-wrap:anywhere]">当前库位：<b className="font-mono text-foreground">{selected.locationCode ?? '无库位'}</b></span>
              <span className="col-span-2">数量：<b className="tabular-nums text-foreground">{formatQty(selected.remainingQty)}</b> {selected.unit}</span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="pda"
              className="w-full"
              onClick={() => setSelected(null)}
              disabled={busy}
            >
              重扫库存条码
            </Button>
          </PdaCard>
        ) : (
          <PdaCard className="space-y-1.5">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <MapPin className="h-4 w-4 text-primary shrink-0" />
              <span>同仓库位调整</span>
            </div>
            <p className="text-xs text-muted-foreground">
              先扫描已上架的库存条码（I…）或塑料盒条码（B…），再扫描目标库位条码或手动输入库位编码即可完成移库。
            </p>
          </PdaCard>
        )}

        {lastMove && (
          <div className="rounded-2xl border border-success/30 bg-success/10 px-4 py-3 text-xs text-success-ink space-y-1">
            <p className="font-semibold">最近一次移库已完成</p>
            <p className="font-mono [overflow-wrap:anywhere]">{lastMove.barcode} · {lastMove.productName}</p>
            <p className="flex items-center gap-1.5 font-mono">
              <span>{lastMove.fromLocation}</span>
              <ArrowRight className="h-3.5 w-3.5 shrink-0" />
              <span className="font-semibold">{lastMove.toLocation}</span>
            </p>
          </div>
        )}
      </div>

      <PdaBottomBar>
        <PdaScanner
          key={selected ? 'move-scan-location' : 'move-scan-container'}
          onScan={selected ? handleScanLocation : handleScanContainer}
          placeholder={selected ? '扫描目标库位条码或输入库位编码' : '扫描在库条码（I…/B…）'}
          disabled={busy || (Boolean(selected) && networkStatus !== 'online')}
          busy={busy}
        />
      </PdaBottomBar>
    </div>
  )
}
