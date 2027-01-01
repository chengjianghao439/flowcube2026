import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowRight,
  Layers,
  PackageCheck,
  PackageOpen,
  PackagePlus,
  ScanBarcode,
  Scissors,
  type LucideIcon,
} from 'lucide-react'
import { usePendingConfirmContainers } from '@/hooks/usePendingConfirmContainers'
import { getLooseBoxReplenishAlertsApi } from '@/hooks/usePlasticBoxes'
import { qty as formatQty } from '@/lib/format'
import { usePendingRequests } from '@/hooks/usePendingRequests'
import { usePlasticResetNotice } from '@/hooks/usePlasticResetNotice'
import { plasticReadContext, plasticRequestConfig, usePlasticReadContext } from '@/hooks/usePdaPlasticReadGuard'
import { usePdaSplitRecovery } from '@/hooks/usePdaSplitRecovery'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import PdaPendingConfirmPanel from './PdaPendingConfirmPanel'
import KeepAliveSection from '@/components/shared/KeepAliveSection'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import PdaFillPage from '@/pages/pda/fill'
import PdaSplitPage from '@/pages/pda/split'
import PdaMergeCasesPage from '@/pages/pda/merge-cases'

export type ContainerOpsScope = 'whole-case' | 'loose-box'
type Action = 'cases' | 'merge' | 'fill' | 'repack' | 'split' | 'confirm' | 'replenish'
interface WorkState { hasInput: boolean; pending: boolean }

interface ActionChoice {
  action: Action
  label: string
  hint: string
  icon: LucideIcon
  iconTone: string
}

const WHOLE_CASE_CHOICES: readonly ActionChoice[] = [
  {
    action: 'cases',
    label: '整件拆成多小箱',
    hint: '大箱拆成小箱，余量另出新码',
    icon: Scissors,
    iconTone: 'bg-primary/10 text-primary',
  },
  {
    action: 'merge',
    label: '多箱合并整件',
    hint: '仅限同仓、同商品的整件条码',
    icon: Layers,
    iconTone: 'bg-primary/10 text-primary',
  },
]

const LOOSE_BOX_CHOICES: readonly ActionChoice[] = [
  {
    action: 'fill',
    label: '整件放入盒',
    hint: '全部放入已有盒，原整件码失效',
    icon: PackagePlus,
    iconTone: 'bg-info/10 text-info-ink',
  },
  {
    action: 'repack',
    label: '盒还原整件',
    hint: '按箱取出，打印新码后复扫',
    icon: PackageCheck,
    iconTone: 'bg-success/10 text-success-ink',
  },
  {
    action: 'split',
    label: '整件拆出散件盒',
    hint: '部分装入新盒，余量重新打标，旧码失效',
    icon: PackageOpen,
    iconTone: 'bg-warning/10 text-warning-ink',
  },
]

export default function PdaContainerOpsShell({ scope }: { scope: ContainerOpsScope }) {
  const context = usePlasticReadContext()
  const reset = usePlasticResetNotice(context)
  // 瞬时改址后回到原服，可回到原动作核对未决请求。任何旧扫码状态仍按代次销毁。
  return <ActionSelection key={plasticReadContext(false)} context={context} scope={scope} {...reset} />
}

type WorkspaceProps = ReturnType<typeof usePlasticResetNotice> & {
  scope: ContainerOpsScope
  context: string
}

function ActionSelection(props: WorkspaceProps) {
  const [searchParams, setSearchParams] = useSearchParams()
  const [selected, setSelected] = useState<Action | null>(() => (
    searchParams.get('action') === 'confirm' ? 'confirm' : null
  ))
  useEffect(() => {
    if (searchParams.get('action') === 'confirm') {
      setSelected('confirm')
      setSearchParams(prev => {
        const next = new URLSearchParams(prev)
        next.delete('action')
        return next
      }, { replace: true })
    }
  }, [searchParams, setSearchParams])
  return <ContainerOpsWorkspace key={props.context} {...props} selected={selected} setSelected={setSelected} />
}

