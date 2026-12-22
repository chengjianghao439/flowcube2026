import { useContext, useEffect, useRef, useState } from 'react'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { payloadClient as api } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Label } from '@/components/ui/label'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { useAuthStore } from '@/store/authStore'
import { normalizeSystemPrinterName } from '@/utils/printerName'
import { PRINT_MODE_OPTIONS, type Printer, type PrinterPrintMode } from '@/hooks/usePrinters'
import { createRequestKey, withRequestKeyHeaders } from '@/lib/requestKey'
import { toast } from '@/lib/toast'
import type { WarehouseArea } from '@/hooks/useWarehouseAreas'
import { bindLocal, purposes, type PrinterUse } from './bindLocal'

type Props = {
  printer?: Printer
  local: boolean
  ownerKey: string
  confirm: () => Promise<boolean>
  canSave: () => boolean
  error: Error | null
  retry: () => Promise<void>
  initial: PrinterUse[]
  areas: WarehouseArea[]
  onClose: () => void
}

export default function BindingDialog({ printer, local, initial, areas, ownerKey, confirm, canSave, error, retry, onClose }: Props) {
  const [uses, setUses] = useState(initial)
  const [selected, setSelected] = useState(printer?.warehouseId ?? 0)
  const [name, setName] = useState('')
  const [type, setType] = useState(printer?.type === 2 ? 2 : 1)
  const initialPrintMode: PrinterPrintMode = printer?.printMode ?? 'driver'
  const [printMode, setPrintMode] = useState<PrinterPrintMode>(initialPrintMode)
  const [busy, setBusy] = useState(false)
  const originalUses = useRef(initial)
  const usesChanged = JSON.stringify(uses) !== JSON.stringify(originalUses.current)
  useDirtyGuard(useContext(TabPathContext), busy || name !== '' || selected !== (printer?.warehouseId ?? 0)
    || type !== (printer?.type === 2 ? 2 : 1) || printMode !== initialPrintMode || usesChanged)
  const cache = useQueryClient()
  const mounted = useRef(false)
  const userId = useAuthStore(s => s.user?.id)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const warehouses = useQuery({
    queryKey: ['printers', 'registration-warehouses', userId, ownerKey],
    queryFn: () => api.get<Array<{ id: number; name: string }>>('/printers/registration-warehouses', { skipGlobalError: true }),
    enabled: local,
  })
  const system = useQuery({
    queryKey: ['local-printer-names', userId, ownerKey],
    enabled: local,
    gcTime: 0,
    queryFn: async () => {
      const devices = await window.flowcubeDesktop?.getSystemPrinters?.()
      return [...new Set((devices ?? []).map(p => normalizeSystemPrinterName(p.name)).filter(Boolean))]
    },
  })
  const warehouseId = selected || (warehouses.data?.length === 1 ? warehouses.data[0].id : 0)
  const options = areas.filter(a => a.warehouseId === warehouseId && a.status === 1)
  const names = system.data ?? []
  const currentName = name || (printer && names.includes(printer.name) ? printer.name : names.length === 1 ? names[0] : '')
  const valid = canSave() && (local || usesChanged) && warehouseId && (!local || (warehouses.data?.some(w => w.id === warehouseId)
    && system.isSuccess && names.includes(currentName) && uses.length > 0))
    && uses.every(u => u.areaIds === null || (u.areaIds.length > 0 && u.areaIds.every(id => options.some(a => a.id === id))))
  const apply = async () => {
    const authorized = () => mounted.current && canSave() && useAuthStore.getState().user?.id === userId
    if (!valid || busy || !authorized()) return
    setBusy(true)
    try {
      if (!await confirm() || !authorized()) return
      const expectedBinding = printer ? {
        name: printer.name, type: printer.type,
        ...(printer.printMode ? { printMode: printer.printMode } : {}),
        clientId: printer.clientId ?? null,
        warehouseId: printer.warehouseId ?? null, uses: originalUses.current,
      } : undefined
      const result = local
        ? await bindLocal({ printerId: printer?.id, warehouseId, type, printMode, name: currentName, uses, expectedBinding }, authorized)
        : await api.put<{ warning?: string }>(`/printers/${printer!.id}/uses`, { uses, expectedBinding },
          { skipGlobalError: true, headers: withRequestKeyHeaders(createRequestKey('printer-uses')) })
      if (!authorized()) return
      if (local) {
        const reusedClientId = result && 'reusedClientId' in result ? result.reusedClientId : undefined
        window.dispatchEvent(new CustomEvent('flowcube:print-client-registered', { detail: { reusedClientId } }))
      }
      if (result?.warning) toast.warning(result.warning)
      await Promise.all(['printer-bindings', 'printers'].map(key => cache.invalidateQueries({ queryKey: [key] })))
      onClose()
    } catch (error) {
      if (authorized()) toast.error(error instanceof Error ? error.message : '绑定打印机失败')
    } finally { setBusy(false) }
  }
  const update = (key: string, areaIds: number[] | null) =>
    setUses(list => list.map(u => u.type === key ? { ...u, areaIds } : u))

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent className="fc-form-dialog sm:max-w-xl">
      <DialogHeader description={printer ? [printer.name, printer.clientDisplayName, printer.warehouseName].filter(Boolean).join(' · ') : undefined}>
        <DialogTitle>{local ? printer ? '重新绑定到本机' : '绑定打印机' : '绑定业务用途'}</DialogTitle>
      </DialogHeader>
      <div className="fc-form-dialog-body space-y-4">
        {error && <QueryErrorState error={error} onRetry={retry} title="打印设置读取失败" />}
        {local && <>
          {warehouses.isError && <QueryErrorState error={warehouses.error} onRetry={warehouses.refetch} title="仓库加载失败" />}
          {system.isError && <QueryErrorState error={system.error} onRetry={system.refetch} title="本机打印机读取失败" />}
          <div className="space-y-2">
            <Label htmlFor="system-printer">本机打印机</Label>
            <Select value={currentName} onValueChange={setName} disabled={busy || !names.length}>
              <SelectTrigger className="w-full" id="system-printer"><SelectValue placeholder={system.isLoading ? '正在加载…' : names.length ? '选择打印机' : '未检测到打印机'} /></SelectTrigger>
              <SelectContent>{names.map(n => <SelectItem key={n} value={n}>{n}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="printer-wh">所属仓库</Label>
              <Select value={warehouseId ? String(warehouseId) : ''} disabled={busy || !!printer?.warehouseId}
                onValueChange={id => { setSelected(Number(id)); setUses(list => list.map(u => ({ ...u, areaIds: null }))) }}>
                <SelectTrigger className="w-full" id="printer-wh"><SelectValue placeholder="选择仓库" /></SelectTrigger>
                <SelectContent>{warehouses.data?.map(w => <SelectItem key={w.id} value={String(w.id)}>{w.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="printer-type">设备类型</Label>
              <Select value={String(type)} disabled={busy} onValueChange={v => setType(Number(v))}>
                <SelectTrigger id="printer-type" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="1">标签打印机</SelectItem><SelectItem value="2">面单打印机</SelectItem></SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="printer-mode">打印模式</Label>
            <Select value={printMode} disabled={busy} onValueChange={v => setPrintMode(v as PrinterPrintMode)}>
              <SelectTrigger id="printer-mode" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {PRINT_MODE_OPTIONS.map(opt => <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>)}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {PRINT_MODE_OPTIONS.find(opt => opt.value === printMode)?.hint}
            </p>
          </div>
        </>}
        <fieldset disabled={busy} className="space-y-3">
          <legend className="text-sm font-medium">打印用途</legend>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {Object.entries(purposes).map(([key, label]) => {
              const active = uses.some(u => u.type === key)
              return <Button type="button" key={key} variant={active ? 'default' : 'outline'} aria-pressed={active}
                onClick={() => setUses(list => active ? list.filter(u => u.type !== key) : [...list, { type: key, areaIds: null }])}>{label}</Button>
            })}
          </div>
          {!!options.length && uses.map(({ type: key, areaIds }) => (
            <div key={key} className="space-y-2 border-t pt-3">
              <div className="text-sm font-medium">{purposes[key]} · 覆盖区域</div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant={areaIds === null ? 'default' : 'outline'} aria-pressed={areaIds === null}
                  onClick={() => update(key, null)}>全部区域</Button>
                {options.map(a => {
                  const active = !!areaIds?.includes(a.id)
                  return <Button key={a.id} size="sm" variant={active ? 'default' : 'outline'} aria-pressed={active}
                    onClick={() => update(key, active ? areaIds!.filter(id => id !== a.id) : [...(areaIds ?? []), a.id])}>{a.name}</Button>
                })}
              </div>
            </div>
          ))}
        </fieldset>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={busy}>关闭</Button>
        <Button type="button" disabled={!valid || busy} onClick={() => void apply()}>{busy ? '保存中…' : local ? '确认绑定' : '保存用途'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
