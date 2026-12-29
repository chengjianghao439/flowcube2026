import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
/**
 * 货架管理
 * 路由：/racks
 */
import { useMemo, useState } from 'react'
import { useQuery, useMutation } from '@tanstack/react-query'

import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { activeTone } from '@/lib/statusTone'
import { getRacksApi, createRackApi, updateRackApi, deleteRackApi, printRackLabelApi, scanRackHintApi } from '@/api/racks'
import { getWarehousesActiveApi } from '@/api/warehouses'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import type { TableColumn } from '@/types'
import type { Rack } from '@/types/racks'
import { RACK_STATUS_OPTIONS } from '@/types/racks'
import { getLocalPrintEnvironmentKind } from '@/lib/desktopLocalPrint'
import { printQueueFeedback, triggerPrintPoll } from '@/lib/printQueue'
import { downloadExport } from '@/lib/exportDownload'
import { QueryChips } from '@/components/shared/QueryChips'
import RackQueryDialog, { type RackQueryValues } from './RackQueryDialog'
import { useClientCapabilities } from '@/api/client-capabilities'
import { useWarehouseAreas } from '@/hooks/useWarehouseAreas'
import { WarehouseAreas } from './WarehouseAreas'
import BaseCrudPage from '@/components/shared/BaseCrudPage'

const defaultForm = {
  warehouseId: 0, areaId: 0, zone: '', code: '', name: '',
  maxLevels: 5, maxPositions: 10, status: 1, remark: '',
}

export default function RacksPage() {
  const capabilities = useClientCapabilities()
  return <RackList key={capabilities.ownerKey} capabilities={capabilities} />
}

