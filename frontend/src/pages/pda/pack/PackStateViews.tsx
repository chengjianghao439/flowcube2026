import type { ReactNode } from 'react'
import { PartyPopper } from 'lucide-react'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaDoneView from '@/components/pda/PdaDoneView'
import PdaNextStep from '@/components/pda/PdaNextStep'
import { PdaTaskState } from '@/components/pda/PdaTaskState'
import { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { PERMISSIONS } from '@/lib/permission-codes'
import { qty as formatQty } from '@/lib/format'
import { WT_STATUS } from '@/constants/warehouseTaskStatus'
import type { WarehouseTask } from '@/api/warehouse-tasks'
import { TaskSelectStep } from './PackComponents'

export function renderPackPreconditionView({
  task,
  routeTaskId,
  taskId,
  taskLoading,
  taskError,
  taskDetail,
  allDone,
  hasPendingNotice,
  recoveryNotice,
  onSelectTask,
  onGoSelectTask,
  onGoHome,
  onRetryTask,
}: {
  task: WarehouseTask | null
  routeTaskId: number
  taskId: number
  taskLoading: boolean
  taskError: boolean
  taskDetail: WarehouseTask | undefined
  allDone: boolean
  hasPendingNotice: boolean
  recoveryNotice: ReactNode
  onSelectTask: (t: WarehouseTask) => void
  onGoSelectTask: () => void
  onGoHome: () => void
  onRetryTask: () => void
}): ReactNode | null {
  if (!task && !routeTaskId) {
    if (hasPendingNotice) {
      return (
        <div className="min-h-screen bg-background">
          <PdaHeader title="打包作业" backLabel="← 工作台" onBack={onGoHome} />
          <div className="mx-auto max-w-md space-y-3 p-4">{recoveryNotice}</div>
        </div>
      )
    }
    return <>{recoveryNotice}<TaskSelectStep onSelect={onSelectTask} /></>
  }

  if (taskId <= 0) {
    return (
      <PdaTaskState
        notice={recoveryNotice}
        title="缺少打包任务"
        description="未找到打包任务信息，请返回列表重新选择。"
        actionText="选择任务"
        onAction={onGoSelectTask}
        secondaryText="返回工作台"
        onSecondary={onGoHome}
      />
    )
  }

  if (taskLoading) {
    return (
      <div className="flex min-h-screen flex-col bg-background">
        <PdaHeader title="打包作业" onBack={onGoSelectTask} />
        {recoveryNotice}
        <div className="flex flex-1 items-center justify-center">
          <div className="space-y-3 text-center">
            <PdaLoading className="h-10" />
            <p className="text-sm text-muted-foreground">正在加载任务数据…</p>
          </div>
        </div>
      </div>
    )
  }

  if (taskError) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="打包作业" onBack={onGoSelectTask} />
        <div className="mx-auto max-w-md space-y-3 p-4">
          {recoveryNotice}
          <PdaQueryError onRetry={onRetryTask} />
        </div>
      </div>
    )
  }

  if (!taskDetail) {
    return (
      <PdaTaskState
        notice={recoveryNotice}
        title="打包任务不存在"
        description={`未找到任务 #${taskId}，请确认任务是否已被删除或状态已变化。`}
        actionText="选择其他任务"
        onAction={onGoSelectTask}
        secondaryText="返回工作台"
        onSecondary={onGoHome}
      />
    )
  }

  if (!allDone && taskDetail.status !== WT_STATUS.PACKING && !hasPendingNotice) {
    return (
      <PdaTaskState
        notice={recoveryNotice}
        title="当前任务不能打包"
        description={`任务 ${taskDetail.taskNo} 当前状态为「${taskDetail.statusName}」。打包页只允许处理「待打包」任务，请选择其他待打包任务。`}
        actionText="选择其他任务"
        onAction={onGoSelectTask}
        secondaryText="返回工作台"
        onSecondary={onGoHome}
      />
    )
  }

  return null
}

export function PackDoneScreen({
  taskDetail,
  doneBoxes,
  totalItems,
  recoveryNotice,
  canHandoffShip,
  onGoHome,
  onContinue,
}: {
  taskDetail: WarehouseTask
  doneBoxes: number
  totalItems: number
  recoveryNotice: ReactNode
  canHandoffShip: boolean
  onGoHome: () => void
  onContinue: () => void
}) {
  return (
    <PdaDoneView
      icon={<PartyPopper className="h-20 w-20 text-success-ink" />}
      title="打包完成！"
      description={`任务：${taskDetail.taskNo} · 共 ${doneBoxes} 箱，${formatQty(totalItems)} 件商品`}
      actionText="返回工作台"
      onAction={onGoHome}
      secondaryText="继续打包"
      onSecondary={onContinue}
    >
      {recoveryNotice}
      <PdaNextStep
        enabled={canHandoffShip}
        required={[PERMISSIONS.WAREHOUSE_TASK_SHIP]}
        to="/pda/ship"
        label="去出库"
        hint="到出库页扫描物流码或箱码，再确认出库。"
      />
    </PdaDoneView>
  )
}
