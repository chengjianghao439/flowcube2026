/**
 * PDA 待确认操作统一恢复页
 * 路由：/pda/pending-requests
 *
 * 集中展示当前操作员在本机尚未确认结果的关键操作记录（含拆分待确认记录），
 * 提供「前往原页面」、「查询原结果」与（仅对归属不明的历史记录）「清除历史记录」入口。
 * 查询与清除严格复用 useCriticalPdaAction 的同源身份、固定配置、指纹与单据归属校验。
 */
import { useState, useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { CircleCheck } from 'lucide-react'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { isLegacyStockcheck, legacyStockcheckCode, usePendingRequests, type PendingRequestRecord } from '@/hooks/usePendingRequests'
import { usePdaSplitRecovery } from '@/hooks/usePdaSplitRecovery'
import {
  assertReceiptIdentity,
  bodyFingerprint,
  requestIdentity,
  sameBoundWarehouse,
  sameReceiptDevice,
} from '@/hooks/useCriticalPdaAction'
import {
  captureInboundEditOwner,
  inboundEditConfig,
  inboundEditOwnerCurrent,
} from '@/hooks/useInboundTaskEditRecovery'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { getOperationRequestStatusApi, type OperationRequestStatus } from '@/api/operation-requests'
import { getDeviceBindingGeneration, getDeviceBindingSnapshot, getDeviceCredential, getDeviceSession, subscribeDeviceBinding } from '@/lib/pdaDeviceBinding'
import { matchingCompactTerminal } from '@/lib/criticalTerminalStorage'
import { isPackManagedAction, packageReceiptNotice, resolvePackPendingSpec } from '@/lib/pdaPackRecovery'
import { criticalTerminalKey } from '@/lib/pendingRequestStorage'
import { useAuthStore } from '@/store/authStore'
import { useOwnedPdaKitQueries } from '@/hooks/useOwnedPdaKitQueries'
import { reloadSplitRecovery, splitEndpoint } from '@/lib/pdaSplitRecovery'
import { notifyKitQueryChange } from '@/lib/kitOperationRecovery'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { formatPdaActionError } from '@/utils/displayFormatters'
import { assertInitFailure, isInitAction, readInitWork } from '@/lib/pdaStockInitRecovery'
import { outboundTarget, readOutboundBody } from '@/lib/pdaMiscOutboundRecovery'
import { assertShortageFailure, isShortageAction, readShortageBody } from '@/lib/pdaShortageRecovery'

function resolveTargetRoute(record: PendingRequestRecord): string | null {
  const action = record.action
  if (isShortageAction(action)) {
    const original = readShortageBody(record)
    if (!original) return null
    return original.fromSku ? `/pda/picking/sku/${original.productId}` : `/pda/task/${original.taskId}`
  }
  if (isInitAction(action)) return readInitWork(record) ? '/pda/stock-init' : null
  if (outboundTarget(action)) return '/pda/misc-outbound'
  const taskId = Number(record.metadata?.taskId ?? 0)
  const checkId = Number(record.metadata?.checkId ?? 0)

  const mInbound = /^inbound\.receive\.(\d+)$/.exec(action)
  if (mInbound) return `/pda/receive/${mInbound[1]}`
  const mPutaway = /^inbound\.putaway\.(\d+)$/.exec(action)
  if (mPutaway) return `/pda/putaway/${mPutaway[1]}`
  if (action.startsWith('inbound.putaway')) return taskId > 0 ? `/pda/putaway/${taskId}` : '/pda/putaway'

  const mPick = /^warehouse\.(?:pick-scan|pick|ready)\.(\d+)$/.exec(action)
  if (mPick) return `/pda/task/${mPick[1]}`
  if (action === 'warehouse.ready') return taskId > 0 ? `/pda/task/${taskId}` : '/pda/picking'

  const mCheck = /^warehouse\.check-scan\.(\d+)$/.exec(action)
  if (mCheck) return `/pda/sort?mode=check&taskId=${mCheck[1]}`

  if (action === 'warehouse.sort' || action === 'warehouse.sort-done') {
    return '/pda/sort'
  }
  if (action.startsWith('package.') || action.startsWith('warehouse.pack-done')) {
    return taskId > 0 ? `/pda/pack/${taskId}` : '/pda/pack'
  }
  if (action.startsWith('warehouse.ship')) return '/pda/ship'

  const mStock = /^stockcheck\.(?:scan|loc-scan)\.(\d+)$/.exec(action)
  if (mStock) return `/pda/stockcheck/${mStock[1]}`
  if (checkId > 0) return `/pda/stockcheck/${checkId}`

  const mTransOut = /^transfer\.scanOut\.(\d+)$/.exec(action)
  if (mTransOut) return `/pda/transfer-out/${mTransOut[1]}`
  const mTransIn = /^transfer\.scanIn\.(\d+)$/.exec(action)
  if (mTransIn) return `/pda/transfer-in/${mTransIn[1]}`

  const mRetRec = /^return\.(?:receive|check)\.(\d+)$/.exec(action)
  if (mRetRec) return `/pda/sale-return/${mRetRec[1]}/receive`
  const mRetPut = /^return\.putaway\.(\d+)$/.exec(action)
  if (mRetPut) return `/pda/sale-return/${mRetPut[1]}/putaway`

  const mAdj = /^warehouse\.adjustment-(?:void|return)\.(\d+)$/.exec(action)
  if (mAdj) return `/pda/adjustments/${mAdj[1]}`

  const mCancel = /^(?:scan-log|warehouse)\.cancel-return(?:-box)?\.(\d+)$/.exec(action)
  if (mCancel) return `/pda/cancel-return/${mCancel[1]}`

  if (action === 'inventory.batch-move' || action.startsWith('inventory.batch-move.')) return '/pda/move'
  if (action.startsWith('inventory.container.split-cases') || action.startsWith('inventory.container.merge-cases')) return '/pda/case-ops'
  if (action.startsWith('plastic_box.') || action.startsWith('inventory.container.')) return '/pda/plastic-box'
  return null
}

function legacyBaseAction(action: string): string | null {
  if (/^warehouse\.pick-scan\.\d+$/.test(action)) return 'scan-log.pick'
  if (/^warehouse\.ready\.\d+$/.test(action)) return 'warehouse.ready-to-ship'
  if (/^warehouse\.check-scan\.\d+$/.test(action)) return 'scan-log.check'
  if (action === 'warehouse.ship.confirm') return 'warehouse.ship'
  if (/^package\.finish\.\d+$/.test(action)) return 'package.finish'
  if (/^package\.print\.(?:\d+|none)$/.test(action)) return 'package.print-label'
  if (/^warehouse\.pack-done\.(?:\d+|none)$/.test(action)) return 'warehouse.pack-done'
  const mCancel = /^warehouse\.(cancel-return(?:-box)?)\.(\d+)$/.exec(action)
  if (mCancel) return `scan-log.${mCancel[1]}.${mCancel[2]}`
  return null
}

// 导出纯函数供单元测试直接验证待核对查询规格推导，避免测试复制生产逻辑；热更新退化为该页重挂载无副作用。
// eslint-disable-next-line react-refresh/only-export-components
export function resolveQuerySpec(record: PendingRequestRecord): {
  queryAction: string
  expectedPackageId?: number
  expectedTaskId?: number
  blockedMessage?: string
} {
  if (isShortageAction(record.action)) {
    return readShortageBody(record)
      ? { queryAction: record.action }
      : { queryAction: '', blockedMessage: '原报缺记录缺少明细，请保留记录并核对' }
  }
  if (isInitAction(record.action)) {
    return readInitWork(record)
      ? { queryAction: record.action }
      : { queryAction: '', blockedMessage: '原期初记录缺少批次、明细或作业仓，请保留记录核对' }
  }
  if (outboundTarget(record.action)) {
    return readOutboundBody(record)
      ? { queryAction: record.action }
      : { queryAction: '', blockedMessage: '原出库记录缺少定位信息，请保留记录并核对' }
  }
  const mAdj = /^warehouse\.adjustment-(void|return)\.(\d+)$/.exec(record.action)
  if (mAdj) {
    const id = Number(mAdj[1] === 'return' ? record.metadata?.returnId : record.metadata?.voidId)
    if (record.unverifiedOwner || !Number.isInteger(id) || id <= 0) {
      return { queryAction: '', blockedMessage: '该改单记录缺少明细定位，请前往原页面人工核对' }
    }
    return { queryAction: record.action.replace(/\.\d+$/, `.${id}`) }
  }

  const packSpec = resolvePackPendingSpec(record)
  if (packSpec) return packSpec

  const base = record.requestAction || legacyBaseAction(record.action) || record.action

  if (/^return\.(?:receive|check|putaway)\.\d+$/.test(record.action)) {
    return { queryAction: record.action }
  }
  if (/^transfer\.scan(?:Out|In)\.\d+$/.test(record.requestAction ?? '')) {
    return { queryAction: record.requestAction! }
  }
  return { queryAction: base }
}

function assertExtraReceiptBinding(
  record: PendingRequestRecord,
  status: OperationRequestStatus,
  spec: ReturnType<typeof resolveQuerySpec>,
) {
  assertReceiptIdentity(record, status, 'lookup')
  if (spec.expectedPackageId != null) {
    if (status.resourceId != null && Number(status.resourceId) !== spec.expectedPackageId) {
      throw new Error('返回结果与原箱子不一致，请保留记录并核对')
    }
  } else if (spec.expectedTaskId != null && status.resourceId != null && Number(status.resourceId) !== spec.expectedTaskId) {
    throw new Error('返回结果与原任务不一致，请保留记录并核对')
  }
}

export default function PdaPendingRequestsPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { records, removePending, discardUnclaimed, discardLegacyStockcheck, storageError, refreshEmptyRead, isPendingCurrent } = usePendingRequests()
  useSyncExternalStore(subscribeDeviceBinding, getDeviceBindingSnapshot, getDeviceBindingSnapshot)
  const canViewCheck = usePdaWriteAccess(PERMISSIONS.STOCKCHECK_VIEW)
  const canUpdateCheck = usePdaWriteAccess(PERMISSIONS.STOCKCHECK_UPDATE)
  const canClearLegacyCheck = () => canViewCheck && canUpdateCheck && getDeviceCredential()?.deviceCode && getDeviceSession()?.warehouseId
  const hiddenCheck = (record: PendingRequestRecord) => record.action.startsWith('stockcheck.')
    && (!canViewCheck || !sameBoundWarehouse(record))
  const canPick = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_PICK)
  const hiddenShortage = (record: PendingRequestRecord) => isShortageAction(record.action)
    && (!canPick || !sameBoundWarehouse(record))
  const hiddenInit = (record: PendingRequestRecord) => isInitAction(record.action)
    && (!sameBoundWarehouse(record) || !readInitWork(record))
  const hiddenOutbound = (record: PendingRequestRecord) => !!outboundTarget(record.action) && !sameBoundWarehouse(record)
  const splitRecovery = usePdaSplitRecovery({ active: false })
  const splitRecords = splitRecovery.records.filter(r => r.endpoint === splitEndpoint())
  const { records: kitRecords, error: kitError } = useOwnedPdaKitQueries()
  const readErrors = [storageError && '作业', splitRecovery.error && '拆箱', kitError && '拣货退回'].filter(Boolean)
  const [checkedAt, setCheckedAt] = useState('')
  function refreshRecords() {
    refreshEmptyRead()
    const accountId = useAuthStore.getState().user?.id
    if (accountId != null) reloadSplitRecovery(accountId)
    notifyKitQueryChange()
    setCheckedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }))
    return qc.invalidateQueries()
  }
  const { flash, ok, err, warn } = usePdaFeedback()
  const networkStatus = useNetworkStatus()
  const [checkingKey, setCheckingKey] = useState<string | null>(null)

  const totalCount = records.length + splitRecords.length + kitRecords.length

  async function handleCheck(record: PendingRequestRecord) {
    if (checkingKey !== null || hiddenCheck(record) || hiddenInit(record) || hiddenOutbound(record) || hiddenShortage(record)) return
    if (networkStatus !== 'online') {
      warn('当前网络未恢复，请先等待网络恢复后再查询')
      return
    }
    const spec = resolveQuerySpec(record)
    if (spec.blockedMessage) {
      warn(spec.blockedMessage)
      return
    }
    const owner = captureInboundEditOwner()
    const bindingGen = getDeviceBindingGeneration()
    if (record.endpoint && (record.endpoint !== owner.baseURL || !sameReceiptDevice(record))) {
      err('服务器或设备已变化，请回原服务器和设备确认上次结果')
      return
    }
    if (isPendingCurrent && !isPendingCurrent(record)) {
      err('原请求记录已变化，请刷新后核对')
      return
    }
    const stockcheck = record.action.startsWith('stockcheck.')
    const resultLabel = stockcheck ? '盘点' : record.label
    const sameOwner = () => inboundEditOwnerCurrent(owner) && sameReceiptDevice(record)
      && (!stockcheck || (bindingGen === getDeviceBindingGeneration() && !hiddenCheck(record)))
      && (!(outboundTarget(record.action) || isInitAction(record.action)) || bindingGen === getDeviceBindingGeneration())
      && (!isShortageAction(record.action) || (bindingGen === getDeviceBindingGeneration() && !hiddenShortage(record)))
    const isStillCurrent = () => sameOwner() && (!isPendingCurrent || isPendingCurrent(record))

    setCheckingKey(record.requestKey)
    try {
      if (record.endpoint && owner.userId) {
        await matchingCompactTerminal(criticalTerminalKey(owner.userId, record.requestKey), record)
      }
      if (record.requestFingerprint && await bodyFingerprint(requestIdentity(record)) !== record.requestFingerprint) {
        throw new Error('原请求正文或单据定位已变化，请保留记录并人工核对')
      }
      if (!isStillCurrent()) return

      const config = { ...inboundEditConfig(owner), _pdaBindingGeneration: bindingGen }
      const status = await getOperationRequestStatusApi(record.requestKey, spec.queryAction, config)
      if (!isStillCurrent()) return

      assertExtraReceiptBinding(record, status, spec)
      if (status.status === 'success') {
        if (record.unverifiedOwner) discardUnclaimed(record.action, record.requestKey)
        const removed = await removePending(record.action, record.requestKey, 'success', status.data, record)
        if (!sameOwner()) return
        if (removed === false) {
          warn('原记录状态已变化，请刷新核对后再继续')
          return
        }
        await qc.invalidateQueries()
        if (!sameOwner()) return
        const notice = packageReceiptNotice(spec.queryAction, status.data)
        if (notice?.warning) warn(notice.text, 5000)
        else ok(notice?.text ?? `「${resultLabel}」已确认成功，无需重复操作`)
        return
      }
      if (status.status === 'failed') {
        if (isInitAction(record.action)) {
          await assertInitFailure(record, status, bodyFingerprint)
          if (!isStillCurrent()) return
        }
        const shortage = isShortageAction(record.action)
        if (shortage) {
          await assertShortageFailure(record, status, bodyFingerprint)
          if (!isStillCurrent()) return
        }
        if (record.unverifiedOwner) discardUnclaimed(record.action, record.requestKey)
        const removed = await removePending(record.action, record.requestKey, 'failed', undefined, record)
        if (!sameOwner()) return
        if (removed === false) {
          warn('原记录状态已变化，请刷新核对后再继续')
          return
        }
        if (shortage) {
          await qc.invalidateQueries()
          if (sameOwner()) warn(status.message || '报缺未登记，请核对最新余量')
        } else warn(`「${resultLabel}」确认未生效，可返回原页面重新提交`)
        return
      }
      if (status.status === 'pending') {
        warn(status.message || '系统仍在处理中，请稍后再查')
        return
      }
      warn('暂时查不到原记录，请前往原页面核对业务状态后再决定是否重扫')
    } catch (error: unknown) {
      if (sameOwner()) err(formatPdaActionError(error, '查询原结果失败，请稍后重试'))
    } finally {
      setCheckingKey(prev => (prev === record.requestKey ? null : prev))
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="待确认操作"
        subtitle={totalCount > 0 ? `共 ${totalCount} 条待确认` : undefined}
        onBack={() => navigate('/pda')}
        right={<PdaRefreshButton onRefresh={refreshRecords} />}
      />
      <PdaFlash flash={flash} />

      <div className="mx-auto w-full max-w-md flex-1 space-y-3 px-4 py-4">
        {readErrors.length > 0 && (
          <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-ink">
            <p>{readErrors.join('、')}记录读取不完整，请勿重复提交。</p>
            <p>请保留本机记录，刷新后核对原单和实物。仍无法读取时请联系管理员。</p>
          </div>
        )}

        {splitRecords.length > 0 && (
          <PdaCard className="border-warning/30 bg-warning/10 space-y-2">
            <p className="text-sm font-semibold text-warning-ink">
              整件拆分待确认（{splitRecords.length} 条）
            </p>
            <p className="text-xs text-warning-ink">
              存在尚未核对结果的拆分提交，请进入专用核对页确认。
            </p>
            <Button
              type="button"
              size="lg"
              className="min-h-11 w-full px-3"
              onClick={() => navigate('/pda/split-recovery')}
            >
              前往拆分结果核对
            </Button>
          </PdaCard>
        )}

        {kitRecords.map(rec => (
          <PdaCard key={`kit:${rec.requestKey}`} className="border-warning/30 bg-warning/10 space-y-2">
            <p className="text-sm font-semibold text-warning-ink">
              {rec.kind === 'cancel-return-box' ? '拣货退回拆箱待确认' : '拣货退回归还待确认'}（任务 #{rec.resourceId}）
            </p>
            <p className="text-xs text-warning-ink">
              记录号：{rec.requestKey.slice(-12)} · 请进入原退回页面核对结果。
            </p>
            {rec.resourceId && (
              <Button
                type="button"
                size="lg"
                className="min-h-11 w-full px-3"
                onClick={() => navigate(`/pda/cancel-return/${rec.resourceId}`)}
              >
                前往原页面核对
              </Button>
            )}
          </PdaCard>
        ))}

        {checkedAt && !readErrors.length && (
          <p role="status" className="text-xs text-muted-foreground">{checkedAt} 已刷新本机列表，业务结果请逐条核对。</p>
        )}
        {totalCount === 0 && !readErrors.length ? (
          <PdaEmptyCard
            icon={<CircleCheck className="h-12 w-12 text-success-ink" />}
            title="当前没有待确认操作"
            description="如对本机操作结果有疑问，请先核对原单。"
            actionText="返回工作台"
            onAction={() => navigate('/pda')}
          />
        ) : (
          records.map(record => {
            if (hiddenShortage(record)) {
              return <PdaCard key={record.requestKey} className="text-sm text-muted-foreground">报缺结果待确认，请在原设备和原仓库使用有拣货权限的账号核对。</PdaCard>
            }
            if (hiddenInit(record)) {
              return <PdaCard key={record.requestKey} className="text-sm text-muted-foreground">期初结果待确认，请在原设备和原仓库核对。</PdaCard>
            }
            if (hiddenOutbound(record)) {
              return <PdaCard key={record.requestKey} className="text-sm text-muted-foreground">出库结果待确认，请在原设备和原仓库核对。</PdaCard>
            }
            if (isPackManagedAction(record) && !sameReceiptDevice(record)) {
              return (
                <PdaCard key={`hidden-pack:${record.action}:${record.requestKey}`} className="text-sm text-muted-foreground">
                  打包结果待确认，请在原设备和原仓库核对。
                </PdaCard>
              )
            }
            if (hiddenCheck(record)) {
              if (isLegacyStockcheck(record) && canClearLegacyCheck()) {
                return (
                  <PdaCard key={`legacy:${record.unverifiedOwner}:${record.action}:${record.requestKey}`} className="space-y-2.5">
                    <p className="text-sm font-semibold">历史{record.action.startsWith('stockcheck.loc-scan.') ? '库位' : '商品'}盘点 · 核对码 {legacyStockcheckCode(record)}</p>
                    <p className="text-xs text-muted-foreground">旧版记录缺少作业归属，请先人工核对。仅在确认未生效后清除这条本机记录。</p>
                    <Button
                      type="button"
                      variant="outline"
                      size="lg"
                      className="min-h-11 w-full px-3 text-destructive-ink"
                      disabled={checkingKey !== null}
                      onClick={() => {
                        if (canClearLegacyCheck() && discardLegacyStockcheck(record)) ok('已清除该条历史记录')
                        else warn('未能清除记录，请刷新后重新核对')
                      }}
                    >
                      结果未生效，清除历史记录
                    </Button>
                  </PdaCard>
                )
              }
              return (
                <PdaCard key={`hidden:${record.unverifiedOwner}:${record.action}:${record.requestKey}`} className="text-sm text-muted-foreground">
                  盘点结果待确认，请在原设备和原仓库核对。
                </PdaCard>
              )
            }
            const targetRoute = resolveTargetRoute(record)
            const busy = checkingKey === record.requestKey
            return (
              <PdaCard key={`${record.action}:${record.requestKey}`} className="space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-foreground">{record.label}</p>
                    <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                      记录号：{record.requestKey.slice(-12)}
                    </p>
                    {record.createdAt && (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        提交时间：{formatDisplayDateTime(new Date(record.createdAt))}
                      </p>
                    )}
                  </div>
                  {record.unverifiedOwner && (
                    <SoftStatusLabel label="历史记录" tone="warning" className="shrink-0" />
                  )}
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="lg"
                    className="min-h-11 flex-1 px-3"
                    disabled={checkingKey !== null || networkStatus !== 'online'}
                    onClick={() => void handleCheck(record)}
                  >
                    {busy ? '查询中…' : '查询原结果'}
                  </Button>
                  {targetRoute && (
                    <Button
                      type="button"
                      variant="outline"
                      size="lg"
                      className="min-h-11 flex-1 px-3"
                      onClick={() => navigate(targetRoute)}
                    >
                      前往原页面
                    </Button>
                  )}
                  {record.unverifiedOwner && (
                    <Button
                      type="button"
                      variant="outline"
                      size="lg"
                      className="min-h-11 w-full px-3 text-destructive-ink"
                      disabled={busy}
                      onClick={() => {
                        discardUnclaimed(record.action, record.requestKey)
                        void removePending(record.action, record.requestKey)
                        ok('已清除该条历史记录')
                      }}
                    >
                      结果未生效，清除历史记录
                    </Button>
                  )}
                </div>
              </PdaCard>
            )
          })
        )}
      </div>
    </div>
  )
}
