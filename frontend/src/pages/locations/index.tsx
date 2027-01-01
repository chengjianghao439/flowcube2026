/**
 * 库位管理页
 * 路由：/locations
 */
import { useMemo, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'

import { LocationForm } from './LocationForm'
import { inspectLocation, locationCommand, locationDraft } from './locationFields'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { activeTone } from '@/lib/statusTone'
import { getLocationsApi, createLocationApi, updateLocationApi, deleteLocationApi, printLocationLabelApi } from '@/api/locations'
import { getWarehousesActiveApi } from '@/api/warehouses'
import type { Location } from '@/types/locations'
import { Button } from '@/components/ui/button'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { downloadExport } from '@/lib/exportDownload'
import { QueryChips } from '@/components/shared/QueryChips'
import { toast } from '@/lib/toast'
import { printQueueFeedback, triggerPrintPoll } from '@/lib/printQueue'
import LocationQueryDialog, { type LocationQueryValues } from './LocationQueryDialog'
import type { TableColumn } from '@/types'
import BaseCrudPage from '@/components/shared/BaseCrudPage'

const STATUS_LABEL: Record<number, string> = { 1: '启用', 2: '停用' }

function displayCount(value: unknown, capacity = false) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return <span className="text-muted-foreground" title="未返回数据">—</span>
  }
  if (capacity && value === 0) return <span className="text-muted-foreground">不限</span>
  return <span className="tabular-nums">{value}</span>
}

