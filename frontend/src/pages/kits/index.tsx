import { memo, useContext, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { TabPathContext } from '@/components/layout/TabPathContext'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { KeywordQueryChips, KeywordQueryDialog } from '@/components/shared/KeywordQueryDialog'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { useKits } from '@/hooks/useKits'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { activeTone } from '@/lib/statusTone'
import { money } from '@/lib/format'
import type { TableColumn } from '@/types'
import type { KitDefinition } from '@/types/kits'
import KitEditor from './KitEditor'
import { DeleteKitDialog } from './DeleteKitDialog'

const KitsTable = memo(DataTable<KitDefinition>)
const EMPTY_KITS: KitDefinition[] = []
export default function KitsPage() {
  const { can } = usePermission()
  const canCreate = can(PERMISSIONS.PRODUCT_CREATE), canUpdate = can(PERMISSIONS.PRODUCT_UPDATE), canDelete = can(PERMISSIONS.PRODUCT_DELETE)
  const tabPath = useContext(TabPathContext), [locationParams] = useSearchParams(), navigate = useNavigate()
  const params = tabPath ? new URLSearchParams(tabPath.split('?')[1] || '') : locationParams
  const keyword = params.get('keyword') ?? ''
  const [queryOpen, setQueryOpen] = useState(false)
  const [editor, setEditor] = useState<number | 'new' | null>(null), [deleting, setDeleting] = useState<KitDefinition | null>(null)
  const query = useKits({ page: 1, pageSize: 100, keyword })
  const total = query.data?.pagination.total ?? 0
  function updateKeyword(search: string) {
    const values = new URLSearchParams(params)
    values.delete('page')
    if (search) values.set('keyword', search)
    else values.delete('keyword')
    navigate(`/kits${values.size ? `?${values}` : ''}`)
  }
  const columns = useMemo<TableColumn<KitDefinition>[]>(() => [
    { key: 'code', title: '编码', width: 120 },
    { key: 'name', title: '配件名称', width: 180 },
    { key: 'spec', title: '规格', width: 180, render: (_, row) => {
      const parts = [row.spec, row.color, row.articleNumber].filter(Boolean)
      return parts.length ? parts.join(' · ') : <span className="text-muted-foreground">—</span>
    } },
    { key: 'categoryName', title: '分类', width: 120, render: (_, row) => row.categoryName || <span className="text-muted-foreground">—</span> },
    { key: 'supplierName', title: '供应商', width: 140, render: (_, row) => row.supplierName || <span className="text-muted-foreground">—</span> },
    { key: 'unit', title: '单位', width: 62, render: (_, row) => row.unit || '套' },
    { key: 'costPrice', title: '进价', width: 106, align: 'right', render: (_, row) => row.costPrice != null ? <span className="tabular-nums" title={`¥${row.costPrice.toFixed(4)}`}>{money(row.costPrice)}</span> : '—' },
    { key: 'salePriceA', title: '价格A', width: 106, align: 'right', render: (_, row) => {
      const price = row.salePriceA ?? row.version?.salePriceA ?? row.version?.referenceUnitPrice
      return price != null ? <span className="tabular-nums" title={`¥${price.toFixed(4)}`}>{money(price)}</span> : '—'
    } },
    { key: 'components', title: '组件数', width: 76, align: 'right', render: (_, row) => <span className="tabular-nums">{row.version?.components.length ?? '—'}</span> },
    { key: 'isActive', title: '状态', width: 76, render: (_, row) => <SoftStatusLabel label={row.isActive ? '启用' : '停用'} tone={activeTone(row.isActive)} /> },
    { key: 'actions', title: '操作', width: 144, render: (_, row) => (
      <TableActionsMenu rowLabel={row.code} primaryVariant="outline" primaryLabel={canUpdate ? '维护' : '查看'} onPrimaryClick={() => setEditor(row.id)}
        items={canDelete ? [{ label: '删除', destructive: true, afterMenuClose: true, onClick: () => setDeleting(row) }] : []} />
    ) },
  ], [canUpdate, canDelete])
  return <div className="desktop-record-page space-y-4">
    <PageHeader title="成套配件"
        description={!query.isError && !query.isLoading && query.data?.truncated ? <><span role="status">已读取 {query.data.list.length.toLocaleString()} / 总匹配 {total.toLocaleString()} 条，请缩小查询范围。</span> 已保存的销售单保留原成交资料，库存按真实组件管理。</> : '已保存的销售单保留原成交资料，库存按真实组件管理。'}  actions={<>
          <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          {canCreate && <Button onClick={() => setEditor('new')}>新增配件</Button>}
        </>} />

    <KeywordQueryChips keyword={keyword} onClear={() => updateKeyword('')} />
    <KeywordQueryDialog open={queryOpen} dialogId="kits-query" title="查询成套配件"
      label="关键词" placeholder="按编码、名称、型号、颜色或供应商型号搜索" maxLength={100} initial={keyword}
      onClose={() => setQueryOpen(false)} onApply={value => updateKeyword(value.trim())} />
    {query.isError ? <QueryErrorState error={query.error} title="成套配件加载失败" onRetry={() => void query.refetch()} /> : <KitsTable columns={columns} data={query.data?.list ?? EMPTY_KITS} loading={query.isLoading} isFetching={query.isFetching} emptyText="暂无成套配件；有维护权限的员工可添加固定商品组成。" columnStorageKey="kits-v5" fluid scrollLabel="成套配件表格" virtualized preserveFocus retainFocusedRow={editor != null || !!deleting} />}
    {!query.isError && !query.isLoading && query.data && !query.data.truncated && <ListSummary total={total} />}
    {editor != null && <KitEditor key={editor} id={editor} source={query.readOwner} onClose={() => setEditor(null)} />}
    {deleting && <DeleteKitDialog initial={deleting} readOwner={query.readOwner} onClose={() => setDeleting(null)} />}
  </div>
}
