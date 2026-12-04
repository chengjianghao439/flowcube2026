/**
 * 打印模板管理页
 * 路由：/settings/print-templates
 */
import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { toast } from '@/lib/toast'
import { useWorkspaceStore } from '@/store/workspaceStore'
import PageHeader from '@/components/shared/PageHeader'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { formatDisplayDateTime } from '@/lib/dateTime'
import type { TableColumn } from '@/types'
import { getPrintTemplateListApi, setDefaultPrintTemplateApi, deletePrintTemplateApi } from '@/api/print-templates'
import type { PrintTemplate } from '@/types/print-template'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'

export default function PrintTemplatesPage() {
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.PRINT_TEMPLATE_MANAGE)
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { addTab } = useWorkspaceStore()
  const [deleteTarget, setDeleteTarget] = useState<PrintTemplate | null>(null)

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['print-templates'],
    queryFn: () => getPrintTemplateListApi().then(r => r ?? []),
  })

  function invalidate() { qc.invalidateQueries({ queryKey: ['print-templates'] }) }

  const setDefaultMut = useMutation({
    mutationFn: (id: number) => {
      if (!can(PERMISSIONS.PRINT_TEMPLATE_MANAGE)) throw new Error('没有管理打印模板权限')
      return setDefaultPrintTemplateApi(id)
    },
    onSuccess: () => { toast.success('已设为默认模板'); invalidate() },
    onError: (e: Error) => toast.error(e.message || '设为默认失败'),
  })

  const deleteMut = useMutation({
    mutationFn: (id: number) => {
      if (!can(PERMISSIONS.PRINT_TEMPLATE_MANAGE)) throw new Error('没有管理打印模板权限')
      return deletePrintTemplateApi(id, { skipGlobalError: true })
    },
    onSuccess: () => { toast.success('已删除'); setDeleteTarget(null); invalidate() },
    onError: () => toast.error('删除失败'),
  })

  function goToNew() {
    if (!can(PERMISSIONS.PRINT_TEMPLATE_MANAGE)) return
    addTab({ key: '/settings/print-templates/new', title: '新建打印模板', path: '/settings/print-templates/new' })
    navigate('/settings/print-templates/new')
  }

  function goToEdit(tpl: PrintTemplate) {
    const path = `/settings/print-templates/${tpl.id}`
    addTab({ key: path, title: `${canManage ? '编辑' : '查看'}模板 #${tpl.id}`, path })
    navigate(path)
  }

  const columns: TableColumn<PrintTemplate>[] = [
    { key: 'name', title: '模板名称', width: 300, render: (_, row) => <span className="break-words font-medium">{row.name}</span> },
    { key: 'typeName',  title: '类型', width: 160,
      render: (_, row) => row.typeName || String(row.type) },
    { key: 'isDefault', title: '默认', width: 80,
      render: v => v ? <SoftStatusLabel label="默认" tone="active" /> : <span className="text-muted-foreground">—</span> },
    { key: 'createdAt', title: '创建时间', width: 160,
      render: v => <span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    {
      key: 'id', title: '操作', width: 120,
      render: (_, row) => canManage ? (
        <TableActionsMenu
          primaryLabel="编辑"
          primaryVariant="outline"
          onPrimaryClick={() => goToEdit(row)}
          items={[
            ...(!row.isDefault ? [{ label: '设为默认', onClick: () => setDefaultMut.mutate(row.id) }] : []),
            { label: '删除', destructive: true, afterMenuClose: true, onClick: () => setDeleteTarget(row) },
          ]}
        />
      ) : <Button size="sm" variant="outline" onClick={() => goToEdit(row)}>查看</Button>,
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="打印模板"
        description="维护单据模板与默认打印版式。"
        actions={canManage && <Button onClick={goToNew}>新建模板</Button>}
      />

      {isError ? (
        <QueryErrorState title="打印模板加载失败" error={error} onRetry={() => void refetch()} />
      ) : <DataTable
        columns={columns}
        data={data ?? []}
        loading={isLoading}
        rowKey="id"
        emptyState={<EmptyState variant="no-data" title="暂无打印模板" description={canManage ? '使用右上角「新建模板」添加单据打印模板。' : '当前没有可查看的打印模板，请联系管理员配置。'} />}
      />}

      {!isError && !isLoading && data && <ListSummary total={data.length} unit="个模板" />}

      <ConfirmDialog
        open={!!deleteTarget && canManage}
        title="删除模板"
        description={`确认删除模板「${deleteTarget?.name}」？`}
        variant="destructive"
        confirmText="确认删除"
        loading={deleteMut.isPending}
        onConfirm={() => { if (deleteTarget) deleteMut.mutate(deleteTarget.id) }}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
