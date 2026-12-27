import { AlertTriangle } from 'lucide-react'
import { TableScrollArea } from '@/components/shared/TableScrollArea'
import DataTable from '@/components/shared/DataTable'
import { SectionCard } from '@/components/shared/SectionCard'
import { money, qty, unitPrice } from '@/lib/format'
import { cn } from '@/lib/utils'
import { commercialUnit, hasFrozenSaleAmount, saleOrderNetAmount, saleOrderShipmentAmounts } from '@/lib/saleCommercialDisplay'
import { CommercialItemIdentity } from '../../commercial/CommercialItemIdentity'
import { componentDisplayQuantity, SALE_KIT_TABLE_CLASSES } from '../../commercial/commercialPresentation'
import { commercialWarehouseName } from '../../commercial/warehouseName'
import type { TableColumn } from '@/types'
import type { SaleOrder, SaleOrderItem } from '@/types/sale'
import type { CommercialComponent, CommercialGroup } from '@/types/sale-commercial'

type CommercialDisplayRow = CommercialGroup & {
  rowKey: string
  remark: string
  component?: CommercialComponent
}

export interface SaleOrderDetailItemsCardProps {
  order: SaleOrder
}

/** 统一销售单商品明细容器：普通单与成套/混合单共用同一标准明细卡片、标识与合计栏。 */
export function SaleOrderDetailItemsCard({ order }: SaleOrderDetailItemsCardProps) {
  const isCommercial = order.commercialModel === 'kit-v1' || Boolean(order.commercialGroups?.length)
  const discountAmount = Number(order.discountAmount ?? 0)

  if (isCommercial) {
    const groups = order.commercialGroups ?? []
    const rows: CommercialDisplayRow[] = groups.flatMap(group => [
      { ...group, remark: group.metadata.input.remark || '—', rowKey: `group-${group.id}` },
      ...(group.kind === 'kit'
        ? group.components.map((component, index) => ({
            ...group,
            component,
            remark: '—',
            rowKey: `group-${group.id}-component-${index}`,
          }))
        : []),
    ])
    const columns: TableColumn<CommercialDisplayRow>[] = [
      {
        key: 'kind',
        title: '商品',
        width: 440,
        render: (_, group) => {
          if (group.component) {
            return (
              <CommercialItemIdentity
                code={group.component.productCode}
                name={group.component.productName}
                {...group.component}
                kitLine="component"
                groupKey={group.lineKey}
              />
            )
          }
          const identity = group.kind === 'kit' ? group.metadata.kitIdentity : group.components[0]
          const code = group.kind === 'kit' ? group.kitCode : group.components[0]?.productCode
          const name = group.kind === 'kit' ? group.kitName : group.components[0]?.productName
          return (
            <CommercialItemIdentity
              code={code}
              name={name}
              {...identity}
              kitLine={group.kind === 'kit' ? 'parent' : undefined}
              groupKey={group.lineKey}
            />
          )
        },
      },
      { key: 'quantity', title: '单位', width: 70, render: (_, group) => group.component?.unit ?? commercialUnit(group) },
      ...(order.isMultiWarehouse
        ? [{
            key: 'warehouseId' as const,
            title: '发货仓库',
            width: 120,
            render: (_: unknown, group: CommercialDisplayRow) => commercialWarehouseName(order, group.warehouseId),
          }]
        : []),
      {
        key: 'targetQty',
        title: '数量',
        width: 120,
        align: 'right',
        render: (_, group) => (
          <span className="tabular-nums">
            {group.component ? componentDisplayQuantity(group.component.baseQty, group.targetQty) ?? '—' : group.targetQty}
          </span>
        ),
      },
      {
        key: 'unitPrice',
        title: '单价',
        width: 130,
        align: 'right',
        render: (value, group) => (group.component ? '—' : <span className="tabular-nums">{unitPrice(value as number | null | undefined, 8)}</span>),
      },
      {
        key: 'amount',
        title: '金额',
        width: 110,
        align: 'right',
        render: (value, group) => (group.component ? '—' : <span className="font-semibold tabular-nums">{money(Number(value))}</span>),
      },
      {
        key: 'dispatch',
        title: '履约数量',
        width: 260,
        render: (_, group) => (
          group.component ? '—' : (
            <div className="space-y-1 text-xs tabular-nums">
              <p>原需求 {qty(group.originalQty)} {commercialUnit(group)} · 当前目标 {qty(group.targetQty)} {commercialUnit(group)}</p>
              {group.dispatch ? (
                <>
                  <p>已确认实发 {qty(group.dispatch.confirmedShippedQty)} {commercialUnit(group)}</p>
                  <p>在执行 {qty(group.dispatch.outstandingQty)} {commercialUnit(group)} · 未派发 {qty(group.dispatch.availableQty)} {commercialUnit(group)}</p>
                </>
              ) : (
                <p>实发与执行进度待核对</p>
              )}
            </div>
          )
        ),
      },
      { key: 'remark', title: '备注', width: 180, expandableText: true },
    ]
    return (
      <SectionCard title="商品明细" compact noPadding>
        <div data-sale-detail-items>
          <TableScrollArea
            data-workspace-scroll
            tabIndex={0}
            aria-label="销售商品明细"
            className={`max-h-[min(60vh,36rem)] overflow-auto [&>div]:rounded-none [&>div]:border-0 [&>div]:overflow-visible [&_[data-table-scroll]]:overflow-visible [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-10 ${SALE_KIT_TABLE_CLASSES}`}
          >
            <DataTable columns={columns} data={rows} rowKey="rowKey" virtualized emptyText="暂无商品明细" />
          </TableScrollArea>
          <div className="desktop-order-total flex flex-wrap items-center justify-end gap-x-6 gap-y-2 border-t px-4 py-3 text-sm">
            <span className="mr-auto tabular-nums"><span className="text-muted-foreground">明细</span> {groups.length} 行</span>
            <span className="tabular-nums"><span className="mr-2 text-muted-foreground">折扣金额</span>{discountAmount > 0 ? money(-discountAmount) : money(0)}</span>
            <strong className="tabular-nums"><span className="mr-2 font-normal">订单金额</span>{money(Math.max(0, Number(order.totalAmount) - discountAmount))}</strong>
          </div>
        </div>
      </SectionCard>
    )
  }

  const frozen = hasFrozenSaleAmount(order)
  const shipment = saleOrderShipmentAmounts(order)
  const ordinaryColumns: TableColumn<SaleOrderItem>[] = [
    {
      key: 'productName',
      title: '商品',
      width: 440,
      render: (_, item) => (
        <CommercialItemIdentity
          code={item.productCode}
          name={item.productName}
          spec={item.spec}
          color={item.color}
          articleNumber={item.articleNumber}
        />
      ),
    },
    {
      key: 'unit',
      title: '单位',
      width: 70,
      render: (_, item) => (
        <span className="text-center">
          {(item.entryUnit && item.entryUnit !== item.unit) ? item.entryUnit : item.unit}
        </span>
      ),
    },
    ...(order.isMultiWarehouse
      ? [{
          key: 'warehouseName' as const,
          title: '发货仓库',
          width: 120,
          render: (v: unknown) => <span className="text-sm">{(v as string) || order.warehouseName || '—'}</span>,
        }]
      : []),
    {
      key: 'quantity',
      title: '数量',
      width: 120,
      align: 'right',
      render: (v, item) => (item.entryUnit && item.entryUnit !== item.unit && item.entryQty != null)
        ? <span className="tabular-nums">{item.entryQty} {item.entryUnit}<span className="ml-1 text-xs text-muted-foreground">（{Number(v)} {item.unit}）</span></span>
        : <span className="tabular-nums">{String(v)}</span>,
    },
    ...((order.shippedTotalQty ?? 0) > 0 || order.status >= 3
      ? [{
          key: 'shippedQty' as const,
          title: '已发/应发',
          width: 100,
          align: 'right' as const,
          render: (v: unknown, item: SaleOrderItem) => {
            const shipped = Number(v ?? 0)
            const done = shipped >= item.quantity
            return <span className={cn('tabular-nums', done ? 'text-success-ink' : shipped > 0 ? 'text-primary' : 'text-muted-foreground')}>{shipped}/{item.quantity} {item.unit}</span>
          },
        }]
      : []),
    {
      key: 'unitPrice',
      title: '单价',
      width: 130,
      align: 'right',
      render: (v, item) => (
        <div className="space-y-1">
          <div className="tabular-nums">
            {(item.entryUnit && item.entryUnit !== item.unit && item.entryQty && item.entryQty > 0)
              ? <span title={`¥${Number(v).toFixed(4)} / ${item.unit}`}>{money(item.amount / item.entryQty)}/{item.entryUnit}</span>
              : <>{money(Number(v))}</>}
          </div>
          {item.belowCost && item.costPrice != null && (
            <div className="inline-flex items-center gap-1 text-xs tabular-nums text-destructive-ink">
              <AlertTriangle className="h-3 w-3" />
              低于进价 {money(Number(item.costPrice))}
            </div>
          )}
        </div>
      ),
    },
    { key: 'amount', title: '金额', width: 110, align: 'right', render: v => <span className="font-semibold tabular-nums">{money(Number(v))}</span> },
    { key: 'remark', title: '备注', width: 180, expandableText: true },
  ]

  return (
    <SectionCard title="商品明细" compact noPadding>
      <div data-sale-detail-items>
        <TableScrollArea
          data-workspace-scroll
          tabIndex={0}
          aria-label="销售商品明细"
          className="max-h-[min(60vh,36rem)] overflow-auto [&>div]:rounded-none [&>div]:border-0 [&>div]:overflow-visible [&_[data-table-scroll]]:overflow-visible [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-10"
        >
          <DataTable
            virtualized
            columns={ordinaryColumns}
            data={order.items ?? []}
            rowKey="id"
            emptyText="暂无商品明细"
          />
        </TableScrollArea>
        <div className="desktop-order-total flex flex-wrap items-center justify-end gap-x-6 gap-y-2 border-t px-4 py-3 text-sm">
          <span className="mr-auto tabular-nums"><span className="text-muted-foreground">明细</span> {order.items?.length ?? 0} 行</span>
          {frozen ? <>
            <span className="tabular-nums"><span className="mr-2 text-muted-foreground">商品金额</span>{money(order.totalAmount)}</span>
            <span className="tabular-nums"><span className="mr-2 text-muted-foreground">原折扣</span>{money(order.discountAmount ?? 0)}</span>
            {shipment && <>
              <span className="tabular-nums"><span className="mr-2 text-muted-foreground">已发净额</span>{money(shipment.shipped)}</span>
              <span className="tabular-nums"><span className="mr-2 text-muted-foreground">未发净额</span>{money(shipment.unshipped)}</span>
            </>}
          </> : (
            <span className="tabular-nums"><span className="mr-2 text-muted-foreground">折扣金额</span>{Number(order.discountAmount ?? 0) > 0 ? money(-Number(order.discountAmount)) : money(0)}</span>
          )}
          <strong className="tabular-nums"><span className="mr-2 font-normal">{frozen ? '成交净额' : '订单金额'}</span>{money(saleOrderNetAmount(order))}</strong>
        </div>
      </div>
    </SectionCard>
  )
}
