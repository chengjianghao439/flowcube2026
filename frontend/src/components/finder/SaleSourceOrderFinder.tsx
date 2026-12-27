import { useState, useRef, useEffect } from 'react'
import type { AxiosRequestConfig } from 'axios'
import { useQuery } from '@tanstack/react-query'
import { FileText } from 'lucide-react'
import { FinderModal } from './FinderModal'
import { getSaleReturnSourceOrdersApi, type SaleReturnSourceOrderOption } from '@/api/returns'
import { formatDisplayDate } from '@/lib/dateTime'
import type { FinderColumn } from '@/types/finder'

export interface SaleSourceOrderFinderProps {
  open: boolean
  onClose: () => void
  onConfirm: (order: SaleReturnSourceOrderOption) => void
  customerId?: number | null
  customerName?: string | null
  warehouseId?: number | null
  readConfig?: AxiosRequestConfig
  readKey?: string | number
  isCurrent?: () => boolean
  dialogId?: string
}

type Row = SaleReturnSourceOrderOption & Record<string, unknown>

const COLUMNS: FinderColumn<Row>[] = [
  { key: 'orderNo', title: '销售单号', width: 152, render: value => <span className="font-mono text-xs font-medium text-foreground">{value != null && value !== '' ? String(value) : '—'}</span> },
  { key: 'customerName', title: '客户', width: 190, render: value => <span className="font-medium text-foreground">{value != null && value !== '' ? String(value) : '—'}</span> },
  { key: 'warehouseName', title: '订单仓库', width: 120, render: value => <span className="text-muted-foreground">{value != null && value !== '' ? String(value) : '—'}</span> },
  { key: 'returnableLineCount', title: '全单可退项', width: 100, align: 'right', render: value => <span className="tabular-nums text-muted-foreground">{Number(value || 0)} 项</span> },
  { key: 'createdAt', title: '下单日期', width: 124, render: value => <span className="tabular-nums text-muted-foreground">{formatDisplayDate(value)}</span> },
]

export function SaleSourceOrderFinder({
  open,
  onClose,
  onConfirm,
  customerId = null,
  customerName = null,
  warehouseId = null,
  readConfig,
  readKey,
  isCurrent,
  dialogId = 'sale-source-order-finder',
}: SaleSourceOrderFinderProps) {
  const [keyword, setKeyword] = useState('')
  const [searchText, setSearchText] = useState('')
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout>>()
  const confirmed = useRef(false)
  const latest = useRef({ open, isCurrent })
  latest.current = { open, isCurrent }

  const current = () => latest.current.open && (!latest.current.isCurrent || latest.current.isCurrent())

  useEffect(() => {
    confirmed.current = false
    if (!open) {
      clearTimeout(debounceRef.current)
      setKeyword('')
      setSearchText('')
      setSelectedId(null)
    }
    return () => clearTimeout(debounceRef.current)
  }, [open])

  const readable = current()
  const { data, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['sale-return-source-orders', searchText, customerId ?? null, warehouseId ?? null, readKey ?? null],
    queryFn: () => getSaleReturnSourceOrdersApi({
      page: 1,
      pageSize: 100,
      ...(searchText.trim() ? { keyword: searchText.trim() } : {}),
      ...(customerId ? { customerId } : {}),
      ...(warehouseId ? { warehouseId } : {}),
    }, readConfig),
    enabled: open && readable,
    staleTime: 0,
  })

  function handleKeywordChange(v: string) {
    if (!current()) return
    confirmed.current = false
    setKeyword(v)
    setSelectedId(null)
    clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => { setSearchText(v) }, 300)
  }

  const rows = readable ? ((data?.list ?? []) as Row[]) : []
  const selected = selectedId != null ? rows.find(r => r.id === selectedId) ?? null : null
  const debouncing = keyword !== searchText
  const total = data?.pagination?.total
  const incomplete = typeof total === 'number' && total > rows.length

  function handleConfirm(row: Row) {
    if (!current() || confirmed.current || isFetching || debouncing || isError) return
    const freshRow = rows.find(item => item.id === row.id)
    if (!freshRow) return
    confirmed.current = true
    onConfirm(freshRow)
    onClose()
  }

  return (
    <FinderModal
      open={open}
      onClose={onClose}
      title={<span className="flex items-center gap-2"><FileText className="h-4 w-4 text-primary" />选择原销售单</span>}
      dialogId={dialogId}
      compact
      entityName="销售单"
      description={customerId && customerName
        ? `按销售单号或商品查找「${customerName}」的可退销售单；单击选择，双击直接填入。`
        : '按销售单号、客户或商品查找可退销售单；单击选择，双击直接填入。'}
      toolbarStatus={customerId && customerName ? `客户：${customerName}` : '仅显示可退销售单'}
      incomplete={incomplete}
      allowIncompleteSelection
      loadedCount={rows.length}
      totalCount={total}
      recordLabel="条可退销售单"
      permissionErrorTitle="没有退货单创建权限"
      columns={COLUMNS}
      data={rows}
      selected={selected}
      onSelect={row => { if (current()) setSelectedId(row.id) }}
      onConfirm={handleConfirm}
      getRowKey={r => r.id}
      isLoading={isFetching || debouncing}
      isError={isError}
      error={error}
      onRetry={() => { if (current()) void refetch() }}
      keyword={keyword}
      onKeywordChange={handleKeywordChange}
      searchPlaceholder={customerId ? '搜索销售单号、商品编码或名称…' : '搜索销售单号、客户或商品…'}
      selectedLabel={r => `${r.orderNo} · ${r.customerName}`}
    />
  )
}
