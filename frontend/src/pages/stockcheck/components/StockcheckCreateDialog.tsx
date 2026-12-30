import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { focusOrderEntryField } from '@/lib/orderEntryNavigation'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { getCycleCandidatesApi } from '@/api/stockcheck'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import RecomputeAbcDialog from './RecomputeAbcDialog'
import { getLocationsApi } from '@/api/locations'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import type { Location } from '@/types/locations'
import { StockcheckRecovery, type IssueAction } from './StockcheckRecovery'
import { formatErrorMessage } from '@/utils/displayFormatters'

interface Props {
  create: IssueAction
  warehouses: readonly { id: number; name: string }[]
  onClose: () => void
}

export default function StockcheckCreateDialog({ create, warehouses, onClose }: Props) {
  const createFormId = useId()
  const submitting = useRef(false)
  const [whId, setWhId] = useState('')
  const [remark, setRemark] = useState('')
  const [checkMode, setCheckMode] = useState<'full'|'abc'|'location'>('full')
  const [abcClass, setAbcClass] = useState<'A'|'B'|'C'>('A')
  const [selectedLocationIds, setSelectedLocationIds] = useState<number[]>([])
  const [locationKeyword, setLocationKeyword] = useState('')
  const [createLocked, setCreateLocked] = useState(false)
  const { can } = usePermission()
  const canReadAbc = can(PERMISSIONS.STOCKCHECK_ABC_VIEW)
  const canManageAbc = canReadAbc && can(PERMISSIONS.STOCKCHECK_ABC_MANAGE)
  const [validationAttempted, setValidationAttempted] = useState(false)
  const selectedWarehouse = warehouses.find(warehouse => String(warehouse.id) === whId)
  const warehouseError = validationAttempted && !selectedWarehouse ? '请选择仓库' : ''

  const pending = create.pending?.find(r => r.body.warehouseId === selectedWarehouse?.id)
  const previous = useRef(false)
  useEffect(() => {
    if (previous.current && !pending && !create.isPending) {
      // 另一窗口已核对，原输入不能重新变成一份可提交的草稿。
      create.refresh()
      onClose()
    }
    previous.current = !!pending
  }, [pending, create, onClose])
  const damaged = !!selectedWarehouse && create.unreadable?.has(selectedWarehouse.id)
  const busy = create.isPending || createLocked
  const [error, setError] = useState('')

  const [warehouseLocations, setWarehouseLocations] = useState<Location[]>([])
  const [locationsLoading, setLocationsLoading] = useState(false)
  useEffect(() => {
    if (checkMode !== 'location' || !whId) {
      setWarehouseLocations([])
      setLocationsLoading(false)
      return
    }
    let cancelled = false
    setLocationsLoading(true)
    void getLocationsApi({ warehouseId: Number(whId), page: 1, pageSize: 200 })
      .then((res) => {
        if (!cancelled) setWarehouseLocations((res?.list ?? []).filter((l) => l.status === 1))
      })
      .catch(() => {
        if (!cancelled) setWarehouseLocations([])
      })
      .finally(() => {
        if (!cancelled) setLocationsLoading(false)
      })
    return () => { cancelled = true }
  }, [checkMode, whId])
  const filteredLocations = useMemo(() => {
    const q = locationKeyword.trim().toLowerCase()
    if (!q) return warehouseLocations
    return warehouseLocations.filter((l) =>
      l.code.toLowerCase().includes(q) || (l.zone ?? '').toLowerCase().includes(q),
    )
  }, [locationKeyword, warehouseLocations])
  const locationError = validationAttempted && checkMode === 'location' && selectedLocationIds.length === 0 ? '请至少选择一个库位' : ''

  const handleCreate = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (submitting.current || busy || pending || damaged) return
    const wh = selectedWarehouse
    setValidationAttempted(true)
    if (!wh) { focusOrderEntryField(e.currentTarget, 'warehouse'); return }
    if (checkMode === 'location' && selectedLocationIds.length === 0) {
      toast.warning('请至少选择一个目标库位')
      return
    }
    submitting.current = true
    setError('')
    try {
      setCreateLocked(true)
      const base = { warehouseId: wh.id, warehouseName: wh.name, remark: remark || undefined }
      if (checkMode === 'abc') {
        if (!canReadAbc) { setError('当前没有查看分档权限，请重新选择盘点方式'); return }
        const cand = await getCycleCandidatesApi({ warehouseId: wh.id, scopeType: 'abc', scopeValue: abcClass })
        if (cand?.scopeType !== 'abc' || cand.scopeValue !== abcClass || !Array.isArray(cand.productIds)) {
          setError('返回的候选与当前档位不符，请重新查询')
          return
        }
        if (cand.enabled === false) { setError(abcClass + ' 类分批盘点规则已停用，请核对本仓规则'); return }
        if (!cand.productIds.length) { setError(abcClass + ' 类当前没有到期未盘的商品'); return }
        await create.mutateAsync({ ...base, checkType: 2, scopeType: 'abc', scopeValue: abcClass, productIds: cand.productIds })
      } else if (checkMode === 'location') {
        await create.mutateAsync({ ...base, checkType: 2, scopeType: 'location', locationIds: selectedLocationIds })
      } else {
        await create.mutateAsync(base)
      }
      onClose()
    } catch (err) {
      setError(formatErrorMessage(err instanceof Error ? err.message : err, '下发失败，请核对盘点范围后再试'))
    } finally {
      submitting.current = false
      setCreateLocked(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-2xl">
        {pending && selectedWarehouse ? (
          <StockcheckRecovery key={pending.requestKey} record={pending} create={create} warehouse={selectedWarehouse.name} onClose={onClose} />
        ) : <>
        <DialogHeader description={checkMode === 'abc' ? '仅下发本仓所选档位中到期未盘的商品。'
          : checkMode === 'location' ? '盘点所选库位的在库商品，仓库人员可在 PDA 上逐格扫码核对串位货。'
            : '盘点本仓所有有库存的商品，仓库人员在 PDA 上扫码执行。'}>
          <DialogTitle>新建盘点单</DialogTitle>
        </DialogHeader>
        <form id={createFormId} onSubmit={handleCreate} className="fc-form-dialog-body desktop-entry-controls space-y-4">
          <fieldset disabled={busy} className="min-w-0 space-y-4">
            <div className="space-y-1" data-entry-field="warehouse">
              <Label htmlFor={`${createFormId}-warehouse`}>选择仓库 <span aria-hidden="true">*</span></Label>
              <WarehouseSelect
                id={`${createFormId}-warehouse`}
                aria-required="true"
                aria-invalid={!!warehouseError}
                aria-describedby={warehouseError ? `${createFormId}-warehouse-error` : undefined}
                className="h-9 w-full"
                disabled={busy}
                showReadStatus
                allowClear
                clearLabel="请选择"
                placeholder="请选择"
                value={whId ? Number(whId) : null}
                onChange={id => { setError(''); setWhId(id == null ? '' : String(id)); setSelectedLocationIds([]) }}
              />
              <OrderFieldError id={`${createFormId}-warehouse-error`}>{warehouseError}</OrderFieldError>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${createFormId}-method`}>盘点方式</Label>
              <Select disabled={busy} value={checkMode} onValueChange={v => { setError(''); setCheckMode(v as 'full' | 'abc' | 'location') }}>
                <SelectTrigger id={`${createFormId}-method`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="full">全盘</SelectItem>
                  {canReadAbc && <SelectItem value="abc">分批盘点（按档位）</SelectItem>}
                  <SelectItem value="location">按库位抽盘</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {checkMode === 'abc' && canReadAbc && (
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <Label htmlFor={`${createFormId}-abc`}>档位</Label>
                  {canManageAbc && <RecomputeAbcDialog warehouseId={selectedWarehouse?.id ?? 0}
                    warehouseName={selectedWarehouse?.name} compact disabled={busy} />}
                </div>
                <Select disabled={busy} value={abcClass} onValueChange={v => { setError(''); setAbcClass(v as 'A' | 'B' | 'C') }}>
                  <SelectTrigger id={`${createFormId}-abc`} aria-describedby={`${createFormId}-abc-help`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {['A', 'B', 'C'].map(value => <SelectItem key={value} value={value}>{value} 类</SelectItem>)}
                  </SelectContent>
                </Select>
                <p id={`${createFormId}-abc-help`} className="text-xs text-muted-foreground">每批商品数按本仓规则的上限确定。</p>
              </div>
            )}
            {checkMode==='location' && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label>选择目标库位（已选 {selectedLocationIds.length} 个）<span aria-hidden="true">*</span></Label>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      disabled={!filteredLocations.length}
                      onClick={() => setSelectedLocationIds((prev) => [...new Set([...prev, ...filteredLocations.map((l) => l.id)])])}
                    >
                      全选当前
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      disabled={!selectedLocationIds.length}
                      onClick={() => setSelectedLocationIds([])}
                    >
                      清空
                    </Button>
                  </div>
                </div>
                {!whId ? (
                  <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                    请先选择仓库，系统将加载该仓可用库位。
                  </p>
                ) : (
                  <>
                    <Input
                      value={locationKeyword}
                      onChange={(e) => setLocationKeyword(e.target.value)}
                      placeholder="按库位编码或库区筛选…"
                      className="h-8 text-xs"
                    />
                    <div className="max-h-48 overflow-y-auto rounded-md border border-border p-2">
                      {locationsLoading ? (
                        <p className="py-4 text-center text-xs text-muted-foreground">正在加载库位…</p>
                      ) : filteredLocations.length === 0 ? (
                        <p className="py-4 text-center text-xs text-muted-foreground">暂无匹配的启用库位</p>
                      ) : (
                        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                          {filteredLocations.map((loc) => {
                            const checked = selectedLocationIds.includes(loc.id)
                            return (
                              <label
                                key={loc.id}
                                className={`flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                                  checked ? 'border-primary bg-primary/5 font-medium text-foreground' : 'border-border/70 bg-background text-muted-foreground'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => {
                                    setSelectedLocationIds((prev) =>
                                      prev.includes(loc.id) ? prev.filter((id) => id !== loc.id) : [...prev, loc.id],
                                    )
                                  }}
                                />
                                <span className="font-mono break-all">{loc.code}</span>
                              </label>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </>
                )}
                <OrderFieldError>{locationError}</OrderFieldError>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor={`${createFormId}-remark`}>备注</Label>
              <Input id={`${createFormId}-remark`} value={remark} onChange={(e: React.ChangeEvent<HTMLInputElement>)=>setRemark(e.target.value)} />
            </div>
          </fieldset>
          <OrderFieldError>{damaged ? '本仓下发记录无法读取，请保留记录并联系管理员核对。' : error}</OrderFieldError>
        </form>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>取消</Button>
          <Button type="submit" form={createFormId} disabled={busy || damaged}>{create.isPending || createLocked?'下发中…':'下发任务'}</Button>
        </DialogFooter>
        </>}
      </DialogContent>
    </Dialog>
  )
}
