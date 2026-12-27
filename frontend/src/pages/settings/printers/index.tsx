import { QueryErrorState } from '@/components/shared/QueryErrorState'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import PageHeader from '@/components/shared/PageHeader'
import { Monitor } from 'lucide-react'
import { useClientCapabilities } from '@/api/client-capabilities'
import { usePrinterRoutes } from '@/hooks/usePrinterBindings'
import { useWarehouseAreas } from '@/hooks/useWarehouseAreas'
import { purposes } from './bindLocal'
import BindingDialog from './BindingDialog'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useContext, useRef, useState } from 'react'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { toast } from '@/lib/toast'
import { isElectronRuntime } from '@/lib/platform'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { activeTone } from '@/lib/statusTone'
import type { TableColumn } from '@/types'
import {
  PRINT_MODE_LABELS,
  PRINT_MODE_OPTIONS,
  usePrinters,
  useDeletePrinter,
  useTogglePrinterStatus,
  useUpdatePrinterClientAlias,
  useUpdatePrinterMode,
  useTestPrintPrinter,
  type Printer,
  type PrinterPrintMode,
} from '@/hooks/usePrinters'
const TYPE_LABEL: Record<number, string> = { 1: '标签打印机', 2: '面单打印机', 3: 'A4打印机' }

export default function PrintersPage() {
  const capabilities = useClientCapabilities()
  return <PrinterList key={capabilities.ownerKey} capabilities={capabilities} />
}

