import { useState, useRef, useEffect } from 'react'
import type { AxiosRequestConfig } from 'axios'
import { useQuery } from '@tanstack/react-query'
import { FileText } from 'lucide-react'
import { FinderModal } from './FinderModal'
import { getPurchaseReturnSourceOrdersApi, type PurchaseReturnSourceOrderOption } from '@/api/returns'
import { formatDisplayDate } from '@/lib/dateTime'
import type { FinderColumn } from '@/types/finder'

export interface PurchaseSourceOrderFinderProps {
  open: boolean
  onClose: () => void
  onConfirm: (order: PurchaseReturnSourceOrderOption) => void
  supplierId?: number | null
  supplierName?: string | null
  warehouseId?: number | null
  productId?: number | null
  unit?: string | null
  readConfig?: AxiosRequestConfig
  readKey?: string | number
  isCurrent?: () => boolean
  dialogId?: string
}

type Row = PurchaseReturnSourceOrderOption & Record<string, unknown>

const COLUMNS: FinderColumn<Row>[] = [
  { key: 'orderNo', title: '采购单号', width: 152, render: value => <span className="font-mono text-xs font-medium text-foreground">{value != null && value !== '' ? String(value) : '—'}</span> },
  { key: 'supplierName', title: '供应商', width: 210, render: value => <span className="font-medium text-foreground">{value != null && value !== '' ? String(value) : '—'}</span> },
  { key: 'warehouseName', title: '入库仓库', width: 120, render: value => <span className="text-muted-foreground">{value != null && value !== '' ? String(value) : '—'}</span> },
  { key: 'returnableLineCount', title: '可退项', width: 76, align: 'right', render: value => <span className="tabular-nums text-muted-foreground">{Number(value || 0)} 项</span> },
  { key: 'createdAt', title: '下单日期', width: 104, render: value => <span className="tabular-nums text-muted-foreground">{formatDisplayDate(value)}</span> },
]

export function PurchaseSourceOrderFinder({
  open,
  onClose,
  onConfirm,
  supplierId = null,
  supplierName = null,
  warehouseId = null,
  productId = null,
  unit = null,
  readConfig,
  readKey,
  isCurrent,
  dialogId = 'purchase-source-order-finder',
}: PurchaseSourceOrderFinderProps) {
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
    queryKey: ['purchase-return-source-orders', searchText, supplierId ?? null, warehouseId ?? null, productId ?? null, unit ?? null, readKey ?? null],
    queryFn: () => getPurchaseReturnSourceOrdersApi({
      page: 1,
      pageSize: 100,
      ...(searchText.trim() ? { keyword: searchText.trim() } : {}),
      ...(supplierId ? { supplierId } : {}),
      ...(warehouseId ? { warehouseId } : {}),
      ...(productId ? { productId } : {}),
      ...(unit ? { unit } : {}),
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
      title={<span className="flex items-center gap-2"><FileText className="h-4 w-4 text-primary" />选择原采购单</span>}
      dialogId={dialogId}
      compact
      entityName="采购单"
      description={supplierId && supplierName
        ? `按采购单号或商品查找「${supplierName}」的可退采购单；单击选择，双击直接填入。`
        : '按采购单号、供应商或商品查找可退采购单；单击选择，双击直接填入。'}
      toolbarStatus={supplierId && supplierName ? `供应商：${supplierName}` : '仅显示可退采购单'}
      incomplete={incomplete}
      allowIncompleteSelection
      loadedCount={rows.length}
      totalCount={total}
      recordLabel="条可退采购单"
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
      searchPlaceholder={supplierId ? '搜索采购单号、商品编码或名称…' : '搜索采购单号、供应商或商品…'}
      selectedLabel={r => `${r.orderNo} · ${r.supplierName}`}
    />
  )
}
