import { QueryErrorState } from '@/components/shared/QueryErrorState'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { useQuery } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import { Check, Monitor } from 'lucide-react'
import { payloadClient as apiClient } from '@/api/client'
import { getEffectiveApiOrigin } from '@/config/api'
import { updatePrinterApi } from '@/hooks/usePrinters'
import { triggerPrintPoll } from '@/lib/printQueue'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
/**
 * 打印机管理页面
 * 路由：/settings/printers
 * 添加打印机：仅在极序 Flow 桌面端从本机系统已安装列表中选择（与系统「打印机」设置一致）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { toast } from '@/lib/toast'
import { isElectronRuntime } from '@/lib/platform'
import { ensureUniquePrinterCode, systemNameToPrinterCode } from '@/utils/printerCode'
import {
  normalizeSystemPrinterName,
  pickSystemPrinterRow,
  type SystemPrinterRow,
} from '@/utils/printerName'
import { formatPrinterSource } from '@/utils/displayFormatters'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { activeTone } from '@/lib/statusTone'
import type { TableColumn } from '@/types'
import {
  usePrinters,
  useCreatePrinter,
  useDeletePrinter,
  useTogglePrinterStatus,
  useUpdatePrinterClientAlias,
  type Printer,
} from '@/hooks/usePrinters'
import {
  usePrinterBindings, useBindPrinter, useUnbindPrinter,
  type BindingMap,
} from '@/hooks/usePrinterBindings'

/** 打印机硬件分类（与「绑定用途」独立：用途决定业务走哪台机；类型用于列表展示与无绑定时的兜底调度） */
const TYPE_LABEL: Record<number, string> = {
  1: '标签打印机',
  2: '面单打印机',
  3: 'A4打印机',
}


const BIND_TYPES = [
  { key: 'waybill', label: '电子面单', desc: '快递面单等' },
  { key: 'product_label', label: '产品条码', desc: '产品条码、PDA 产品标等' },
  { key: 'inventory_label', label: '库存标签', desc: '库存盘点、通用库存 ZPL' },
  { key: 'rack_label', label: '货架条码', desc: '货架位条码；未单独绑定时使用「库存标签」绑定' },
  { key: 'container_label', label: '库存条码', desc: '当前收货入库与库存单元共用；未单独绑定时使用「库存标签」绑定' },
  { key: 'package_label', label: '箱贴标签', desc: '打包完成箱贴；必须单独绑定，不使用其他标签用途兜底' },
  { key: 'pick_label', label: '取货标签', desc: '扫盒取货的取货码标签；未单独绑定时使用「库存标签」绑定' },
] as const

type BindType = (typeof BIND_TYPES)[number]['key']

interface BindDialogProps {
  printer: Printer
  bindings: BindingMap
  /** 已绑定本机时再次点击同项 → 解除绑定 */
  onToggleBind: (type: BindType, printer: Printer) => void
  busy: boolean
  onClose: () => void
}