function PrinterList({ capabilities }: { capabilities: ReturnType<typeof useClientCapabilities> }) {
  const { can } = usePermission()
  const printerQuery = usePrinters(capabilities.ownerKey)
  const { data: printers = [], isLoading, isSuccess } = printerQuery
  const canManagePrinters = can(PERMISSIONS.PRINT_PRINTER_VIEW) && can(PERMISSIONS.PRINT_PRINTER_MANAGE) && !!printerQuery.data
  const managePermissionRef = useRef(canManagePrinters)
  managePermissionRef.current = canManagePrinters
  const [dialog, setDialog] = useState<{ printer?: Printer; local: boolean } | null>(null)
  const supportsAreas = capabilities.supports('printerAreas')
  const bindingQuery = usePrinterRoutes(capabilities.ownerKey)
  const areaQuery = useWarehouseAreas(supportsAreas, capabilities.ownerKey)
  const complete = (routes: typeof bindingQuery.data) => routes?.every(r => r.warehouse_id === 0
    || (Object.hasOwn(purposes, r.print_type) && (r.area_ids === null
      || (Array.isArray(r.area_ids) && r.area_ids.length > 0 && r.area_ids.every(id => Number.isSafeInteger(id) && id > 0)))))
  const ready = supportsAreas && bindingQuery.isSuccess && areaQuery.isSuccess && complete(bindingQuery.data) === true
  const [opening, setOpening] = useState(false)
  async function openBinding(printer: Printer, local: boolean) {
    if (!ready || opening || !managePermissionRef.current) return
    setOpening(true)
    try {
      // 打印机列表会轮询，新出现的设备可能尚未进入旧用途快照。
      const result = await bindingQuery.refetch()
      if (result.isSuccess && complete(result.data) && managePermissionRef.current && capabilities.supports('printerAreas')) {
        setDialog({ printer, local })
      }
    } finally { setOpening(false) }
  }
  const routesFor = (p: Printer) => (bindingQuery.data ?? []).filter(row => row.printer_id === p.id)
  const del = useDeletePrinter()
  const toggleStatus = useTogglePrinterStatus()
  const updateMode = useUpdatePrinterMode()
  const testPrint = useTestPrintPrinter()
  const [deleteTarget, setDeleteTarget] = useState<Printer | null>(null)
  const [rename, setRename] = useState<{ clientId: string; hostname: string; name: string; initialName: string } | null>(null)
  const [modeDialog, setModeDialog] = useState<{ printer: Printer; mode: PrinterPrintMode; initialMode: PrinterPrintMode } | null>(null)

  const isDesktop = isElectronRuntime()
  const canUseSystemPrinters =
    isDesktop && typeof window.flowcubeDesktop?.getSystemPrinters === 'function'

  const aliasMutation = useUpdatePrinterClientAlias()
  useDirtyGuard(
    useContext(TabPathContext),
    (!!rename && canManagePrinters && (aliasMutation.isPending || rename.name !== rename.initialName))
      || (!!modeDialog && canManagePrinters && (updateMode.isPending || modeDialog.mode !== modeDialog.initialMode)),
  )

  function getDeviceName(p: Printer): string {
    return p.clientAliasName || p.clientHostname || p.clientId || '—'
  }

  function saveAlias() {
    if (!rename || !managePermissionRef.current || aliasMutation.isPending) return
    aliasMutation.mutate({ clientId: rename.clientId, aliasName: rename.name.trim() }, {
      onSuccess: () => setRename(null),
      onError: (e: unknown) => toast.error(e instanceof Error ? e.message : '更新电脑名称失败'),
    })
  }

  function savePrintMode() {
    if (!modeDialog || !managePermissionRef.current || updateMode.isPending) return
    updateMode.mutate({ id: modeDialog.printer.id, printMode: modeDialog.mode }, {
      onSuccess: () => {
        toast.success(`已切换为「${PRINT_MODE_LABELS[modeDialog.mode]}」`)
        setModeDialog(null)
      },
      onError: (e: unknown) => toast.error(e instanceof Error ? e.message : '更新打印模式失败'),
    })
  }

  function triggerTestPrint(p: Printer) {
    if (!managePermissionRef.current || testPrint.isPending) return
    testPrint.mutate(p.id, {
      onSuccess: (res) => {
        if (!res) return
        if (res.replayed) {
          toast.warning('已查到原测试任务，本次没有再次送印，请核对队列和出纸情况')
          return
        }
        const modeText = PRINT_MODE_LABELS[res.printMode] ?? res.printMode
        if (res.online) {
          toast.success(`测试标签已提交（${modeText}），请观察打印机出纸`)
        } else {
          toast.warning(`测试标签已入队（${modeText}），所属电脑离线，请在上线后核对队列和出纸情况`)
        }
      },
      onError: (e: unknown) => toast.error(e instanceof Error ? e.message : '测试打印提交失败'),
    })
  }

  const cols: TableColumn<Printer>[] = [
    { key: 'name', title: '打印机', width: 190, render: (_, p) => {
      const modeLabel = p.type === 3 ? null : PRINT_MODE_LABELS[p.printMode ?? 'driver']
      return (
        <div className="break-all"><div className="font-medium">{p.name}</div>
          <div className="text-helper">{[TYPE_LABEL[p.type], modeLabel, p.description].filter(Boolean).join(' · ')}</div></div>
      )
    } },
    { key: 'warehouseName', title: '所属仓库', width: 120, render: (_, p) => p.warehouseName || (p.warehouseId ? `仓库 #${p.warehouseId}` : '—') },
    {
      key: 'clientId', title: '所属电脑', width: 168,
      render: (_, p) => p.clientId ? (
        <div className="flex items-start gap-2 font-medium"><Monitor className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0">{getDeviceName(p)}</span>
        </div>
      ) : <span className="text-muted-foreground">—</span>,
    },
    { key: 'bindings', title: '用途与区域', width: 240, render: (_, p) => (
      <div className="space-y-1 text-sm">
        {!routesFor(p).length && '—'}
        {routesFor(p).map(r => (
          <div key={r.warehouse_id + r.print_type} className="break-words">
            {purposes[r.print_type] ?? r.print_type}
            {r.warehouse_id === 0 ? ' · 默认绑定' : supportsAreas && (
              r.area_ids === null ? ' · 全部区域' : Array.isArray(r.area_ids) && r.area_ids.length > 0
                ? ' · ' + r.area_ids.map(id => areaQuery.data?.find(a => a.id === id)?.name || '—').join('、') : null
            )}
          </div>
        ))}
      </div>
    ) },
    { key: 'status', title: '状态', width: 112, render: (_, p) => (
      <SoftStatusLabel label={p.status !== 1 ? '已停用' : printerQuery.isError || typeof p.online !== 'boolean' ? '状态未知' : p.online ? '电脑在线' : '电脑离线'} tone={activeTone(!printerQuery.isError && !!p.online && p.status === 1)} />
    ) },
    { key: 'id', title: '操作', width: 120, render: (_, p) => canManagePrinters ? (
      <TableActionsMenu primaryVariant="outline" primaryLabel="绑定用途" menuDisabled={false} primaryDisabled={!ready || opening || !p.clientId || !p.warehouseId || p.type === 3}
        rowLabel={p.name} onPrimaryClick={() => void openBinding(p, false)} items={[
          ...(p.type !== 3 && p.clientId ? [{ label: '测试打印', disabled: p.status !== 1 || testPrint.isPending, onClick: () => triggerTestPrint(p) }] : []),
          ...(p.type !== 3 ? [{ label: '打印模式', afterMenuClose: true, onClick: () => {
            if (!managePermissionRef.current) return
            const cur = p.printMode ?? 'driver'
            setModeDialog({ printer: p, mode: cur, initialMode: cur })
          } }] : []),
          ...(p.clientId ? [{ label: '修改电脑名称', afterMenuClose: true, onClick: () => {
            if (managePermissionRef.current && p.clientId) setRename({ clientId: p.clientId, hostname: p.clientHostname || p.clientId, name: p.clientAliasName ?? '', initialName: p.clientAliasName ?? '' })
          } }] : []),
          ...(supportsAreas && canUseSystemPrinters ? [{ label: '重新绑定到本机', disabled: !ready || opening, afterMenuClose: true,
            onClick: () => void openBinding(p, true) }] : []),
          { label: p.status === 1 ? '停用' : '启用', disabled: toggleStatus.isPending, onClick: () => {
            if (managePermissionRef.current) toggleStatus.mutate(p, { onSuccess: result => { if (result?.warning) toast.warning(result.warning) } })
          } },
          { label: '删除', destructive: true, afterMenuClose: true, onClick: () => setDeleteTarget(p) },
        ]} />
    ) : null },
  ]

  return (
    <div className="space-y-4">
      <PageHeader title="打印机管理" description="按仓库、用途和区域分配打印任务。" actions={canManagePrinters && supportsAreas && canUseSystemPrinters ?
        <Button disabled={!ready || opening} onClick={() => setDialog({ local: true })}>绑定打印机</Button> : undefined} />
      {supportsAreas && areaQuery.isError && <QueryErrorState error={areaQuery.error} onRetry={areaQuery.refetch} title="区域加载失败" />}
      {bindingQuery.isError && <QueryErrorState error={bindingQuery.error} onRetry={bindingQuery.refetch} title="打印用途绑定加载失败" />}
      {printerQuery.isError && <QueryErrorState error={printerQuery.error} onRetry={printerQuery.refetch} title="打印机列表加载失败" />}
      {(!printerQuery.isError || printerQuery.data) && <DataTable fluid columnStorageKey="settings-printers" scrollLabel="打印机表格" virtualized columns={cols} data={printers} loading={isLoading} isFetching={printerQuery.isFetching} rowKey="id" emptyText="暂无打印机" />}
      {isSuccess && <ListSummary total={printers.length} unit="台" />}

      {dialog && canManagePrinters && (
        <BindingDialog {...dialog} ownerKey={capabilities.ownerKey}
          confirm={() => capabilities.confirm('printerAreas')}
          canSave={() => ready && managePermissionRef.current && capabilities.supports('printerAreas')}
          error={capabilities.error ?? bindingQuery.error ?? areaQuery.error} retry={async () => {
            await capabilities.refetch()
            if (bindingQuery.isError) await bindingQuery.refetch()
            if (areaQuery.isError) await areaQuery.refetch()
          }} areas={areaQuery.data ?? []} onClose={() => setDialog(null)}
          initial={dialog.printer ? routesFor(dialog.printer).filter(r => r.warehouse_id === dialog.printer?.warehouseId)
            .map(r => ({ type: r.print_type, areaIds: r.area_ids })) : []} />
      )}

      {rename && canManagePrinters && (
        <Dialog open onOpenChange={open => { if (!open && !aliasMutation.isPending) setRename(null) }}>
          <DialogContent className="fc-form-dialog sm:max-w-sm">
            <DialogHeader description={rename.hostname}><DialogTitle>修改电脑名称</DialogTitle></DialogHeader>
            <form id="rename-printer-computer" className="fc-form-dialog-body" onSubmit={event => { event.preventDefault(); saveAlias() }}>
              <Input aria-label="电脑名称" maxLength={100} placeholder={rename.hostname}
                value={rename.name} disabled={aliasMutation.isPending}
                onChange={event => setRename({ ...rename, name: event.target.value })} />
            </form>
            <DialogFooter>
              <Button variant="outline" disabled={aliasMutation.isPending} onClick={() => setRename(null)}>取消</Button>
              <Button type="submit" form="rename-printer-computer" loading={aliasMutation.isPending}>保存</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {modeDialog && canManagePrinters && (
        <Dialog open onOpenChange={open => { if (!open && !updateMode.isPending) setModeDialog(null) }}>
          <DialogContent className="fc-form-dialog sm:max-w-md">
            <DialogHeader description={[modeDialog.printer.name, modeDialog.printer.warehouseName].filter(Boolean).join(' · ')}>
              <DialogTitle>切换打印模式</DialogTitle>
            </DialogHeader>
            <div className="fc-form-dialog-body space-y-3">
              <div className="space-y-2">
                <Label htmlFor="switch-printer-mode">打印模式</Label>
                <Select value={modeDialog.mode} disabled={updateMode.isPending}
                  onValueChange={v => setModeDialog(cur => cur ? { ...cur, mode: v as PrinterPrintMode } : null)}>
                  <SelectTrigger id="switch-printer-mode" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {PRINT_MODE_OPTIONS.map(opt => <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>)}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {PRINT_MODE_OPTIONS.find(opt => opt.value === modeDialog.mode)?.hint}
                </p>
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={updateMode.isPending} onClick={() => setModeDialog(null)}>取消</Button>
              <Button type="button" loading={updateMode.isPending} onClick={savePrintMode}>保存</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      <ConfirmDialog
        open={!!deleteTarget && canManagePrinters}
        title="确认删除"
        description={deleteTarget ? `确定删除打印机「${deleteTarget.name}」(${deleteTarget.code})？` : ''}
        variant="destructive"
        confirmText="删除"
        loading={del.isPending}
        onConfirm={() => {
          if (!deleteTarget || !managePermissionRef.current) return
          del.mutate(deleteTarget.id, {
            onSuccess: data => { if (data?.warning) toast.warning(data.warning); else toast.success('已删除'); void bindingQuery.refetch(); setDeleteTarget(null) },
            onError: (e: unknown) => toast.error(e instanceof Error && e.message ? e.message : '删除失败'),
          })
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