function RackList({ capabilities }: { capabilities: ReturnType<typeof useClientCapabilities> }) {
  const { can } = usePermission()
  const [keyword, setKeyword] = useState('')
  const [warehouseFilter, setWarehouseFilter] = useState<number | null>(null)
  const [warehouseName, setWarehouseName] = useState('')
  const [zoneFilter, setZoneFilter] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const [form, setForm] = useState(defaultForm)
  const [manageAreas, setManageAreas] = useState(false)
  const supported = capabilities.supports('printerAreas')
  const legacy = capabilities.isLegacy()
  const areas = useWarehouseAreas(supported, capabilities.ownerKey)
  const choices = areas.data?.filter(a => a.warehouseId === form.warehouseId && a.status === 1) ?? []
  const areaReady = () => legacy ? capabilities.isLegacy() : capabilities.supports('printerAreas') && areas.isSuccess
    && (!choices.length ? !form.areaId : choices.some(a => a.id === form.areaId))
  const [scanRaw, setScanRaw] = useState('')
  const page = 1

  const { data: whData } = useQuery({
    queryKey: ['warehouses-simple', capabilities.ownerKey],
    queryFn: () => getWarehousesActiveApi().then(r => r ?? []),
  })

  // 打开弹窗时回填表单（新建=默认值，编辑=行数据）
  function handleOpen(editing: Rack | null) {
    if (editing) {
      setForm({
        warehouseId:  editing.warehouseId,
        areaId:       editing.areaId ?? 0,
        zone:         editing.zone ?? '',
        code:         editing.code,
        name:         editing.name ?? '',
        maxLevels:    editing.maxLevels,
        maxPositions: editing.maxPositions,
        status:       editing.status,
        remark:       editing.remark ?? '',
      })
    } else {
      setForm(defaultForm)
    }
    setScanRaw('')
  }

  // ── 查询弹窗筛选值 ──
  const initialQuery = useMemo<RackQueryValues>(() => ({
    keyword, warehouseId: warehouseFilter, warehouseName, zone: zoneFilter,
  }), [keyword, warehouseFilter, warehouseName, zoneFilter])
  function applyQuery(v: RackQueryValues) {
    setKeyword(v.keyword)
    setWarehouseFilter(v.warehouseId)
    setWarehouseName(v.warehouseName)
    setZoneFilter(v.zone)
    setQueryOpen(false)
  }
  function clearAll() { setKeyword(''); setWarehouseFilter(null); setWarehouseName(''); setZoneFilter('') }

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    keyword && { key: 'keyword', label: `关键字：${keyword}`, onRemove: () => setKeyword('') },
    warehouseFilter && { key: 'warehouse', label: `仓库：${warehouseName || (whData ?? []).find((w: { id: number; name: string }) => w.id === warehouseFilter)?.name || warehouseFilter}`, onRemove: () => { setWarehouseFilter(null); setWarehouseName('') } },
    zoneFilter && { key: 'zone', label: `区域：${zoneFilter}`, onRemove: () => setZoneFilter('') },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  // 扫码校验（新建弹窗内选填）
  const hintMut = useMutation({
    mutationFn: () =>
      scanRackHintApi({
        warehouseId: form.warehouseId,
        rackCode:    form.code,
        scanRaw:     scanRaw.trim(),
      }, { skipGlobalError: true }),
    onSuccess: (res) => {
      if (res.kind === 'binding' || res.kind === 'warn') toast.warning(res.message)
      else if (res.kind === 'invalid') toast.error(res.message)
      else toast.success(res.message)
    },
    onError: (e: unknown) =>
      toast.error(e instanceof Error && e.message ? e.message : '扫描校验失败'),
  })

  const printMut = useMutation({
    mutationFn: (id: number) => printRackLabelApi(id),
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

  const localPrintEnv = getLocalPrintEnvironmentKind()

  const columns: TableColumn<Rack>[] = [
    {
      key: 'barcode',
      title: '货架条码',
      width: 220,
      render: (v) =>
        v ? <span className="text-doc-code-strong">{v as string}</span> : <span className="text-muted-foreground">—</span>,
    },
    { key: 'code', title: '编码', width: 100 },
    { key: 'zone', title: '区域', width: 72, render: v => (v as string) || '—' },
    { key: 'name', title: '名称', width: 180, render: v => (v as string) || '—' },
    { key: 'warehouseName', title: '仓库', width: 140 },
    {
      key: 'status',
      title: '状态',
      width: 80,
      render: (_, row) => (
        <SoftStatusLabel label={row.status === 1 ? '启用' : '停用'} tone={activeTone(row.status === 1)} />
      ),
    },
  ]

  return (
    <>
      <BaseCrudPage<Rack>
        title="货架管理"
      description="维护货架位置、条码与标签。"
        notice={localPrintEnv === 'ok' ? '货架唯一条码（H）与标签打印。' : localPrintEnv === 'browser' ? '浏览器可提交打印任务。如需使用本机标签打印机，请打开极序 Flow 桌面客户端。' : '本机打印暂不可用。请退出后重新打开极序 Flow；若仍无法打印，请联系管理员。'}
        canCreate={can(PERMISSIONS.RACK_CREATE)}
      canEdit={can(PERMISSIONS.RACK_UPDATE)}
      canDelete={can(PERMISSIONS.RACK_DELETE)}
      columns={columns}
        queryKey={['racks', keyword, warehouseFilter, zoneFilter, capabilities.ownerKey]}
        listQuery={() =>
          getRacksApi({
            pageSize: 20,
            page,
            keyword,
            warehouseId: warehouseFilter ?? undefined,
            zone: zoneFilter || undefined,
          })
        }
        recordUnit="个"
        deleteApi={(id) => deleteRackApi(id, { skipGlobalError: true })}
        deleteMessage="货架被库位或库存引用后不能删除。"
        createLabel="新增货架"
        saveSuccessMessage={(editing) => editing ? '货架已保存' : '货架已创建'}
        formWidthClass="sm:max-w-2xl"
        onOpen={handleOpen}
        canSubmit={(editing) => !!form.code && (!!editing || !!form.warehouseId) && areaReady()}
        headerActions={
          <>
            {supported && can(PERMISSIONS.RACK_UPDATE) && <Button variant="outline" onClick={() => setManageAreas(true)}>区域管理</Button>}
            <Button variant="outline" onClick={() => downloadExport('/export/racks', {
              ...(keyword ? { keyword } : {}),
              ...(warehouseFilter ? { warehouseId: String(warehouseFilter) } : {}),
              ...(zoneFilter ? { zone: zoneFilter } : {}),
            }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          </>
        }
        renderToolbar={<QueryChips chips={chips.map(({ key, label, onRemove }) => ({ key, text: label, onClear: onRemove }))} onClearAll={clearAll} />}
        renderActions={(row, helpers) => (
          <TableActionsMenu menuHeading={row.code}
            primaryLabel="打印"
            primaryVariant="outline"
            primaryDisabled={!can(PERMISSIONS.RACK_PRINT_LABEL) || (printMut.isPending && printMut.variables === row.id)}
            onPrimaryClick={() => printMut.mutate(row.id)}
            items={[
              ...(can(PERMISSIONS.RACK_UPDATE) ? [{ label: '编辑', onClick: () => helpers.openEdit(row) }] : []),
              ...(can(PERMISSIONS.RACK_DELETE) ? [{
                label: '删除',
                destructive: true,
                separatorBefore: true,
                onClick: () => helpers.openDelete(row),
              }] : []),
            ]}
          />
        )}
        renderForm={(editing, _open, locked) => {
          const isEdit = !!editing
          return (
            <div className="space-y-4 py-2">
              <div className="space-y-2">
                <Label htmlFor="rack-warehouse">所属仓库 *</Label>
                {isEdit ? (
                  <Input id="rack-warehouse" value={editing?.warehouseName ?? ''} disabled className="bg-muted/50 text-sm" />
                ) : (
                  <WarehouseSelect cacheScope={capabilities.ownerKey}
                    id="rack-warehouse"
                    disabled={locked}
                    showReadStatus
                    placeholder="请选择仓库"
                    className="h-9 w-full"
                    value={form.warehouseId || null}
                    onChange={id => !locked && setForm(f => ({ ...f, warehouseId: id ?? 0, areaId: 0 }))}
                  />
                )}
              </div>

              {!isEdit && (
                <div className="space-y-2 rounded-lg border border-dashed border-border bg-muted/15 px-3 py-3">
                  <Label htmlFor="rack-scan" className="text-xs text-muted-foreground">扫码校验（选填）</Label>
                  <p className="text-xs text-muted-foreground">
                    填写仓库与货架编码后，可扫 H / P / I 或商品编码，检查条码冲突或在库绑定提示。
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      id="rack-scan"
                      value={scanRaw}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) => setScanRaw(e.target.value)}
                      placeholder="扫描或粘贴条码后回车"
                      className="font-mono text-sm"
                      onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
                        if (e.key === 'Enter' && scanRaw.trim()) {
                          e.preventDefault()
                          if (!form.warehouseId || !form.code.trim()) {
                            toast.warning('请先选择仓库并填写货架编码')
                            return
                          }
                          hintMut.mutate()
                        }
                      }}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      className="w-full shrink-0 sm:w-40"
                      disabled={hintMut.isPending || !form.warehouseId || !form.code.trim()}
                      onClick={() => {
                        const s = scanRaw.trim()
                        if (!s) { toast.warning('请先输入或扫描条码'); return }
                        if (!form.warehouseId || !form.code.trim()) {
                          toast.warning('请先选择仓库并填写货架编码')
                          return
                        }
                        hintMut.mutate()
                      }}
                    >
                      {hintMut.isPending ? '校验中…' : '校验'}
                    </Button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="rack-zone">{legacy ? '库区' : choices.length > 0 ? '区域 *' : '区域'}</Label>
                  {legacy ? <Input id="rack-zone" value={form.zone} disabled={locked} maxLength={20}
                    onChange={e => setForm(f => ({ ...f, zone: e.target.value }))} /> : <Select value={form.areaId ? String(form.areaId) : ''} disabled={locked || !choices.length}
                    onValueChange={id => setForm(f => ({ ...f, areaId: Number(id) }))}>
                    <SelectTrigger id="rack-zone" className="w-full">
                      <SelectValue placeholder={areas.isError ? '区域加载失败' : !form.warehouseId ? '请先选择仓库' : choices.length ? '请选择区域' : '未分区'} />
                    </SelectTrigger>
                    <SelectContent>{choices.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}</SelectContent>
                  </Select>}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="rack-code">货架编码 *</Label>
                  <Input id="rack-code"
                    value={form.code}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, code: e.target.value }))}
                    placeholder="A01"
                    maxLength={50}
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="rack-name">货架名称</Label>
                <Input id="rack-name"
                  value={form.name}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, name: e.target.value }))}
                  placeholder="货架名称（选填）"
                  maxLength={100}
                />
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="rack-maxLevels">最大层数</Label>
                  <Input id="rack-maxLevels"
                    type="number" min={1} max={99}
                    value={form.maxLevels}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, maxLevels: +e.target.value }))}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="rack-maxPositions">每层位数</Label>
                  <Input id="rack-maxPositions"
                    type="number" min={1} max={99}
                    value={form.maxPositions}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, maxPositions: +e.target.value }))}
                  />
                </div>
              </div>

              {isEdit && (
                <div className="space-y-2">
                  <Label htmlFor="rack-status">状态</Label>
                  <Select disabled={locked} value={String(form.status)} onValueChange={v => !locked && setForm(f => ({ ...f, status: +v }))}>
                    <SelectTrigger id="rack-status" className="h-9 w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {RACK_STATUS_OPTIONS.map(o => (
                        <SelectItem key={o.value} value={String(o.value)}>{o.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="space-y-2">
                <Label htmlFor="rack-remark">备注</Label>
                <Input id="rack-remark"
                  value={form.remark}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, remark: e.target.value }))}
                  placeholder="备注信息"
                />
              </div>
            </div>
          )
        }}
        submitForm={async (editing) => {
          if (!await capabilities.confirm(legacy ? 'legacy' : 'printerAreas') || !areaReady()) throw Error('区域信息已变化')
          const area = legacy ? { zone: editing ? form.zone : form.zone || undefined } : { areaId: form.areaId || null }
          if (editing) {
            return updateRackApi(editing.id, {
              ...area,
              code:         form.code         || undefined,
              name:         form.name,
              maxLevels:    form.maxLevels,
              maxPositions: form.maxPositions,
              status:       form.status,
              remark:       form.remark,
            }, { skipGlobalError: true })
          }
          return createRackApi({
            warehouseId:  form.warehouseId,
            ...area,
            code:         form.code,
            name:         form.name         || undefined,
            maxLevels:    form.maxLevels,
            maxPositions: form.maxPositions,
            remark:       form.remark       || undefined,
          }, { skipGlobalError: true })
        }}
      />
      {manageAreas && can(PERMISSIONS.RACK_UPDATE) && <WarehouseAreas capabilities={capabilities} initialWarehouseId={warehouseFilter} close={() => setManageAreas(false)} />}
      <RackQueryDialog cacheScope={capabilities.ownerKey}
        open={queryOpen}
        initial={initialQuery}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </>
  )
}
