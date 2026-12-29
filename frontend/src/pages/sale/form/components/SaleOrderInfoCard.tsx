import type { ReactNode } from 'react'
import { SectionCard } from '@/components/shared/SectionCard'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { formatDisplayDate, formatDisplayDateTime } from '@/lib/dateTime'
import { cn } from '@/lib/utils'
import type { SaleOrder } from '@/types/sale'

function InfoItem({
  label,
  value,
  className,
  valueClassName,
}: {
  label: string
  value?: ReactNode
  className?: string
  valueClassName?: string
}) {
  const isEmpty = value === null || value === undefined || value === ''
  return (
    <div className={cn('min-w-0 space-y-1', className)}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn('text-sm leading-5 [overflow-wrap:anywhere]', isEmpty ? 'text-muted-foreground' : 'text-foreground', valueClassName)}>
        {isEmpty ? '—' : value}
      </dd>
    </div>
  )
}

export function SaleOrderInfoCard({ order }: { order: SaleOrder }) {
  const hasDelivery = order.receiverName || order.receiverPhone || order.receiverAddress || order.remark
  return (
    <SectionCard
      title="基础信息"
      compact
      actions={order.isUrgent ? <SoftStatusLabel label="加急" tone="danger" /> : undefined}
      contentClassName="px-4 py-3.5"
    >
      <dl className="grid grid-cols-1 gap-x-5 gap-y-2 sm:grid-cols-2 md:grid-cols-4">
        <InfoItem label="客户" value={order.customerName} valueClassName="font-medium" />
        <InfoItem label="出库仓库" value={order.warehouseName} />
        <InfoItem
          label="发货日期"
          value={order.shipDate ? formatDisplayDate(order.shipDate) : null}
          valueClassName="tabular-nums"
        />
        <InfoItem
          label="创建时间"
          value={order.createdAt ? formatDisplayDateTime(order.createdAt) : null}
          valueClassName="tabular-nums"
        />
        <InfoItem label="承运商" value={order.carrier || null} />
        <InfoItem label="发货产品" value={order.shippingProduct || '沿用承运商配置'} />
        <InfoItem label="运费方式" value={order.freightTypeName || null} />
        <InfoItem label="经办人" value={order.operatorName || null} />
      </dl>

      {hasDelivery ? <dl className="mt-3 grid grid-cols-1 gap-x-5 gap-y-2 border-t border-border/60 pt-3 sm:grid-cols-2 md:grid-cols-12">
        <InfoItem label="收货人" value={order.receiverName || null} className="md:col-span-2" />
        <InfoItem label="联系电话" value={order.receiverPhone || null} className="md:col-span-2" valueClassName="tabular-nums" />
        <InfoItem label="收货地址" value={order.receiverAddress || null} className="sm:col-span-2 md:col-span-5" />
        <InfoItem label="备注" value={order.remark || null} className="sm:col-span-2 md:col-span-3" />
      </dl> : <p className="mt-2 text-xs text-muted-foreground">未填写收货信息和备注</p>}
    </SectionCard>
  )
}
