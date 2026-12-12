import { useNavigate } from 'react-router-dom'
import { CircleCheck } from 'lucide-react'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaSplitRecoveryPanel from '@/components/pda/PdaSplitRecoveryPanel'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import { usePdaSplitRecovery } from '@/hooks/usePdaSplitRecovery'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaRole } from '@/hooks/usePdaRole'
import { PERMISSIONS } from '@/lib/permission-codes'

export default function PdaSplitRecoveryPage() {
  const navigate = useNavigate()
  const { flash, ok, err } = usePdaFeedback()
  const { permissionsMissing, can } = usePdaRole()
  const canSplit = !permissionsMissing && can(PERMISSIONS.INVENTORY_CONTAINER_SPLIT)
  const recovery = usePdaSplitRecovery({
    onConfirmed: result => ok(`原拆分已确认：${result.sourceBarcode} → ${result.newBarcode}；原码余 ${result.sourceRemainingAfter}`),
  })

  return (
    <div className="flex min-h-screen flex-1 flex-col bg-background">
      <PdaHeader title="拆分结果核对" onBack={() => navigate('/pda')} />
      <PdaFlash flash={flash} />
      <div className="mx-auto w-full max-w-md flex-1 space-y-3 px-4 py-4">
        <PdaSplitRecoveryPanel recovery={recovery} onError={err} />
        {!recovery.records.length && !recovery.error && (
          <PdaEmptyCard
            icon={<CircleCheck className="h-12 w-12 text-success-ink" />}
            title="当前没有待确认拆分结果"
            description="所有拆分提交结果均已核对完毕，可继续正常作业。"
            actionText={canSplit ? '返回散件盒' : '返回工作台'}
            onAction={() => navigate(canSplit ? '/pda/plastic-box' : '/pda')}
          />
        )}
      </div>
    </div>
  )
}