export default function LocationsPage() {
  const { can } = usePermission()
  const queryClient = useQueryClient()
  const showCounts = can(PERMISSIONS.INVENTORY_VIEW)
  const [keyword, setKeyword]         = useState('')
  const [warehouseFilter, setWarehouseFilter] = useState<number | null>(null)
  const [statusFilter, setStatusFilter] = useState('')
  const [zoneFilter, setZoneFilter]     = useState('')
  const [queryOpen, setQueryOpen]     = useState(false)
  const [form, setForm] = useState(() => locationDraft())
  const [conflict, setConflict] = useState(false)
  const page = 1

  const { data: whData } = useQuery({
    queryKey: ['warehouses-simple'],
    queryFn: () => getWarehousesActiveApi().then(r => r ?? []),
  })

  // 库位标签打印（与货架标签同构：入队 + 桌面端本机 RAW 出纸）
  const printMut = useMutation({
    mutationFn: (id: number) => printLocationLabelApi(id),
    onSuccess: (d) => {
      if (!d) return
      if (!d.queued) {
        toast.warning('未绑定打印机或离线')
        return
      }
      triggerPrintPoll()
      const fb = printQueueFeedback(d.dispatchHint)
      if (fb.level === 'warning') toast.warning(fb.message)
      else toast.success(fb.message)
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : '打印失败'),
  })

  function handleOpen(editing: Location | null) {
    setConflict(false)
    setForm(locationDraft(editing))
  }

  async function submitLocation(editing: Location | null) {
    if (conflict || editing?.id !== form.original?.id) throw new Error('请重新打开库位核对')
    const data = locationCommand(form)
    if (!editing) return createLocationApi(data, { skipGlobalError: true })
    try {
      return await updateLocationApi(editing.id, data, { skipGlobalError: true })
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'LOCATION_CHANGED') {
        setConflict(true)
        void queryClient.invalidateQueries({ queryKey: ['locations'] })
      }
      throw error
    }
  }

  // ── 查询弹窗筛选值 ──
  const initialQuery = useMemo<LocationQueryValues>(() => ({
    keyword, warehouseId: warehouseFilter, status: statusFilter, zone: zoneFilter,
  }), [keyword, warehouseFilter, statusFilter, zoneFilter])
  function applyQuery(v: LocationQueryValues) {
    setKeyword(v.keyword)
    setWarehouseFilter(v.warehouseId)
    setStatusFilter(v.status)
    setZoneFilter(v.zone)
    setQueryOpen(false)
  }
  function clearAll() { setKeyword(''); setWarehouseFilter(null); setStatusFilter(''); setZoneFilter('') }

  const listFilters = {
    keyword,
    ...(showCounts ? { includeContainerCount: 1 as const } : {}),
    ...(warehouseFilter != null ? { warehouseId: warehouseFilter } : {}),
    ...(statusFilter ? { status: statusFilter } : {}),
    ...(zoneFilter ? { zone: zoneFilter } : {}),
  }
  const exportFilters = Object.fromEntries(Object.entries(listFilters).map(([key, value]) => [key, String(value)]))

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    keyword && { key: 'keyword', label: `关键字：${keyword}`, onRemove: () => setKeyword('') },
    warehouseFilter && { key: 'warehouse', label: `仓库：${(whData ?? []).find((w: { id: number; name: string }) => w.id === warehouseFilter)?.name ?? warehouseFilter}`, onRemove: () => setWarehouseFilter(null) },
    statusFilter && { key: 'status', label: `状态：${STATUS_LABEL[Number(statusFilter)] ?? statusFilter}`, onRemove: () => setStatusFilter('') },
    zoneFilter && { key: 'zone', label: `库区：${zoneFilter}`, onRemove: () => setZoneFilter('') },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const columns: TableColumn<Location>[] = [
    { key: 'code', title: '库位编码 / 名称', width: 176,
      render: (v, row) => <div className="min-w-0">
        <span className="text-doc-code-strong">{v as string}</span>
        {row.name && <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{row.name}</div>}
      </div> },
    { key: 'warehouseName', title: '仓库 / 库区', width: 136,
      render: (_, row) => [row.warehouseName, row.zone].filter(Boolean).join(' · ') || '—' },
    { key: 'aisle',   title: '通道', width: 70, render: v => (v as string | null) ?? <span className="text-muted-foreground">—</span> },
    { key: 'rack',    title: '货架', width: 74, render: v => (v as string | null) ?? <span className="text-muted-foreground">—</span> },
    { key: 'level', title: '层 / 位', width: 82, render: (_, row) => [row.level || '—', row.position || '—'].join(' / ') },
    { key: 'capacity', title: '容量', width: 104, align: 'right', render: value => displayCount(value, true) },
    ...(showCounts ? [{ key: 'containerCount', title: '在库条码数', width: 102, align: 'right' as const,
      render: (value: unknown) => displayCount(value) }] : []),
    { key: 'status', title: '状态', width: 76,
      render: v => <SoftStatusLabel label={STATUS_LABEL[v as number] ?? '未知'} tone={activeTone(Number(v) === 1)} /> },
  ]

  return (
    <>
      <BaseCrudPage<Location>
        title="库位管理"
        description="维护库位地址、容量和启停状态。"
        canCreate={can(PERMISSIONS.LOCATION_CREATE)}
        canEdit={can(PERMISSIONS.LOCATION_UPDATE)}
        canDelete={can(PERMISSIONS.LOCATION_DELETE)}
        columns={columns}
        queryKey={['locations', keyword, warehouseFilter, statusFilter, zoneFilter, showCounts]}
        listQuery={() => getLocationsApi({
          ...listFilters,
          pageSize: 20,
          page,
        })}
        recordUnit="个"
        deleteApi={(id) => deleteLocationApi(id, { skipGlobalError: true })}
        deleteMessage="库位被库存引用后不能删除；如需停用，请编辑并取消启用。"
        createLabel="新增库位"
        saveSuccessMessage={(editing) => editing ? '库位已保存' : '库位已创建'}
        formWidthClass="max-w-2xl"
        onOpen={handleOpen}
        canSubmit={() => !conflict && inspectLocation(form).ready}
        headerActions={
          <>
            <Button variant="outline" onClick={() => downloadExport('/export/locations', exportFilters).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          </>
        }
        renderActions={(row, helpers) => (
          <TableActionsMenu menuHeading={row.code}
            primaryLabel="打印"
            primaryVariant="outline"
            primaryDisabled={printMut.isPending && printMut.variables === row.id}
            onPrimaryClick={() => printMut.mutate(row.id)}
            items={[
              ...(can(PERMISSIONS.LOCATION_UPDATE) ? [{ label: '编辑', afterMenuClose: true, onClick: () => helpers.openEdit(row) }] : []),
              ...(can(PERMISSIONS.LOCATION_DELETE) ? [{
                label: '删除',
                destructive: true,
                separatorBefore: true,
                afterMenuClose: true,
                onClick: () => helpers.openDelete(row),
              }] : []),
            ]}
          />
        )}
        renderToolbar={<QueryChips chips={chips.map(({ key, label, onRemove }) => ({ key, text: label, onClear: onRemove }))} onClearAll={clearAll} />}
        renderForm={(_editing, _open, locked, markDirty) => (
          <LocationForm form={form} locked={locked} conflict={conflict} change={patch => {
            if (locked) return
            setForm(prev => ({ ...prev, ...patch }))
            markDirty?.()
          }} />
        )}
        submitForm={submitLocation}
      />
      <LocationQueryDialog
        open={queryOpen}
        initial={initialQuery}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </>
  )
}