function ContainerOpsWorkspace({ scope, context, selected, setSelected, notice, onDraft }: WorkspaceProps & {
  selected: Action | null
  setSelected: (action: Action | null) => void
}) {
  const isWholeCase = scope === 'whole-case'
  const pageTitle = isWholeCase ? '整件拆合' : '散件盒'
  const pageSubtitle = isWholeCase
    ? '拆合后旧码失效，新码须打印并逐一扫码确认。'
    : '先分清已有盒和新盒。新码须打印并扫码确认。'
  const choices = isWholeCase ? WHOLE_CASE_CHOICES : LOOSE_BOX_CHOICES

  const navigate = useNavigate()
  const { flash, warn } = usePdaFeedback()
  const canSplit = usePdaWriteAccess(PERMISSIONS.INVENTORY_CONTAINER_SPLIT)

  const [states, setStates] = useState<Partial<Record<Action, WorkState>>>({})
  const splitRecovery = usePdaSplitRecovery({ active: false })
  const pending = usePendingConfirmContainers(context, selected === null || selected === 'confirm')
  const pendingConfirmTotal = pending.total
  const pendingInitialError = pending.initialError

  const replenishQuery = useQuery({
    queryKey: ['pda-loose-box-replenish-alerts', context],
    queryFn: ({ signal }) => getLooseBoxReplenishAlertsApi({ lowThreshold: 5 }, { ...plasticRequestConfig(), signal }),
    enabled: !isWholeCase && (selected === null || selected === 'replenish'),
    retry: false,
    staleTime: 30_000,
    refetchOnMount: 'always',
  })
  const replenishAlerts = replenishQuery.data?.items ?? []
  const replenishEmptyCount = replenishQuery.data?.emptyCount ?? 0
  const replenishLowCount = replenishQuery.data?.lowCount ?? 0

  const callbacks = useMemo(() => {
    const update = (action: Action) => (next: WorkState) =>
      setStates(previous =>
        previous[action]?.hasInput === next.hasInput && previous[action]?.pending === next.pending
          ? previous
          : { ...previous, [action]: next },
      )
    return {
      cases: update('cases'),
      merge: update('merge'),
      fill: update('fill'),
      repack: update('repack'),
      split: update('split'),
    }
  }, [])

  const { records } = usePendingRequests()
  const pendingActions = new Set<Action>(choices.filter(c => states[c.action]?.pending).map(c => c.action))
  if (!isWholeCase && splitRecovery.blocked) pendingActions.add('split')
  for (const record of records) {
    if (record.unverifiedOwner) continue
    if (!isWholeCase) {
      const original = /^plastic_box\.(fill|repack)\.([1-9]\d*)$/.exec(record.action)
      if (original && Number(original[2]) === record.metadata?.boxId) pendingActions.add(original[1] as 'fill' | 'repack')
    } else {
      const casesRec = /^inventory\.container\.split-cases\.([1-9]\d*)$/.exec(record.action)
      if (casesRec && Number(casesRec[1]) === record.metadata?.containerId) pendingActions.add('cases')
      const mergeRec = /^inventory\.container\.merge-cases\.([1-9]\d*)$/.exec(record.action)
      if (mergeRec && Number(mergeRec[1]) === record.metadata?.containerId) pendingActions.add('merge')
    }
  }
  const hasDraft = pendingActions.size > 0 || choices.some(c => states[c.action]?.hasInput)
  const hasUnsubmittedInput = choices.some(c => states[c.action]?.hasInput && !states[c.action]?.pending)

  useEffect(() => { onDraft(hasUnsubmittedInput) }, [hasUnsubmittedInput, onDraft])

  useEffect(() => {
    const onHardwareBack = (event: Event) => {
      if (selected !== null) {
        event.preventDefault()
        setSelected(null)
        return
      }
      if (hasUnsubmittedInput) {
        event.preventDefault()
        warn('还有未提交的输入，请先进入原动作完成或取消后再返回工作台')
      }
    }
    window.addEventListener('pda:hardware-back', onHardwareBack)
    return () => window.removeEventListener('pda:hardware-back', onHardwareBack)
  }, [selected, setSelected, hasUnsubmittedInput, warn])

  const showReadOnlyEmpty = !canSplit
    && !pending.loading
    && (isWholeCase || !replenishQuery.isLoading)
    && !pendingInitialError
    && (isWholeCase || !replenishQuery.isError)
    && pendingConfirmTotal === 0
    && (isWholeCase || replenishAlerts.length === 0)

  return (
    <div className="flex min-h-screen flex-1 flex-col bg-background">
      <KeepAliveSection active={selected === null} className="flex flex-1 flex-col">
        <PdaHeader
          title={pageTitle}
          onBack={() => {
            if (hasUnsubmittedInput) {
              warn('还有未提交的输入，请先进入原动作完成或取消后再返回工作台')
              return
            }
            navigate('/pda')
          }}
        />
        <PdaFlash flash={flash ?? notice} />
        <div className="mx-auto w-full max-w-md space-y-4 px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))]">
          {!canSplit && (
            <div role="status" className="rounded-2xl border border-border bg-muted/40 px-3.5 py-2.5 text-xs leading-5 text-muted-foreground">
              {isWholeCase
                ? '当前账号仅具本仓只读查看权限，可查看待确认新条码，无法发起拆箱、合箱或扫码确认。'
                : '当前账号仅具本仓只读查看权限，可查看待确认新条码与待补散件盒提醒，无法发起放货、还原或扫码确认。'}
            </div>
          )}

          {pendingInitialError && (
            <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 text-xs text-destructive-ink">
              <div className="min-w-0 space-y-0.5">
                <p className="font-semibold">{pending.issue?.message || '待确认新条码加载失败'}</p>
              </div>
              <Button type="button" size="pda" variant="outline" disabled={pending.fetching} onClick={() => { void pending.refresh() }}>
                重试
              </Button>
            </div>
          )}

          {!pendingInitialError && pendingConfirmTotal > 0 && (
            <button
              type="button"
              onClick={() => setSelected('confirm')}
              className="flex w-full items-center justify-between gap-3 rounded-2xl border border-warning/45 bg-warning/10 px-3.5 py-3 text-left transition-all hover:border-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-warning/20 text-warning-ink">
                  <ScanBarcode className="h-5 w-5" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-warning-ink">
                    {pending.refreshError ? '待确认新条码需要刷新' : pending.limited
                      ? '有 200 个或更多拆合新条码待确认'
                      : `有 ${pendingConfirmTotal} 个拆合新条码待扫码确认`}
                  </p>
                  <p className="text-xs text-warning-ink">
                    未确认前不可拣货，查看待确认条码
                  </p>
                </div>
              </div>
              <ArrowRight className="h-4 w-4 shrink-0 text-warning-ink" aria-hidden="true" />
            </button>
          )}

          {!isWholeCase && replenishQuery.isError && (
            <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 text-xs text-destructive-ink">
              <div className="min-w-0 space-y-0.5">
                <p className="font-semibold">待补散件盒提醒加载失败</p>
                <p className="text-destructive-ink/80">暂无法确认散件盒水位，请重试</p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button type="button" size="sm" variant="outline" onClick={() => { void replenishQuery.refetch() }}>
                  重试
                </Button>
              </div>
            </div>
          )}

          {!isWholeCase && !replenishQuery.isError && replenishAlerts.length > 0 && (
            <button
              type="button"
              onClick={() => setSelected('replenish')}
              className="flex w-full items-center justify-between gap-3 rounded-2xl border border-primary/35 bg-primary/5 px-3.5 py-3 text-left transition-all hover:border-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                  <AlertTriangle className="h-5 w-5" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground">
                    待补散件盒提醒（{replenishAlerts.length} 项）
                  </p>
                  <p className="text-xs text-muted-foreground">
                    空盒 {replenishEmptyCount} · 低水位 {replenishLowCount} · 同仓有整件可直接补盒
                  </p>
                </div>
              </div>
              <ArrowRight className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            </button>
          )}

          {hasDraft && (
            <p className="rounded-2xl border border-warning/35 bg-warning/10 px-3.5 py-3 text-xs leading-5 text-warning-ink">
              原动作的输入和待确认记录已保留，请点原动作继续；有结果待确认时先核对原提交，再切换其他动作。
              {hasUnsubmittedInput
                ? '返回工作台前请先完成或取消尚未提交的输入。'
                : '原请求已保存，可返回工作台进行其他仓库作业，再从原动作继续核对。'}
            </p>
          )}

          {showReadOnlyEmpty && (
            <p className="rounded-2xl border border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
              {isWholeCase
                ? '当前仓库暂无待确认新条码。'
                : '当前仓库暂无待确认新条码与待补散件盒提醒。'}
            </p>
          )}

          {canSplit && (
            <section aria-label={pageTitle} className="space-y-3">
              <p className="px-0.5 text-xs text-muted-foreground">{pageSubtitle}</p>
              <div className="space-y-2.5">
                {choices.map(c => {
                  const Icon = c.icon
                  const hasWork = Boolean(states[c.action]?.hasInput || pendingActions.has(c.action))
                  const isDisabled = pendingActions.size > 0 && !pendingActions.has(c.action)
                  return (
                    <button
                      type="button"
                      key={c.action}
                      disabled={isDisabled}
                      onClick={() => setSelected(c.action)}
                      className={`group flex w-full items-start gap-3 rounded-2xl border bg-card p-3.5 text-left transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45 ${
                        hasWork
                          ? 'border-warning/50 ring-1 ring-warning/20'
                          : 'border-border hover:border-primary/40 active:scale-[0.99]'
                      }`}
                    >
                      <div className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${c.iconTone}`} aria-hidden="true">
                        <Icon className="h-5 w-5" />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-foreground">{c.label}</span>
                          <span className="inline-flex shrink-0 items-center gap-0.5 text-xs font-semibold text-primary">
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </span>
                        </div>
                        <p className="text-xs leading-5 text-muted-foreground">{c.hint}</p>
                        {hasWork && (
                          <p className="text-xs font-semibold text-warning-ink">原输入已保留 · 点此继续</p>
                        )}
                      </div>
                    </button>
                  )
                })}
              </div>
            </section>
          )}
        </div>
      </KeepAliveSection>

      {selected !== null && notice && <PdaFlash flash={notice} inline className="mx-4 mt-2" />}
      {canSplit && isWholeCase && (
        <>
          <KeepAliveSection active={selected === 'cases'} className="flex flex-1 flex-col">
            <PdaSplitPage fixedMode="cases" active={selected === 'cases'} onBack={() => setSelected(null)} onWorkStateChange={callbacks.cases} />
          </KeepAliveSection>
          <KeepAliveSection active={selected === 'merge'} className="flex flex-1 flex-col">
            <PdaMergeCasesPage active={selected === 'merge'} onBack={() => setSelected(null)} onWorkStateChange={callbacks.merge} />
          </KeepAliveSection>
        </>
      )}

      {canSplit && !isWholeCase && (
        <>
          <KeepAliveSection active={selected === 'fill'} className="flex flex-1 flex-col">
            <PdaFillPage active={selected === 'fill'} onBack={() => setSelected(null)} onWorkStateChange={callbacks.fill} />
          </KeepAliveSection>
          <KeepAliveSection active={selected === 'repack'} className="flex flex-1 flex-col">
            <PdaSplitPage fixedMode="repack" active={selected === 'repack'} onBack={() => setSelected(null)} onWorkStateChange={callbacks.repack} />
          </KeepAliveSection>
          <KeepAliveSection active={selected === 'split'} className="flex flex-1 flex-col">
            <PdaSplitPage fixedMode="split" active={selected === 'split'} onBack={() => setSelected(null)} onWorkStateChange={callbacks.split} />
          </KeepAliveSection>
        </>
      )}

      <KeepAliveSection active={selected === 'confirm'} className="flex flex-1 flex-col">
        <PdaPendingConfirmPanel pending={pending} active={selected === 'confirm'} canSplit={canSplit} onBack={() => setSelected(null)} />
      </KeepAliveSection>

      {!isWholeCase && (
        <KeepAliveSection active={selected === 'replenish'} className="flex flex-1 flex-col">
          <div className="flex min-h-screen flex-1 flex-col bg-background">
            <PdaHeader
              title="待补散件盒清单"
              subtitle={replenishAlerts.length > 0 ? `空盒 ${replenishEmptyCount} · 低水位 ${replenishLowCount}` : undefined}
              onBack={() => setSelected(null)}
              right={<PdaRefreshButton loading={replenishQuery.isFetching} onRefresh={() => { void replenishQuery.refetch() }} />}
            />
            <div className="mx-auto w-full max-w-md flex-1 overflow-y-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
              <p className="text-xs leading-5 text-muted-foreground">
                以下商品当前仓库有可用整件库存，但散件盒已空或余量 ≤ {replenishQuery.data?.lowThreshold ?? 5}（当前默认低水位阈值），建议提前补货以减少拣零等待。
              </p>
              {replenishQuery.isLoading ? (
                <PdaListSkeleton />
              ) : replenishQuery.isError ? (
                <PdaQueryError onRetry={() => { void replenishQuery.refetch() }} />
              ) : replenishAlerts.length === 0 ? (
                <p className="rounded-2xl border border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
                  当前仓库暂无需要补货的低水位或空散件盒。
                </p>
              ) : (
                replenishAlerts.map((item) => {
                  const isEmpty = item.alertType === 'empty_box'
                  const boxList = [...item.emptyBoxes, ...item.activeLooseBoxes]
                  return (
                    <div
                      key={`${item.warehouseId}-${item.productId}`}
                      className={`rounded-2xl border bg-card p-3.5 space-y-2.5 ${
                        isEmpty ? 'border-destructive/35' : 'border-warning/40'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <PdaProductIdentity
                            code={item.productCode}
                            name={item.productName}
                            view="detail"
                          />
                          {[item.articleNumber, item.spec, item.color].filter(Boolean).length > 0 && (
                            <p className="mt-0.5 text-xs text-muted-foreground">
                              {[item.articleNumber, item.spec, item.color].filter(Boolean).join(' · ')}
                            </p>
                          )}
                        </div>
                        <SoftStatusLabel
                          label={isEmpty ? '空盒待补' : `余 ${formatQty(item.looseBoxQty)}${item.unit}`}
                          tone={isEmpty ? 'danger' : 'warning'}
                        />
                      </div>
                      <div className="rounded-xl bg-muted/40 px-3 py-2 text-xs space-y-1">
                        <p className="text-muted-foreground">
                          可用整件：<span className="font-semibold text-foreground tabular-nums">{item.wholeCaseCount} 箱（共 {formatQty(item.wholeCaseTotalQty)}{item.unit}）</span>
                          {item.wholeCaseLocations.length > 0 && (
                            <span> · 库位 <span className="font-mono text-foreground">{item.wholeCaseLocations.join('、')}</span></span>
                          )}
                        </p>
                        <p className="text-muted-foreground">
                          散件盒：<span className="font-mono text-foreground">
                            {boxList.map((b) => `${b.barcode}${b.locationCode ? `(${b.locationCode})` : ''}`).join('、')}
                          </span>
                        </p>
                      </div>
                      {canSplit && (
                        <div className="grid grid-cols-2 gap-2">
                          <Button
                            type="button"
                            size="sm"
                            className="min-h-11 text-xs"
                            disabled={pendingActions.size > 0 && !pendingActions.has('fill')}
                            onClick={() => setSelected('fill')}
                          >
                            整件放入盒
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 text-xs"
                            disabled={pendingActions.size > 0 && !pendingActions.has('split')}
                            onClick={() => setSelected('split')}
                          >
                            整件拆出散件盒
                          </Button>
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          </div>
        </KeepAliveSection>
      )}
    </div>
  )
}
