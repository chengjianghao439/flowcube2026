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
import { getPrintTemplateListApi, setDefaultPrintTemplateApi, deletePrintTemplateApi, updatePrintTemplateApi } from '@/api/print-templates'
import type { TemplateListItem, InvalidPrintTemplate } from '@/types/print-template'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'

export default function PrintTemplatesPage() {
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.PRINT_TEMPLATE_MANAGE)
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { addTab } = useWorkspaceStore()
  const [deleteTarget, setDeleteTarget] = useState<TemplateListItem | null>(null)
  const [repairTarget, setRepairTarget] = useState<InvalidPrintTemplate | null>(null)

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['print-templates'],
    queryFn: ({ signal }) => getPrintTemplateListApi(undefined, signal),
  })

  function invalidate() { qc.invalidateQueries({ queryKey: ['print-templates'] }) }

  function checkManage() {
    if (!can(PERMISSIONS.PRINT_TEMPLATE_MANAGE)) throw new Error('没有管理打印模板权限')
  }
  function onError(error: Error) {
    toast.error(error.message || '模板操作失败，请重试')
    setDeleteTarget(null)
    setRepairTarget(null)
    invalidate()
  }

  const setDefaultMut = useMutation({
    mutationFn: (row: TemplateListItem) => {
      checkManage()
      return setDefaultPrintTemplateApi(row)
    },
    onSuccess: () => { toast.success('已设为默认模板'); invalidate() },
    onError,
  })

  const deleteMut = useMutation({
    mutationFn: (row: TemplateListItem) => {
      checkManage()
      return deletePrintTemplateApi(row)
    },
    onSuccess: () => { toast.success('已删除'); setDeleteTarget(null); invalidate() },
    onError,
  })

  const repairMut = useMutation({
    mutationFn: ({ id, name, type, revision }: InvalidPrintTemplate) => {
      checkManage()
      return updatePrintTemplateApi({ id, name, type, revision, repair: true })
    },
    onSuccess: (_, row) => {
      setRepairTarget(null)
      toast.success('已恢复出厂布局')
      qc.invalidateQueries({ queryKey: ['print-template', String(row.id)] })
      invalidate()
    },
    onError,
  })
  const busy = setDefaultMut.isPending || deleteMut.isPending || repairMut.isPending

  function goToNew() {
    if (!can(PERMISSIONS.PRINT_TEMPLATE_MANAGE)) return
    addTab({ key: '/settings/print-templates/new', title: '新建打印模板', path: '/settings/print-templates/new' })
    navigate('/settings/print-templates/new')
  }

  function goToEdit(tpl: TemplateListItem) {
    const path = `/settings/print-templates/${tpl.id}`
    addTab({ key: path, title: `${canManage ? '编辑' : '查看'}模板 #${tpl.id}`, path })
    navigate(path)
  }

  const columns: TableColumn<TemplateListItem>[] = [
    { key: 'name', title: '模板名称', width: 300, render: (_, row) => (
      <div className="break-words">
        <span className="font-medium">{row.name}</span>
        {row.invalidReason && <p className="text-xs text-destructive-ink">需修复 · {row.invalidReason}</p>}
      </div>
    ) },
    { key: 'typeName',  title: '类型', width: 160,
      render: (_, row) => row.typeName || String(row.type) },
    { key: 'isDefault', title: '默认', width: 80,
      render: v => v ? <SoftStatusLabel label="默认" tone="active" /> : <span className="text-muted-foreground">—</span> },
    { key: 'createdAt', title: '创建时间', width: 160,
      render: v => <span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    {
      key: 'id', title: '操作', width: 120,
      render: (_, row) => {
        if (!canManage) return <Button size="sm" variant="outline" disabled={!!row.invalidReason} onClick={() => goToEdit(row)}>查看</Button>
        const alternative = data?.some(t => t.id !== row.id && t.type === row.type && !t.invalidReason)
        const blocked = !alternative ? '需保留可用模板' : row.isDefault ? '请先切换默认' : ''
        return <TableActionsMenu
          rowLabel={row.name}
          primaryLabel={row.invalidReason ? '修复' : '编辑'}
          primaryVariant="outline"
          primaryDisabled={busy}
          onPrimaryClick={() => row.invalidReason !== undefined ? setRepairTarget(row) : goToEdit(row)}
          items={[
            ...(!row.isDefault && !row.invalidReason ? [{ label: '设为默认', onClick: () => setDefaultMut.mutate(row) }] : []),
            { label: blocked ? `删除（${blocked}）` : '删除', disabled: !!blocked, destructive: !blocked,
              afterMenuClose: true, onClick: () => setDeleteTarget(row) },
          ]}
        />
      },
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
        open={!!repairTarget && canManage}
        title="恢复出厂布局"
        description={`将「${repairTarget?.name}」的纸张和版式恢复为出厂设置。原布局会被覆盖，其他模板不受影响。`}
        variant="destructive"
        confirmText="确认恢复"
        loading={repairMut.isPending}
        onConfirm={() => { if (repairTarget) repairMut.mutate(repairTarget) }}
        onCancel={() => setRepairTarget(null)}
      />

      <ConfirmDialog
        open={!!deleteTarget && canManage}
        title="删除模板"
        description={`确认删除模板「${deleteTarget?.name}」？`}
        variant="destructive"
        confirmText="确认删除"
        loading={deleteMut.isPending}
        onConfirm={() => { if (deleteTarget) deleteMut.mutate(deleteTarget) }}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
