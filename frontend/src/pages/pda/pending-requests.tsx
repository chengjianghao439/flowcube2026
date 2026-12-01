/**
 * PDA 待确认操作统一恢复页
 * 路由：/pda/pending-requests
 *
 * 集中展示当前操作员在本机尚未确认结果的关键操作记录，提供「回到原页面」、
 * 「查询原结果」和（仅对归属不明的历史记录）「清除历史记录」入口，避免操作员
 * 离开原页面后看不到顶部黄色横幅对应的待确认条目。
 */
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { CircleCheck } from 'lucide-react'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { usePendingRequests, type PendingRequestRecord } from '@/hooks/usePendingRequests'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { getOperationRequestStatusApi } from '@/api/operation-requests'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { formatPdaActionError } from '@/utils/displayFormatters'

function resolveTargetRoute(record: PendingRequestRecord): string | null {
  const action = record.action
  const taskId = Number(record.metadata?.taskId ?? 0)
  const checkId = Number(record.metadata?.checkId ?? 0)

  const mInbound = /^inbound\.receive\.(\d+)$/.exec(action)
  if (mInbound) return `/pda/receive/${mInbound[1]}`
  if (action.startsWith('inbound.putaway')) return taskId > 0 ? `/pda/putaway/${taskId}` : '/pda/putaway'

  const mPick = /^warehouse\.(?:pick|ready)\.(\d+)$/.exec(action)
  if (mPick) return `/pda/task/${mPick[1]}`

  const mCheck = /^warehouse\.check-scan\.(\d+)$/.exec(action)
  if (mCheck) return `/pda/check/${mCheck[1]}`

  if (action === 'warehouse.sort-done') return '/pda/sort'
  if (action.startsWith('package.') || action.startsWith('warehouse.pack-done')) {
    return taskId > 0 ? `/pda/pack/${taskId}` : '/pda/pack'
  }
  if (action.startsWith('warehouse.ship')) return '/pda/ship'

  const mStock = /^stockcheck\.scan\.(\d+)$/.exec(action)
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

  const mCancel = /^scan-log\.cancel-return(?:-box)?\.(\d+)$/.exec(action)
  if (mCancel) return `/pda/cancel-return/${mCancel[1]}`

  if (action.startsWith('plastic_box.')) return '/pda/plastic-box'
  return null
}

function queryActionFor(record: PendingRequestRecord): string {
  const mAdj = /^warehouse\.adjustment-(void|return)\.(\d+)$/.exec(record.action)
  if (mAdj) {
    const id = Number(mAdj[1] === 'return' ? record.metadata?.returnId : record.metadata?.voidId)
    if (Number.isInteger(id) && id > 0) return record.action.replace(/\.\d+$/, `.${id}`)
  }
  if (/^return\.(?:receive|check|putaway)\.\d+$/.test(record.action)) return record.action
  if (/^transfer\.scan(?:Out|In)\.\d+$/.test(record.requestAction ?? '')) return record.requestAction!
  return record.requestAction || record.action
}

export default function PdaPendingRequestsPage() {
  const navigate = useNavigate()
  const { records, removePending, discardUnclaimed, storageError } = usePendingRequests()
  const { flash, ok, err, warn } = usePdaFeedback()
  const networkStatus = useNetworkStatus()
  const [checkingKey, setCheckingKey] = useState<string | null>(null)

  async function handleCheck(record: PendingRequestRecord) {
    if (networkStatus !== 'online') {
      warn('当前网络未恢复，请先等待网络恢复后再查询')
      return
    }
    setCheckingKey(record.requestKey)
    try {
      const status = await getOperationRequestStatusApi(record.requestKey, queryActionFor(record))
      if (status.status === 'success') {
        if (record.unverifiedOwner) discardUnclaimed(record.action, record.requestKey)
        await removePending(record.action, record.requestKey, 'success', status.data, record)
        ok(`「${record.label}」已确认成功，无需重复操作`)
        return
      }
      if (status.status === 'failed') {
        if (record.unverifiedOwner) discardUnclaimed(record.action, record.requestKey)
        await removePending(record.action, record.requestKey, 'failed', undefined, record)
        warn(`「${record.label}」确认未生效，可返回原页面重新提交`)
        return
      }
      if (status.status === 'pending') {
        warn(status.message || '系统仍在处理中，请稍后再查')
        return
      }
      warn('暂时查不到原记录，请返回原页面核对业务状态后再决定是否重扫')
    } catch (error: unknown) {
      err(formatPdaActionError(error, '查询原结果失败，请稍后重试'))
    } finally {
      setCheckingKey(null)
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="待确认操作"
        subtitle={`共 ${records.length} 条记录`}
        onBack={() => navigate('/pda')}
      />
      <PdaFlash flash={flash} />

      <div className="mx-auto w-full max-w-md flex-1 space-y-3 px-4 py-4">
        {storageError && (
          <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive-ink">
            {storageError}
          </div>
        )}

        {records.length === 0 ? (
          <PdaEmptyCard
            icon={<CircleCheck className="h-12 w-12 text-success-ink" />}
            title="当前没有待确认操作"
            description="所有关键提交结果都已核对完毕，可继续正常作业。"
            actionText="返回工作台"
            onAction={() => navigate('/pda')}
          />
        ) : (
          records.map(record => {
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
                    <span className="shrink-0 rounded-md bg-warning/10 px-2 py-0.5 text-[11px] font-medium text-warning-ink">
                      历史记录
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="lg"
                    className="min-h-11 flex-1 px-3"
                    disabled={busy || networkStatus !== 'online'}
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
