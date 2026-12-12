/**
 * PDA 商品绑货架 — 路由 /pda/rack-binding
 *
 * 两步连续扫码流：
 *  1) 扫描货架码（H…/RCK…/货架编码）或库位码（R…/库位编码）锁定本仓目标位置；
 *  2) 连续扫描商品条码（P…/商品条码/货号）或同仓库存箱码（I…/B…）立即完成绑定；
 *  - 首条自动设为主位，已有绑定支持一键设为主位与二次确认解绑；
 *  - 同仓无写权限人员可只读查看货架/库位已绑商品。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Link2, MapPin, Layers, Star, Trash2, RefreshCw } from 'lucide-react'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaRole } from '@/hooks/usePdaRole'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import {
  resolveRackBindingTargetApi,
  createRackBindingApi,
  setPrimaryRackBindingApi,
  deleteRackBindingApi,
} from '@/api/racks'
import type { ProductRackBinding, RackBindingTarget } from '@/types/racks'
import { formatPdaInventoryError } from '@/utils/displayFormatters'

const STEPS = [
  { id: 'scan-target', label: '扫货架/库位' },
  { id: 'scan-product', label: '扫商品绑定' },
] as const

export default function PdaRackBindingPage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { flash, ok, err, warn } = usePdaFeedback()
  const user = useAuthStore(s => s.user)
  const { canAny } = usePdaRole()
  const canWrite = !user || canAny([
    PERMISSIONS.RACK_UPDATE,
    PERMISSIONS.LOCATION_UPDATE,
    PERMISSIONS.INVENTORY_CONTAINER_MOVE,
  ])

  const [target, setTarget] = useState<RackBindingTarget | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionId, setActionId] = useState<number | null>(null)
  const [pendingUnbind, setPendingUnbind] = useState<ProductRackBinding | null>(null)
  const [setNewAsPrimary, setSetNewAsPrimary] = useState(false)
  const consumedTargetParamRef = useRef(false)

  const resolveAndSelectTarget = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const code = raw.trim()
    if (!code || busy) return 'ignored'
    setBusy(true)
    try {
      const data = await resolveRackBindingTargetApi(code)
      setTarget(data)
      const label = data.location
        ? `货架 ${data.rack.code} · 库位 ${data.location.code}`
        : `货架 ${data.rack.code}`
      ok(`已定位 ${label}（已绑 ${data.bindings.length} 项）`)
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaInventoryError(e))
      return 'rejected'
    } finally {
      setBusy(false)
    }
  }, [busy, err, ok])

  useEffect(() => {
    if (consumedTargetParamRef.current) return
    const initialCode = searchParams.get('target')?.trim()
    if (!initialCode) return
    consumedTargetParamRef.current = true
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      next.delete('target')
      return next
    }, { replace: true })
    void resolveAndSelectTarget(initialCode)
  }, [resolveAndSelectTarget, searchParams, setSearchParams])

  const refreshTarget = useCallback(async () => {
    if (!target || busy) return
    const lookupCode = target.location?.barcode || target.location?.code || target.rack.barcode || target.rack.code
    if (!lookupCode) return
    setBusy(true)
    try {
      const data = await resolveRackBindingTargetApi(lookupCode)
      setTarget(data)
    } catch (e: unknown) {
      err(formatPdaInventoryError(e))
    } finally {
      setBusy(false)
    }
  }, [busy, err, target])

  const handleScanProduct = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const code = raw.trim()
    if (!code || busy || !target) return 'ignored'
    if (!canWrite) {
      warn('当前为同仓只读模式，无法绑定商品')
      return 'rejected'
    }
    setBusy(true)
    try {
      const res = await createRackBindingApi({
        rackId: target.rack.id,
        locationId: target.location?.id ?? null,
        scanCode: code,
        setAsPrimary: setNewAsPrimary,
      })
      setTarget(prev => (prev ? { ...prev, bindings: res.targetBindings } : prev))
      const prodLabel = res.binding.productName || res.binding.productCode || code
      if (res.alreadyBound) {
        if (res.promotedToPrimary) {
          ok(`${prodLabel} 已设为主货架绑定`)
        } else {
          warn(`${prodLabel} 已绑定至此位置`)
        }
      } else {
        ok(`已绑定 ${prodLabel}${res.binding.isPrimary ? '（主位）' : ''}`)
      }
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaInventoryError(e))
      return 'rejected'
    } finally {
      setBusy(false)
    }
  }, [busy, canWrite, err, ok, setNewAsPrimary, target, warn])

  const handleSetPrimary = useCallback(async (binding: ProductRackBinding) => {
    if (!canWrite || actionId != null) return
    setActionId(binding.id)
    try {
      await setPrimaryRackBindingApi(binding.id)
      setTarget(prev => {
        if (!prev) return prev
        return {
          ...prev,
          bindings: prev.bindings.map(b => {
            if (b.productId !== binding.productId) return b
            return { ...b, isPrimary: b.id === binding.id }
          }),
        }
      })
      ok(`已将 ${binding.productName || binding.productCode} 设为当前位置主位`)
    } catch (e: unknown) {
      err(formatPdaInventoryError(e))
    } finally {
      setActionId(null)
    }
  }, [actionId, canWrite, err, ok])

  const handleConfirmUnbind = useCallback(async () => {
    if (!pendingUnbind || !canWrite || actionId != null) return
    const item = pendingUnbind
    setActionId(item.id)
    try {
      const res = await deleteRackBindingApi(item.id)
      setPendingUnbind(null)
      setTarget(prev => {
        if (!prev) return prev
        const nextList = prev.bindings
          .filter(b => b.id !== item.id)
          .map(b => (res.promotedBindingId && b.id === res.promotedBindingId ? { ...b, isPrimary: true } : b))
        return { ...prev, bindings: nextList }
      })
      ok(`已解除 ${item.productName || item.productCode} 绑定`)
    } catch (e: unknown) {
      err(formatPdaInventoryError(e))
    } finally {
      setActionId(null)
    }
  }, [actionId, canWrite, err, ok, pendingUnbind])

  const currentStepId = target ? 'scan-product' : 'scan-target'
  const directBindings = target
    ? target.bindings.filter(b => (target.location ? b.locationId === target.location.id : true))
    : []
  const inheritedRackBindings = target?.location
    ? target.bindings.filter(b => b.locationId == null)
    : []

  return (
    <div className="flex min-h-screen flex-1 flex-col bg-background">
      <PdaHeader
        title="商品绑货架"
        onBack={() => navigate('/pda')}
        right={target ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => { void refreshTarget() }}
            aria-label="刷新当前货架绑定"
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl text-muted-foreground hover:text-foreground disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
        ) : undefined}
      />
      <PdaFlowSteps steps={STEPS} currentId={currentStepId} />
      <PdaFlash flash={flash} />

      <div className="mx-auto w-full max-w-md flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {!target ? (
          <PdaEmptyCard
            icon={<Link2 className="h-12 w-12 text-muted-foreground" />}
            title="先扫描货架码或库位码"
            description="扫货架条码（H…）绑定到整组货架；扫库位条码（R…）或输入编码可细化到具体库位。之后连续扫商品条码或库存箱码即可完成绑定。"
          />
        ) : (
          <>
            <PdaCard active className="space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                    {target.location
                      ? <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      : <Layers className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                    <span>{target.location ? '已锁定具体库位' : '已锁定整组货架'}</span>
                  </div>
                  <p className="font-mono text-2xl font-black leading-tight text-foreground [overflow-wrap:anywhere]">
                    {target.location ? target.location.code : target.rack.code}
                  </p>
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {target.warehouseName ?? '当前仓'}
                    {target.location
                      ? ` · 所属货架 ${target.rack.code}${target.rack.name ? `（${target.rack.name}）` : ''}`
                      : `${target.rack.name ? ` · ${target.rack.name}` : ''}${target.rack.zone ? ` · ${target.rack.zone}区` : ''}`}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setTarget(null)}
                  className="inline-flex min-h-11 shrink-0 items-center rounded-xl border border-primary/30 bg-background px-3 text-xs font-medium text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  切换位置
                </button>
              </div>

              {!target.location && target.rack.activeLocationCount === 0 && (
                <p className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-ink">
                  该货架下暂未配置启用库位，上架推荐时需先在库位管理下建立该货架库位。
                </p>
              )}

              {canWrite && (
                <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">新扫商品直接设为主位</p>
                    <p className="text-xs text-muted-foreground">首条绑定自动为主位；开启后可覆盖旧主位</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={setNewAsPrimary}
                    onClick={() => setSetNewAsPrimary(v => !v)}
                    className={`min-h-11 shrink-0 rounded-xl border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      setNewAsPrimary
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-muted/50 text-muted-foreground'
                    }`}
                  >
                    {setNewAsPrimary ? '已开启' : '未开启'}
                  </button>
                </div>
              )}
            </PdaCard>

            <PdaCard className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-foreground tabular-nums">
                  {target.location ? `本库位已绑商品（${directBindings.length}）` : `本货架已绑商品（${directBindings.length}）`}
                </p>
                <span className="text-xs text-muted-foreground">主位优先用于上架推荐</span>
              </div>

              {directBindings.length === 0 ? (
                <p className="py-4 text-center text-xs text-muted-foreground">
                  {canWrite
                    ? '暂无绑定商品，请在底部扫描商品条码（P…）或同仓库存箱码（I…/B…）立即绑定。'
                    : '该位置暂无已绑定商品。'}
                </p>
              ) : (
                <div className="divide-y divide-border/60">
                  {directBindings.map(b => (
                    <div key={b.id} className="space-y-2 py-2.5 first:pt-0 last:pb-0">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <PdaProductIdentity
                            code={b.productCode || `#${b.productId}`}
                            name={b.productName || '未命名商品'}
                            view="detail"
                          />
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            {b.isPrimary ? (
                              <span className="inline-flex items-center gap-0.5 rounded-md bg-primary/10 px-1.5 py-0.5 font-semibold text-primary">
                                <Star className="h-3 w-3" aria-hidden="true" />
                                主位
                              </span>
                            ) : (
                              <span className="rounded-md bg-muted px-1.5 py-0.5 text-muted-foreground">备选</span>
                            )}
                            {!target.location && (
                              <span className="rounded-md bg-muted/60 px-1.5 py-0.5 font-mono text-foreground">
                                {b.locationCode ? `库位 ${b.locationCode}` : '整架通用'}
                              </span>
                            )}
                            {b.articleNumber && <span>货号 {b.articleNumber}</span>}
                          </div>
                        </div>

                        {canWrite && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            {!b.isPrimary && (
                              <button
                                type="button"
                                disabled={actionId != null}
                                onClick={() => { void handleSetPrimary(b) }}
                                className="inline-flex min-h-11 items-center rounded-xl border border-primary/30 bg-primary/10 px-2.5 text-xs font-medium text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                设为主位
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={actionId != null}
                              aria-label={`解除 ${b.productName || b.productCode} 绑定`}
                              onClick={() => setPendingUnbind(b)}
                              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border border-destructive/30 bg-destructive/10 text-destructive-ink disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <Trash2 className="h-4 w-4" aria-hidden="true" />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </PdaCard>

            {inheritedRackBindings.length > 0 && (
              <PdaCard className="space-y-2">
                <p className="text-xs font-medium text-muted-foreground tabular-nums">
                  所属货架 {target.rack.code} 整架绑定（{inheritedRackBindings.length}，仅作参考）
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {inheritedRackBindings.map(b => (
                    <span key={b.id} className="rounded-lg border border-border bg-muted/40 px-2 py-1 text-xs text-foreground">
                      {b.productCode} {b.productName}
                    </span>
                  ))}
                </div>
              </PdaCard>
            )}
          </>
        )}
      </div>

      {!target ? (
        <PdaBottomBar>
          <PdaScanner
            onScan={resolveAndSelectTarget}
            placeholder="扫描货架码（H…）或库位码（R…）"
            disabled={busy}
            busy={busy}
          />
        </PdaBottomBar>
      ) : canWrite ? (
        <PdaBottomBar>
          <PdaScanner
            onScan={handleScanProduct}
            placeholder="扫描商品条码（P…）或库存箱码（I…/B…）绑定"
            disabled={busy || pendingUnbind != null}
            busy={busy}
          />
        </PdaBottomBar>
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备货架/库位维护或移库权限的库房人员可扫码绑定。
          </p>
        </div>
      )}

      {pendingUnbind && (
        <PdaDialog
          title="确认解除货架绑定"
          description={`解除「${pendingUnbind.productName || pendingUnbind.productCode}」与「${pendingUnbind.locationCode ? `货架 ${pendingUnbind.rackCode} / 库位 ${pendingUnbind.locationCode}` : `货架 ${pendingUnbind.rackCode}`}」的绑定关系？${pendingUnbind.isPrimary ? '若该商品在本仓仍有备选货架，系统会自动将其递补为主位。' : ''}`}
          onDismiss={() => { if (actionId == null) setPendingUnbind(null) }}
          footer={
            <div className="grid grid-cols-2 gap-2.5">
              <Button
                type="button"
                variant="outline"
                size="pda"
                disabled={actionId != null}
                onClick={() => setPendingUnbind(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="pda"
                disabled={actionId != null}
                onClick={() => { void handleConfirmUnbind() }}
              >
                确认解绑
              </Button>
            </div>
          }
        />
      )}
    </div>
  )
}