function BindDialog({ printer, bindings, onToggleBind, busy, onClose }: BindDialogProps) {
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-2xl">
        <DialogHeader description={<>{printer.name} <span className="text-doc-code">({printer.code})</span> 与添加打印机时的「设备类型」不同：此处指定各业务场景使用的打印机。已绑定本项时再次点击可解除绑定。</>}><DialogTitle>绑定业务用途</DialogTitle></DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {BIND_TYPES.map(t => {
              const isBound = bindings[t.key]?.printer_code === printer.code
              const currentCode = bindings[t.key]?.printer_code
              return (
                <button
                  key={t.key}
                  type="button"
                  disabled={busy}
                  aria-pressed={isBound}
                  onClick={() => onToggleBind(t.key, printer)}
                  className={[
                    'w-full rounded-lg border px-4 py-3 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60',
                    isBound ? 'border-primary/40 bg-accent text-accent-foreground' : 'border-border hover:bg-muted/40',
                  ].join(' ')}
                >
                  <div className="font-medium">{t.label}</div>
                  <div className="mt-0.5 text-helper leading-snug">{t.desc}</div>
                  {currentCode && !isBound && (
                    <div className="mt-1 text-xs text-warning-ink">当前已绑：{currentCode}</div>
                  )}
                  {isBound && <div className="mt-1 flex items-center gap-1 text-xs font-medium text-primary"><Check className="h-3.5 w-3.5 shrink-0" aria-hidden />已绑定本机 · 再点解除</div>}
                </button>
              )
            })}
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function sourceBadgeLabel(source?: string) {
  if (source === 'client') return '打印客户端'
  if (source === 'local_desktop') return '本机'
  return '手动添加'
}

export default function PrintersPage() {
  const { can } = usePermission()
  const printerQuery = usePrinters()
  const { data: printers = [], isLoading, isSuccess, refetch: refetchPrinters } = printerQuery
  const canManagePrinters = can(PERMISSIONS.PRINT_PRINTER_MANAGE) && isSuccess
  const managePermissionRef = useRef(canManagePrinters)
  managePermissionRef.current = canManagePrinters
  const [showAddDialog, setShowAddDialog] = useState(false)
  const [systemList, setSystemList] = useState<SystemPrinterRow[]>([])
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [selectedName, setSelectedName] = useState<string>('')
  const [selectedWarehouseId, setWarehouseId] = useState<string>('')
  const [registering, setRegistering] = useState(false)
  const [addType, setAddType] = useState<1 | 2 | 3>(1)
  const [bindTarget, setBindTarget] = useState<Printer | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Printer | null>(null)
  const [aliasDraft, setAliasDraft] = useState<Record<string, string>>({})

  const isDesktop = isElectronRuntime()
  const canUseSystemPrinters =
    isDesktop && typeof window.flowcubeDesktop?.getSystemPrinters === 'function'

  const warehouseQuery = useQuery({
    queryKey: ['printers', 'registration-warehouses'],
    queryFn: () => apiClient.get<Array<{ id: number; name: string }>>('/printers/registration-warehouses', { skipGlobalError: true }),
    enabled: canUseSystemPrinters && canManagePrinters,
  })
  const registrationWarehouses = warehouseQuery.data
  const warehouseId = registrationWarehouses?.some(row => String(row.id) === selectedWarehouseId)
    ? selectedWarehouseId : registrationWarehouses?.length === 1 ? String(registrationWarehouses[0].id) : ''
  const warehouseReady = warehouseQuery.isSuccess && !!warehouseId

  async function registerThisDesktop() {
    if (!managePermissionRef.current || !warehouseReady) return
    const origin = getEffectiveApiOrigin()
    const bridge = window.flowcubeDesktop
    if (!origin || !bridge?.resetPrintClientIdentity || !bridge.setPrintClientCredential || !warehouseId) { toast.error('请升级桌面端并选择本机所属仓库'); return }
    setRegistering(true)
    try {
      const old = await bridge.getClientInfo?.()
      if (!managePermissionRef.current) return
      if (old) {
        try { await apiClient.post(`/printers/clients/${encodeURIComponent(old.clientId)}/revoke`, {}, { baseURL: `${origin}/api`, skipGlobalError: true }) }
        catch (e) {
          const failure = e as { status?: number; response?: { status?: number } }
          if ((failure.status ?? failure.response?.status) !== 404) throw e
        }
      }
      if (!managePermissionRef.current) return
      const info = await bridge.resetPrintClientIdentity()
      if (!managePermissionRef.current) return
      const result = await apiClient.post<{ credential: string }>('/printers/clients/register', { ...info, warehouseId: Number(warehouseId) }, { baseURL: `${origin}/api`, skipGlobalError: true })
      const saved = await bridge.setPrintClientCredential(origin, result.credential)
      window.dispatchEvent(new CustomEvent('flowcube:print-client-registered'))
      toast.success(saved.persisted ? '本机已注册，请将本机打印机关联到本机' : '本机已注册；系统安全存储不可用，重启后需重新注册')
      triggerPrintPoll()
    } catch (e) { toast.error(e instanceof Error ? e.message : '本机注册失败，请联系管理员') }
    finally { setRegistering(false) }
  }

  async function associateWithThisDesktop(printer: Printer) {
    if (!managePermissionRef.current || !warehouseReady) return
    const origin = getEffectiveApiOrigin()
    const bridge = window.flowcubeDesktop
    if (!bridge || !origin || !warehouseId || !await bridge.getPrintClientCredential?.(origin)) { toast.error('请先选择仓库并注册本机'); return }
    const info = await bridge.getClientInfo?.()
    const installed = await bridge.getSystemPrinters?.()
    if (!info || !pickSystemPrinterRow(installed ?? [], printer.name)) { toast.error('该打印机未安装在本机，不能关联'); return }
    try {
      if (!managePermissionRef.current) return
      await updatePrinterApi(printer.id, { clientId: info.clientId, warehouseId: Number(warehouseId) }, { skipGlobalError: true })
      await refetchPrinters(); triggerPrintPoll(); toast.success('已关联本机')
    } catch (e) { toast.error(e instanceof Error ? e.message : '关联失败') }
  }

  const existingCodes = useMemo(() => new Set(printers.map(p => p.code)), [printers])
  /** 与 RAW 打印侧规范化一致，避免「已添加」与系统枚举因 Unicode 不一致漏判 */
  const existingNamesNormalized = useMemo(
    () => new Set(printers.map(p => normalizeSystemPrinterName(p.name))),
    [printers],
  )

  const bindingQuery = usePrinterBindings()
  const bindings = bindingQuery.data ?? {}

  const loadSystemPrinters = useCallback(async () => {
    if (!canUseSystemPrinters) {
      setListError('请在极序 Flow 桌面客户端中打开本页，以读取本机已安装打印机。')
      setSystemList([])
      return
    }
    setListLoading(true)
    setListError(null)
    try {
      const raw = await window.flowcubeDesktop!.getSystemPrinters!()
      const list = (Array.isArray(raw) ? raw : []).filter(
        (p): p is SystemPrinterRow =>
          !!p &&
          typeof p.name === 'string' &&
          normalizeSystemPrinterName(p.name).length > 0,
      )
      setSystemList(list)
      setSelectedName(prev => {
        if (!prev) return ''
        return list.some(q => q.name === prev) ? prev : ''
      })
      if (!list.length) {
        setListError('未检测到本机打印机，请在系统设置中先安装打印机后再试。')
      }
    } catch {
      setListError('读取本机打印机失败，请重试。')
      setSystemList([])
    } finally {
      setListLoading(false)
    }
  }, [canUseSystemPrinters])

  useEffect(() => {
    if (showAddDialog && canUseSystemPrinters) {
      void loadSystemPrinters()
      setSelectedName('')
      setAddType(1)
    }
  }, [showAddDialog, canUseSystemPrinters, loadSystemPrinters])

  const addPrinter = useCreatePrinter()

  const del = useDeletePrinter()

  const toggleStatus = useTogglePrinterStatus()

  const bindMutation = useBindPrinter()
  const unbindMutation = useUnbindPrinter()

  const bindBusy = bindMutation.isPending || unbindMutation.isPending

  function togglePrinterBinding(type: BindType, printer: Printer) {
    if (!managePermissionRef.current || !bindingQuery.isSuccess) return
    const row = bindings[type]
    const isBoundHere = row?.printer_code === printer.code
    if (isBoundHere) {
      unbindMutation.mutate(type, {
        onSuccess: () => toast.success(`已解除「${BIND_TYPES.find(t => t.key === type)?.label}」绑定`),
        onError: (e: unknown) => toast.error(e instanceof Error && e.message ? e.message : '解除绑定失败'),
      })
    } else {
      bindMutation.mutate({ type, printerId: printer.id }, {
        onSuccess: () => toast.success(`已绑定 ${printer.code} → ${BIND_TYPES.find(t => t.key === type)?.label}`),
        onError: (e: unknown) => toast.error(e instanceof Error && e.message ? e.message : '绑定失败'),
      })
    }
  }

  const aliasMutation = useUpdatePrinterClientAlias()

  function getBoundLabels(code: string): string {
    return BIND_TYPES.filter(t => bindings[t.key]?.printer_code === code).map(t => t.label).join(' / ')
  }

  function getDeviceName(p: Printer): string {
    return p.clientAliasName || p.clientHostname || p.clientId || '—'
  }

  function saveAlias(p: Printer) {
    if (!p.clientId || !managePermissionRef.current) return
    const aliasName = (aliasDraft[p.clientId] ?? p.clientAliasName ?? '').trim()
    aliasMutation.mutate({ clientId: p.clientId, aliasName }, {
      onSuccess: () => toast.success('设备名称已更新'),
      onError: (e: unknown) => toast.error(e instanceof Error && e.message ? e.message : '更新设备名称失败'),
    })
  }

  async function confirmAddFromSystem() {
    if (!managePermissionRef.current) return
    if (!canUseSystemPrinters || !selectedName) {
      toast.error('请选择本机打印机')
      return
    }
    let fresh: SystemPrinterRow[] = []
    try {
      fresh = await window.flowcubeDesktop!.getSystemPrinters!()
    } catch {
      toast.error('无法再次确认本机打印机列表，请重试')
      return
    }
    const picked = pickSystemPrinterRow(fresh, selectedName)
    if (!picked) {
      toast.error('所选打印机不在当前系统已安装列表中，请重新选择或刷新列表')
      return
    }
    const name = picked.name
    const baseCode = systemNameToPrinterCode(name)
    const code = ensureUniquePrinterCode(baseCode, existingCodes)
    const description = `本机系统打印机`
    const origin = getEffectiveApiOrigin()
    if (!warehouseReady || !origin || !await window.flowcubeDesktop?.getPrintClientCredential?.(origin)) { toast.error('请先选择仓库并注册本机'); return }
    const clientInfo = await window.flowcubeDesktop?.getClientInfo?.().catch(() => null)
    if (!managePermissionRef.current) return
    addPrinter.mutate({
      name,
      code,
      type: addType,
      description,
      clientId: clientInfo?.clientId ?? null,
      warehouseId: Number(warehouseId),
    } as { name: string; code: string; type: number; description: string | null; clientId?: string | null; warehouseId?: number | null }, {
      onSuccess: () => {
        toast.success('已添加')
        setShowAddDialog(false)
        setSelectedName('')
      },
      onError: (e: unknown) => toast.error(e instanceof Error && e.message ? e.message : '添加失败'),
    })
  }

  function openAddDialog() {
    if (!managePermissionRef.current) return
    if (!canUseSystemPrinters) {
      toast.error('添加打印机需在 极序 Flow 桌面客户端中操作，这样系统才能读取到本机已安装的打印机。')
      return
    }
    setShowAddDialog(true)
  }

  const selectableSystemPrinters = useMemo(() => {
    return systemList.map(row => ({
      ...row,
      alreadyInErp: existingNamesNormalized.has(normalizeSystemPrinterName(row.name)),
    }))
  }, [systemList, existingNamesNormalized])

  const cols: TableColumn<Printer>[] = [
    {
      key: 'name', title: '名称', width: 180,
      render: (_, p) => (
        <span className="font-medium text-foreground">
          {p.name}
          {p.description && <span className="ml-2 text-helper">{p.description}</span>}
        </span>
      ),
    },
    { key: 'code', title: '编码', width: 130, render: v => <span className="text-doc-code-muted">{String(v)}</span> },
    {
      key: 'typeName', title: '类型', width: 110,
      render: (_, p) => <SoftStatusLabel label={TYPE_LABEL[p.type]} tone="info" />,
    },
    {
      key: 'status', title: '状态', width: 90,
      render: (_, p) => (
        <SoftStatusLabel
          label={p.status === 1 ? '在线' : '离线'}
          tone={activeTone(p.status === 1)}
          title={canManagePrinters ? '点击切换在线/离线状态' : undefined}
          onClick={canManagePrinters && !toggleStatus.isPending ? () => { if (managePermissionRef.current && !toggleStatus.isPending) toggleStatus.mutate(p) } : undefined}
        />
      ),
    },
    {
      key: 'source', title: '来源', width: 110,
      render: (_, p) => (
        <SoftStatusLabel
          label={formatPrinterSource(p.source) || sourceBadgeLabel(p.source)}
          tone={p.source === 'client' ? 'success' : p.source === 'local_desktop' ? 'info' : 'draft'}
          title={p.source ? `原始来源：${p.source}` : undefined}
        />
      ),
    },
    {
      key: 'clientId', title: '所属设备', width: 240,
      render: (_, p) => p.clientId ? (
        <div className="space-y-1">
          <div className="flex items-start gap-2 font-medium text-foreground"><Monitor className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden /><span className="min-w-0">{getDeviceName(p)}</span></div>
          {canManagePrinters && <div className="flex items-center gap-2">
            <Input
              className="h-8 w-32"
              aria-label={`设备别名 ${getDeviceName(p)}`}
              placeholder={p.clientHostname || p.clientId}
              value={aliasDraft[p.clientId] ?? p.clientAliasName ?? ''}
              onChange={e => setAliasDraft(s => ({ ...s, [p.clientId!]: e.target.value }))}
            />
            <Button size="sm" variant="outline" onClick={() => saveAlias(p)} disabled={aliasMutation.isPending}>
              {aliasMutation.isPending && aliasMutation.variables?.clientId === p.clientId ? '保存中…' : '保存'}
            </Button>
          </div>}
        </div>
      ) : <span className="text-muted-foreground">—</span>,
    },
    {
      key: 'bindings', title: '绑定', width: 160,
      render: (_, p) => <span className="text-xs text-info-ink">{getBoundLabels(p.code) || '—'}</span>,
    },
    {
      key: 'id', title: '操作', width: 100,
      render: (_, p) => canManagePrinters ? <TableActionsMenu primaryVariant="outline" primaryLabel="绑定用途" primaryDisabled={!bindingQuery.isSuccess} menuDisabled={false} rowLabel={p.name}
        onPrimaryClick={() => setBindTarget(p)} items={[
          ...(canUseSystemPrinters ? [{ label: '关联本机', disabled: registering || !warehouseReady, onClick: () => { void associateWithThisDesktop(p) } }] : []),
          { label: '删除', destructive: true, afterMenuClose: true, onClick: () => setDeleteTarget(p) },
        ]} /> : null,
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader title="打印机管理"
        description={canUseSystemPrinters ? '核对打印设备、用途与任务绑定。' : isDesktop ? '本机打印机读取暂不可用，请重新打开极序 Flow；若仍无法读取，请联系管理员。' : '如需添加本机打印机，请在极序 Flow 桌面客户端打开本页。'}  actions={canManagePrinters ? <Button disabled={registering} onClick={openAddDialog}>添加打印机</Button> : undefined} />

      {canUseSystemPrinters ? (
        <div className="rounded-lg border border-border bg-card p-4">
          <h2 className="text-card-title">本机标签打印机</h2>
          {canManagePrinters && <div className="mt-3 flex items-center gap-3">
            <Select value={warehouseId} onValueChange={setWarehouseId}>
              <SelectTrigger aria-label="本机所属仓库" className="w-48"><SelectValue placeholder="本机所属仓库" /></SelectTrigger>
              <SelectContent>{registrationWarehouses?.map(w => <SelectItem key={w.id} value={String(w.id)}>{w.name}</SelectItem>)}</SelectContent>
            </Select>
            <Button variant="outline" disabled={registering || !warehouseReady} onClick={() => { void registerThisDesktop() }}>{registering ? '注册中…' : '重新注册本机'}</Button>
          </div>}
          {warehouseQuery.isError && <QueryErrorState error={warehouseQuery.error} onRetry={warehouseQuery.refetch} title="可注册仓库加载失败" />}
          <p className="mt-2 text-helper">重新注册会撤销本机旧凭据；请将已有本机打印机逐台点击「关联本机」。已领取任务需先人工核对原打印结果。</p>
          <p className="mt-2 text-muted-body leading-relaxed">
            点击「添加打印机」选择本机已安装的设备，再绑定标签用途。打印机名称需与系统中的名称保持一致。
          </p>
        </div>
      ) : null}

      <Dialog open={showAddDialog && canManagePrinters} onOpenChange={open => { if (!open && addPrinter.isPending) return; setShowAddDialog(open) }}>
        <DialogContent className="fc-form-dialog sm:max-w-2xl">
          <DialogHeader description="仅可选择当前操作系统中已安装的打印机（与「设置 → 打印机」列表一致）。浏览器中无法枚举本机设备，请使用桌面客户端。">
            <DialogTitle>从本机添加打印机</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
            <div className="space-y-4">
              {listLoading && <p role="status" className="text-muted-body">正在加载本机打印机…</p>}
              {listError && <p role="alert" className="text-sm text-destructive-ink">{listError}</p>}
              {!listLoading && !listError && systemList.length > 0 && (
                <>
                  <div>
                    <Label htmlFor="system-printer-name" className="text-label mb-1 block">本机打印机 <span className="text-destructive-ink">*</span></Label>
                    <Select value={selectedName} onValueChange={setSelectedName}>
                      <SelectTrigger id="system-printer-name">
                        <SelectValue placeholder="请选择" />
                      </SelectTrigger>
                      <SelectContent>
                        {selectableSystemPrinters.map(p => (
                          <SelectItem key={p.name} value={p.name} disabled={p.alreadyInErp}>
                            {p.displayName || p.name}
                            {p.isDefault ? ' （默认）' : ''}
                            {p.alreadyInErp ? ' — 已在系统中' : ''}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <Label htmlFor="system-printer-type" className="text-label mb-1 block">设备类型 <span className="text-destructive-ink">*</span></Label>
                    <Select value={String(addType)} onValueChange={v => setAddType(+v as 1 | 2 | 3)}>
                      <SelectTrigger id="system-printer-type">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="1">标签打印机（ZPL 热敏等）</SelectItem>
                        <SelectItem value="2">面单打印机</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="mt-1.5 text-helper leading-relaxed">
                      此为硬件分类，与下方列表中的「绑定用途」无关。实际打印所用的打印机请在添加后使用「绑定用途」指定（如产品条码、货架条码等）。
                      打印链路统一使用 ZPL 指令，A4 / 文档打印机无法参与，故不在此列出。
                    </p>
                  </div>
                  <p className="text-helper">
                    保存时将自动生成符合规则的编码，并与列表中已有编码去重。
                  </p>
                </>
              )}
              {!listLoading && canUseSystemPrinters && systemList.length === 0 && !listError && (
                <p className="text-muted-body">暂无数据，请点击刷新重试。</p>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={addPrinter.isPending} onClick={() => setShowAddDialog(false)}>取消</Button>
            <Button type="button" variant="outline" onClick={() => void loadSystemPrinters()} disabled={listLoading}>
              {listLoading ? '刷新中…' : '刷新列表'}
            </Button>
            <Button
              type="button"
              onClick={() => void confirmAddFromSystem()}
              disabled={
                !warehouseReady || addPrinter.isPending ||
                listLoading ||
                !selectedName ||
                selectableSystemPrinters.find(p => p.name === selectedName)?.alreadyInErp === true
              }
            >
              {addPrinter.isPending ? '添加中…' : '确认添加'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {bindingQuery.isError && <QueryErrorState error={bindingQuery.error} onRetry={bindingQuery.refetch} title="打印用途绑定加载失败" />}
      {printerQuery.isError ? <QueryErrorState error={printerQuery.error} onRetry={printerQuery.refetch} title="打印机列表加载失败" /> : <DataTable fluid columnStorageKey="settings-printers" scrollLabel="打印机表格" virtualized columns={cols} data={printers} loading={isLoading} isFetching={printerQuery.isFetching} rowKey="id" emptyText="暂无打印机" />}
      {isSuccess && <ListSummary total={printers.length} unit="台" />}

      {bindTarget && canManagePrinters && bindingQuery.isSuccess && (
        <BindDialog
          printer={bindTarget}
          bindings={bindings}
          busy={bindBusy}
          onToggleBind={(type, printer) => togglePrinterBinding(type, printer)}
          onClose={() => setBindTarget(null)}
        />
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
            onSuccess: () => { toast.success('已删除'); setDeleteTarget(null) },
            onError: (e: unknown) => toast.error(e instanceof Error && e.message ? e.message : '删除失败'),
          })
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
