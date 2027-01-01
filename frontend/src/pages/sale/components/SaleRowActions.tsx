import { useOrdinarySaleOperation } from '@/hooks/useOrdinarySaleOperation'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { canStartSaleAdjustment } from '@/lib/saleWorkflowStatus'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import type { SaleOrder } from '@/types/sale'

interface SaleRowActionsProps {
  row: SaleOrder
  anyPending: boolean
  onAsk: (title: string, desc: string, onConfirm: () => void) => void
  onReserveSale: (id: number) => void
  onCancelSale: (id: number) => void
  onDeleteSale: (id: number) => void
  onViewTask: () => void
  onDetail: () => void
  onEdit: () => void
  onPrint: () => void
  onPackingList?: () => void
}

export function SaleRowActions({
  row, anyPending,
  onAsk, onReserveSale, onCancelSale, onDeleteSale,
  onViewTask, onDetail, onEdit, onPrint, onPackingList,
}: SaleRowActionsProps) {
  const { can } = usePermission()
  const original=useOrdinarySaleOperation(row.id)
  const recoveryPending=!!original.pending || original.storageBlocked
  const writePending=anyPending || recoveryPending || original.busy
  const isKit = row.commercialModel === 'kit-v1'
  const reserveOrder = isKit ? onDetail : () => onReserveSale(row.id)
  const cancelOrder = isKit ? onDetail : () => onCancelSale(row.id)
  const canReserve = can(PERMISSIONS.SALE_ORDER_RESERVE)
  const canUpdate = can(PERMISSIONS.SALE_ORDER_UPDATE)
  const canCancel = can(PERMISSIONS.SALE_ORDER_CANCEL)
  const canDelete = can(PERMISSIONS.SALE_ORDER_DELETE)
  const canShip = can(PERMISSIONS.SALE_ORDER_SHIP)
  const adjustAction = row.commercialModel === 'kit-v1'
    ? { label: '查看后修改订单', onClick: onDetail, disabled: writePending }
    : { label: '修改订单', onClick: onEdit, disabled: writePending }
  const canAdjust = canUpdate && canStartSaleAdjustment(row)

  // 打印与订单状态无关（模板只依赖订单基础信息 + 明细），每个状态都可打印，与采购单一致
  const printItem = { label: '打印订单', onClick: onPrint }
  const packingListItem = onPackingList ? { label: '发货清单', onClick: onPackingList } : null

  if (row.status === 1) {
    // 待占用（草稿）：动作未发生，用描边弱化 + 动态标签，避免实心按钮看起来像已占用
    return (
      <TableActionsMenu menuHeading={row.orderNo}
        primaryLabel={recoveryPending ? "核对原操作" : canReserve ? "占库" : "详情"}
        primaryVariant="outline"
        primaryDisabled={anyPending}
        onPrimaryClick={!recoveryPending && canReserve ? reserveOrder : onDetail}
        items={[
          ...(canUpdate ? [{ label: '编辑订单', onClick: onEdit, disabled:writePending }] : []),
          printItem,
          ...(canCancel ? [{ label: isKit ? '查看并取消订单' : '取消订单', onClick: cancelOrder, afterMenuClose: true, destructive: true, separatorBefore: true, disabled: writePending }] : []),
        ]}
      />
    )
  }

  if (row.status === 2) {
    return (
      <TableActionsMenu menuHeading={row.orderNo}
        primaryVariant="outline"
        primaryLabel={canShip ? "核对发货" : "详情"}
        primaryDisabled={anyPending}
        onPrimaryClick={onDetail}
        items={[
          { label: '查看详情', onClick: onDetail },
          ...(canAdjust ? [adjustAction] : []),
          printItem,
          ...(can(PERMISSIONS.SALE_ORDER_RELEASE) ? [{ label: '核对占库', onClick: onDetail, separatorBefore: true, disabled: writePending }] : []),
          ...(canCancel ? [{ label: isKit ? '查看并取消订单' : '取消订单', onClick: cancelOrder, afterMenuClose: true, destructive: true, disabled: writePending }] : []),
        ]}
      />
    )
  }

  if (row.status === 6) {
    // 部分占库：可补占（占满剩余）、发货（只发已占）、改单、取消占库、取消订单
    return (
      <TableActionsMenu menuHeading={row.orderNo}
        primaryVariant="outline"
        primaryLabel={recoveryPending ? "核对原操作" : canReserve ? "补占" : "详情"}
        primaryDisabled={anyPending}
        onPrimaryClick={!recoveryPending && canReserve ? reserveOrder : onDetail}
        items={[
          ...(canShip ? [{ label: '核对发货', onClick: onDetail, disabled: writePending }] : []),
          { label: '查看详情', onClick: onDetail },
          ...(canAdjust ? [adjustAction] : []),
          printItem,
          ...(can(PERMISSIONS.SALE_ORDER_RELEASE) ? [{ label: '核对占库', onClick: onDetail, separatorBefore: true, disabled: writePending }] : []),
          ...(canCancel ? [{ label: isKit ? '查看并取消订单' : '取消订单', onClick: cancelOrder, afterMenuClose: true, destructive: true, disabled: writePending }] : []),
        ]}
      />
    )
  }

  if (row.status === 3) {
    // 分批：仍有未派发行时，「继续发货」是本状态下最主要的下一步操作
    const canContinueShip = canShip && !!row.hasUndispatchedItems
    const canSupplement = canReserve && !!row.hasUnreservedItems
      && !row.warehouseTaskCancelRequestedAt && !row.warehouseTaskAdjustmentRequestedAt
    return (
      <TableActionsMenu menuHeading={row.orderNo}
        primaryLabel={canContinueShip ? '继续发货' : canSupplement ? '补占' : '查看'}
        onPrimaryClick={canContinueShip || canSupplement ? onDetail : onViewTask}
        primaryDisabled={anyPending}
        primaryVariant="outline"
        items={[
          ...(canContinueShip ? [{ label: '查看详情', onClick: onViewTask }] : []),
          ...(canSupplement && canContinueShip ? [{ label: '补占库存', onClick: onDetail, disabled: writePending }] : []),
          ...(canAdjust ? [adjustAction] : []),
          ...((row.shippedTotalQty ?? 0) > 0 && packingListItem ? [packingListItem] : []),
          printItem,
          ...(canCancel ? [{
            label: isKit ? '查看并取消订单' : '取消订单',
            onClick: cancelOrder,
            afterMenuClose: true,
            destructive: true, disabled: writePending, separatorBefore: true,
          }] : []),
        ]}
      />
    )
  }

  if (row.status === 4) {
    return (
      <TableActionsMenu menuHeading={row.orderNo}
        primaryLabel="详情"
        onPrimaryClick={onDetail}
        primaryVariant="outline"
        items={[...(packingListItem ? [packingListItem] : []), printItem]}
      />
    )
  }

  return (
    <TableActionsMenu menuHeading={row.orderNo}
      primaryLabel="详情"
      onPrimaryClick={onDetail}
      primaryVariant="outline"
      items={[
        ...((row.shippedTotalQty ?? 0) > 0 && packingListItem ? [packingListItem] : []),
        printItem,
        ...(canDelete ? [{ label: isKit ? '查看并删除订单' : '删除订单', onClick: isKit ? onDetail : () => onAsk('确认删除订单', '删除后订单将无法恢复。', () => onDeleteSale(row.id)), afterMenuClose: true, destructive: true, separatorBefore: true, disabled: writePending }] : []),
      ]}
    />
  )
}
