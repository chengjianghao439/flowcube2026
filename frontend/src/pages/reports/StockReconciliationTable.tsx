import type { ReactNode } from 'react'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { AvgCostRow, ReconciliationItem, ReservedDiffRow } from '@/hooks/useAvgCostReconciliation'
import { money, qty } from '@/lib/format'
import type { TableColumn } from '@/types'
import { CurrentValuationCost } from './CurrentValuationCost'

function identity<T extends ReconciliationItem>(): TableColumn<T>[] {
  return [
    { key: 'productId', title: '商品', width: 232, render: (_, row) => <ProductIdentitySummary product={row} /> },
    { key: 'warehouseName', title: '仓库', width: 120, render: (_, row) => row.warehouseName || `仓库 #${row.warehouseId}` },
  ]
}

function amount(value: number, unit: string) {
  return <span className="tabular-nums">{qty(value)} {unit}</span>
}

function difference(value: number, text: ReactNode) {
  return <span className={value !== 0 ? 'tabular-nums font-semibold text-destructive-ink' : 'tabular-nums text-muted-foreground'}>
    {value > 0 ? '+' : ''}{text}
  </span>
}

const stockColumns: TableColumn<AvgCostRow>[] = [
  ...identity<AvgCostRow>(),
  { key: 'unitCost', title: '单位成本', width: 100, align: 'right',
    render: (_, row) => <CurrentValuationCost value={row.unitCost} source={row.unitCostSource} productName={row.productName} /> },
  { key: 'cacheQty', title: '账面数量', width: 104, align: 'right', render: (_, row) => amount(row.cacheQty, row.unit) },
  { key: 'containerQty', title: '实际库存', width: 104, align: 'right', render: (_, row) => amount(row.containerQty, row.unit) },
  { key: 'diffQty', title: '数量差异', width: 98, align: 'right', render: (_, row) => difference(row.diffQty, qty(row.diffQty)) },
  { key: 'diffValue', title: '价值差异', width: 114, align: 'right', render: (_, row) => difference(row.diffValue, money(row.diffValue)) },
  { key: 'drifted', title: '状态', width: 96,
    render: (_, row) => <SoftStatusLabel label={row.drifted ? '账面差异' : '一致'} tone={row.drifted ? 'danger' : 'success'} /> },
]

const reservedColumns: TableColumn<ReservedDiffRow>[] = [
  ...identity<ReservedDiffRow>(),
  { key: 'cacheReserved', title: '账面预占', width: 130, align: 'right', render: (_, row) => amount(row.cacheReserved, row.unit) },
  { key: 'ledgerReserved', title: '有效预占', width: 130, align: 'right', render: (_, row) => amount(row.ledgerReserved, row.unit) },
  { key: 'diffReserved', title: '预占差额', width: 130, align: 'right',
    render: (_, row) => difference(row.diffReserved, qty(row.diffReserved)) },
  { key: 'direction', title: '状态', width: 116, render: (_, row) => (
    <SoftStatusLabel label={row.diffReserved < 0 ? '少记' : row.diffReserved > 0 ? '多记' : '需核对'} tone="danger" />
  ) },
]

interface LoadingState { loading: boolean; isFetching: boolean }

export function PhysicalTable({ list, ...state }: LoadingState & { list: AvgCostRow[] }) {
  return <>
    <DataTable {...state} columns={stockColumns} data={list} rowKey="rowKey" scrollLabel="库存数量核对"
      virtualized preserveFocus emptyText="无可对账数据" />
    {!state.loading && <ListSummary total={list.length} unit="条" />}
  </>
}

export function ReservedTable({ list, ...state }: LoadingState & { list: ReservedDiffRow[] }) {
  return <>
    <DataTable {...state} columns={reservedColumns} data={list} rowKey="rowKey" scrollLabel="预占差异"
      virtualized preserveFocus emptyText="没有预占差异" />
    {!state.loading && <ListSummary total={list.length} unit="条" />}
  </>
}
