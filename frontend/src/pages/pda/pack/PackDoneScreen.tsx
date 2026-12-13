import type { ReactNode } from 'react'
import { PartyPopper } from 'lucide-react'
import PdaDoneView from '@/components/pda/PdaDoneView'
import PdaNextStep from '@/components/pda/PdaNextStep'
import { PERMISSIONS } from '@/lib/permission-codes'
import { qty as formatQty } from '@/lib/format'
import type { WarehouseTask } from '@/api/warehouse-tasks'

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
