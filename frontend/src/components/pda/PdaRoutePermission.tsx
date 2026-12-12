import { useSyncExternalStore, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { ShieldAlert, Ban, Smartphone } from 'lucide-react'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaEmptyState from '@/components/pda/PdaEmptyState'
import { usePdaRole, type PdaPerm } from '@/hooks/usePdaRole'
import { getDeviceBindingSnapshot, getDeviceCredential, getDeviceSession, subscribeDeviceBinding } from '@/lib/pdaDeviceBinding'

interface PdaRoutePermissionProps {
  title: string
  required: PdaPerm[]
  mode?: 'all' | 'any'
  allowNonOperator?: boolean
  backTo?: string
  children: ReactNode
}

export default function PdaRoutePermission({
  title,
  required,
  mode = 'all',
  allowNonOperator = false,
  backTo = '/pda',
  children,
}: PdaRoutePermissionProps) {
  const navigate = useNavigate()
  const { permissionsMissing, hasWarehouseQualification, canAll, canAny } = usePdaRole()
  // 订阅设备绑定状态：若作业中途设备被 ERP 停用/清绑，路由壳立即切入受限引导页
  useSyncExternalStore(subscribeDeviceBinding, getDeviceBindingSnapshot, getDeviceBindingSnapshot)

  // 设备未绑定：后端 pdaSessionRequired 强制校验，一切作业接口都会 403 PDA_SESSION_REQUIRED。
  // 与其等请求发出后弹全局错误 toast（用户看到「显示错误」），不如在路由层直接拦截成
  // 受限模式引导页——未绑定的机器点任何作业都进不来，不发请求、不弹错误。
  // 与工作台（pages/pda/index.tsx）的「当前 PDA 未绑定设备」卡同语义，入口与页面双层闭环。
  if (!getDeviceCredential()) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title={title} onBack={() => navigate(backTo)} />
        <PdaEmptyState
          icon={<Smartphone aria-hidden="true" className="h-12 w-12 text-warning-ink" />}
          title="当前 PDA 未绑定设备"
          description="系统已切换为受限模式。未绑定的机器无法执行任何作业，请先到「设备绑定」页面扫码绑定管理员生成的绑定码。"
          actionText="去绑定设备"
          onAction={() => navigate('/pda/bind')}
        />
      </div>
    )
  }

  if (permissionsMissing) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title={title} onBack={() => navigate(backTo)} />
        <PdaEmptyState
          icon={<ShieldAlert aria-hidden="true" className="h-12 w-12 text-warning-ink" />}
          title="暂时无法确认权限"
          description="当前账号没有收到可用权限信息，系统已切换为受限模式。请重新登录；若问题仍然存在，请联系管理员检查账号权限。"
          actionText="返回工作台"
          onAction={() => navigate('/pda')}
        />
      </div>
    )
  }

  if (!allowNonOperator && !hasWarehouseQualification) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title={title} onBack={() => navigate(backTo)} />
        <PdaEmptyState
          icon={<Ban aria-hidden="true" className="h-12 w-12 text-destructive-ink" />}
          title="未授予库房现场作业资格"
          description="本页面涉及库房实物作业，仅限具备「库房现场作业资格」的库房作业员账号操作；非库房岗位不可代扫执行。"
          actionText="返回工作台"
          onAction={() => navigate('/pda')}
        />
      </div>
    )
  }

  const allowed = required.length === 0 ? true : (mode === 'all' ? canAll(required) : canAny(required))
  if (!allowed) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title={title} onBack={() => navigate(backTo)} />
        <PdaEmptyState
          icon={<Ban aria-hidden="true" className="h-12 w-12 text-destructive-ink" />}
          title="当前账号无权访问"
          description="当前账号缺少本页面所需权限，请联系管理员分配。"
          actionText="返回工作台"
          onAction={() => navigate('/pda')}
        />
      </div>
    )
  }

  if (!getDeviceSession()?.warehouseId) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title={title} onBack={() => navigate('/pda')} />
        <PdaEmptyState
          icon={<Smartphone aria-hidden="true" className="h-12 w-12 text-warning-ink" />}
          title="请先确认作业仓库"
          description="请返回工作台选择作业仓库或重新获取设备票据。"
          actionText="返回工作台"
          onAction={() => navigate('/pda')}
        />
      </div>
    )
  }

  return <>{children}</>
}
