/**
 * PDA 商品绑货架 — 路由 /pda/rack-binding
 *
 * 两步连续扫码流：
 *  1) 扫描货架码（H…/RCK…/货架编码）或库位码（R…/库位编码）锁定本仓目标位置；
 *  2) 连续扫描商品条码（P…/商品条码/货号）或同仓库存箱码（I…/B…）立即完成绑定；
 *  - 首条自动设为主位，已有绑定支持一键设为主位与二次确认解绑；
 *  - 同仓无写权限人员可只读查看货架/库位已绑商品。
 */
import { useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import { Link2, MapPin, Layers, Star, Trash2, RefreshCw } from 'lucide-react'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner from '@/components/pda/PdaScanner'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { getDeviceBindingSnapshot, getDeviceSession, subscribeDeviceBinding } from '@/lib/pdaDeviceBinding'
import { usePdaRole } from '@/hooks/usePdaRole'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useRackBinding } from './useRackBinding'

const STEPS = [
  { id: 'scan-target', label: '扫货架/库位' },
  { id: 'scan-product', label: '扫商品绑定' },
] as const

export default function PdaRackBindingPage() {
  const user = useAuthStore(s => s.user)
  useSyncExternalStore(subscribeDeviceBinding, getDeviceBindingSnapshot, getDeviceBindingSnapshot)
  const warehouseId = getDeviceSession()?.warehouseId ?? 0
  const { canAny } = usePdaRole()
  const canWrite = !!user && warehouseId > 0 && canAny([
    PERMISSIONS.RACK_UPDATE,
    PERMISSIONS.LOCATION_UPDATE,
    PERMISSIONS.INVENTORY_CONTAINER_MOVE,
  ])
  return <RackBindingSession key={`${user?.id}:${warehouseId}:${canWrite}`} warehouseId={warehouseId} canWrite={canWrite} />
}

function RackBindingSession({ warehouseId, canWrite }: { warehouseId: number; canWrite: boolean }) {
  const navigate = useNavigate()
  const {
    flash, target, pendingUnbind, setNewAsPrimary, action, review, busy, writePaused,
    locate, refreshTarget, changeTarget, handleScanProduct, handleSetPrimary, confirmRemoval, handleConfirmUnbind, togglePrimary,
  } = useRackBinding(warehouseId, canWrite)
  const refreshing = action?.kind === 'refresh'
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
            onClick={refreshTarget}
            aria-label="刷新当前货架绑定"
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground hover:text-foreground disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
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
            description="扫货架码 H 选择整架，扫库位码 R 选择具体库位。"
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
                  onClick={changeTarget}
                  className="inline-flex min-h-11 shrink-0 items-center rounded-md border border-primary/30 bg-background px-3 text-xs font-medium text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
                    <p className="text-xs font-medium text-foreground">新扫码设为主位</p>
                    <p className="text-xs text-muted-foreground">{setNewAsPrimary ? '仅在此位置覆盖原主位' : '首次绑定自动设为主位'}</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={setNewAsPrimary}
                    aria-label="新扫码设为主位"
                    disabled={writePaused}
                    onClick={togglePrimary}
                    className={`min-h-11 shrink-0 rounded-md border px-3 text-xs font-semibold disabled:opacity-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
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
                <span className="text-xs text-muted-foreground">上架优先推荐主位</span>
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
                              <span className="inline-flex items-center gap-0.5 rounded-label bg-primary/10 px-1.5 py-0.5 font-semibold text-primary">
                                <Star className="h-3 w-3" aria-hidden="true" />
                                主位
                              </span>
                            ) : (
                              <span className="rounded-label bg-muted px-1.5 py-0.5 text-muted-foreground">备选</span>
                            )}
                            {!target.location && (
                              <span className="min-w-0 rounded-label bg-muted/60 px-1.5 py-0.5 font-mono text-foreground [overflow-wrap:anywhere]">
                                {b.locationCode ? `库位 ${b.locationCode}` : '整架通用'}
                              </span>
                            )}
                            {b.articleNumber && <span className="min-w-0 [overflow-wrap:anywhere]">货号 {b.articleNumber}</span>}
                          </div>
                        </div>

                        {canWrite && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            {!b.isPrimary && (
                              <button
                                type="button"
                                disabled={writePaused}
                                aria-busy={action?.kind === 'primary' && action.item?.id === b.id}
                                onClick={() => handleSetPrimary(b)}
                                className="inline-flex min-h-11 items-center rounded-md border border-primary/30 bg-primary/10 px-2.5 text-xs font-medium text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                {action?.kind === 'primary' && action.item?.id === b.id ? '设置中…' : '设为主位'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={writePaused}
                              aria-label={`解除 ${b.productName || b.productCode} 绑定`}
                              onClick={() => confirmRemoval(b)}
                              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border border-destructive/30 bg-destructive/10 text-destructive-ink disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
                    <span key={b.id} className="rounded-label border border-border bg-muted/40 px-2 py-1 text-xs text-foreground">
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
            onScan={locate}
            placeholder="扫货架码或库位码"
            disabled={busy}
            busy={busy}
          />
        </PdaBottomBar>
      ) : canWrite ? (
        <PdaBottomBar>
          {review ? (
            <div role="alert" className="flex items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2">
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-semibold text-warning-ink">{review}</p>
                <p className="text-xs text-foreground">核对清单后再继续扫码</p>
              </div>
              <Button type="button" size="pda" className="shrink-0" disabled={busy} onClick={refreshTarget}>
                {refreshing ? '核对中…' : '核对绑定'}
              </Button>
            </div>
          ) : (
            <PdaScanner
              onScan={handleScanProduct}
              placeholder="扫商品条码或箱码"
              disabled={writePaused}
              disabledReason={refreshing ? '正在刷新绑定清单' : '正在更新绑定，扫码已暂停'}
              busy={action?.kind === 'bind'}
            />
          )}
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
          description={pendingUnbind.isPrimary ? '解绑后，最早可用的备选位置将递补。' : '解绑后，实物库存不变。'}
          onDismiss={() => confirmRemoval(null)}
          footer={
            <div className="grid grid-cols-2 gap-2.5">
              <Button
                type="button"
                variant="outline"
                size="pda"
                disabled={busy}
                onClick={() => confirmRemoval(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="pda"
                disabled={busy}
                onClick={handleConfirmUnbind}
              >
                {busy ? '解绑中…' : '确认解绑'}
              </Button>
            </div>
          }
        >
          <div className="space-y-2 [overflow-wrap:anywhere]">
            <PdaProductIdentity code={pendingUnbind.productCode} name={pendingUnbind.productName} view="detail" />
            {(pendingUnbind.spec || pendingUnbind.color) && (
              <p className="text-sm text-muted-foreground">{[pendingUnbind.spec, pendingUnbind.color].filter(Boolean).join(' · ')}</p>
            )}
            <p className="text-sm font-medium">
              {target?.warehouseName || '当前仓'} · 货架 {pendingUnbind.rackCode}
              {pendingUnbind.locationCode ? ' · 库位 ' + pendingUnbind.locationCode : ' · 整架通用'}
            </p>
          </div>
        </PdaDialog>
      )}
    </div>
  )
}
