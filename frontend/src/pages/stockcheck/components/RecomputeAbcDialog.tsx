import { useId, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { getAbcBasisApi, recomputeAbcApi } from '@/api/stockcheck'
import { getApiClientBaseRevision, subscribeApiClientBaseURL } from '@/api/clientBase'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { useAuthStore } from '@/store/authStore'
import type { AbcBasis } from '@/types/stockcheck'
import { formatErrorMessage } from '@/utils/displayFormatters'
import { validPositiveInt } from '../abc.model'

interface Props {
  warehouseId: number
  warehouseName?: string
  disabled?: boolean
  compact?: boolean
}
interface Owner { generation: number; revision: number }
function current(owner: Owner) {
  return owner.generation === useAuthStore.getState().sessionGeneration && owner.revision === getApiClientBaseRevision()
}
function validBasis(v: AbcBasis, warehouseId: number) {
  if (!v || v.warehouseId !== warehouseId || typeof v.mixed !== 'boolean' || typeof v.version !== 'string'
    || !/^\d+:\d+:\d+$/.test(v.version) || !v.version.startsWith(warehouseId + ':')) return false
  if (v.metricType === null) return v.windowDays === null && (v.mixed || v.version === warehouseId + ':0:0')
  if (v.mixed) return false
  return v.metricType === 'stock_value' ? v.windowDays === null
    : v.metricType === 'sold_value' && typeof v.windowDays === 'number' && validPositiveInt(String(v.windowDays))
}

// 原编辑页与新建盘点共用。会话或服务器变化时直接卸载原窗口，不能沿用旧仓口径。
export default function RecomputeAbcDialog(props: Props) {
  const generation = useAuthStore(s => s.sessionGeneration)
  const revision = useSyncExternalStore(subscribeApiClientBaseURL, getApiClientBaseRevision)
  const key = [generation, revision, props.warehouseId].join(':')
  return <Control key={key} {...props} owner={{ generation, revision }} />
}

function Control({ owner, warehouseId, warehouseName, disabled, compact }: Props & { owner: Owner }) {
  const [open, setOpen] = useState(false)
  const [completed, setCompleted] = useState<number>()
  const [saving, setSaving] = useState(false)
  return <>
    {completed != null && <span role="status" className="ml-auto text-xs text-muted-foreground">已重算 {completed} 个商品</span>}
    <Button type="button" size="sm" variant={compact ? 'ghost' : 'default'} className={completed == null ? 'ml-auto' : undefined}
      disabled={!warehouseId || disabled || saving} onClick={() => { setCompleted(undefined); setOpen(true) }}>重算本仓分档</Button>
    <Dialog open={open} onOpenChange={value => { if (!saving) setOpen(value) }}>
      <DialogContent className="fc-form-dialog sm:max-w-md">
        <DialogHeader description={`将替换「${warehouseName || '当前仓库'}」的全部分档结果，当前筛选不影响重算范围。`}>
          <DialogTitle>重算本仓分档</DialogTitle>
        </DialogHeader>
        {open && <ReadBasis warehouseId={warehouseId} owner={owner} saving={saving} setSaving={setSaving}
          onClose={count => { setCompleted(count); setOpen(false) }} />}
      </DialogContent>
    </Dialog>
  </>
}

interface EditProps {
  owner: Owner
  saving: boolean
  setSaving: (value: boolean) => void
  onClose: (classified?: number) => void
}
function ReadBasis({ warehouseId, ...props }: EditProps & { warehouseId: number }) {
  const { generation, revision } = props.owner
  // 快速重读可能得到相同数据，不能靠短暂的加载画面或版本改变来清除失败状态。
  const [attempt, reload] = useReducer(n => n + 1, 0)
  const query = useVisibleQuery({
    queryKey: ['abc-basis', warehouseId, generation, revision, attempt],
    queryFn: async ({ signal }) => {
      const data = await getAbcBasisApi(warehouseId, signal)
      if (!validBasis(data, warehouseId)) throw Error('无法核对本仓分档口径，请重新读取')
      return data
    },
    retry: false, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  if (query.isFetching || query.isPaused || query.isError || !query.data) return <>
    <div className="fc-form-dialog-body text-sm">
      {query.isError || query.isPaused
        ? <OrderFieldError>{formatErrorMessage(query.error?.message, '未连接到服务器，暂时无法读取本仓口径')}</OrderFieldError>
        : <p role="status">正在读取本仓统计口径…</p>}
    </div>
    <DialogFooter>
      <Button type="button" variant="outline" onClick={() => props.onClose()}>取消</Button>
      {(query.isError || query.isPaused) && <Button type="button" onClick={reload}>重新读取</Button>}
    </DialogFooter>
  </>
  return <Editor {...props} key={attempt + ':' + query.data.version} basis={query.data} reload={reload} />
}

function Editor({ basis, owner, saving, setSaving, onClose, reload }: EditProps & { basis: AbcBasis; reload: () => void }) {
  const { warehouseId, version } = basis
  const qc = useQueryClient()
  const id = useId()
  const lock = useRef(false)
  const [metricType, setMetricType] = useState<string>(basis.metricType ?? (basis.mixed ? '' : 'sold_value'))
  const [days, setDays] = useState(String(basis.windowDays ?? 90))
  const [failure, setFailure] = useState('')
  const bySales = metricType === 'sold_value'
  const invalid = bySales && !validPositiveInt(days)
  const disabled = saving || !!failure
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (lock.current || invalid || !metricType || disabled || !current(owner)) return
    lock.current = true
    setSaving(true)
    const refresh = () => {
      void qc.invalidateQueries({ queryKey: ['abc-classes', warehouseId] })
      void qc.invalidateQueries({ queryKey: ['cycle-coverage'] })
    }
    try {
      const result = await recomputeAbcApi({ warehouseId, metricType, expectedVersion: version, ...(bySales && { windowDays: Number(days) }) }, {
        skipGlobalError: true, automaticReplay: false, _erpApiFallbackTried: true, _authSessionGeneration: owner.generation,
      })
      if (!current(owner)) return
      if (!result || result.warehouseId !== warehouseId || result.metricType !== metricType || (bySales && result.windowDays !== Number(days))
        || !Number.isSafeInteger(result.classified) || result.classified < 0) throw Error('无法核实重算结果，请核对本仓最新分档')
      refresh()
      onClose(result.classified)
    } catch (error) {
      if (!current(owner)) return
      refresh()
      setFailure(formatErrorMessage(error instanceof Error ? error.message : error, '无法确认重算结果，请重新读取后核对'))
    } finally {
      lock.current = false
      setSaving(false)
    }
  }

  return <>
    <form id={id} className="fc-form-dialog-body desktop-entry-controls space-y-4" onSubmit={submit}>
      <div className="space-y-1">
        <Label htmlFor={id + '-metric'}>分档统计口径</Label>
        <Select value={metricType} onValueChange={setMetricType} disabled={disabled}>
          <SelectTrigger id={id + '-metric'} className="h-9 w-full"><SelectValue placeholder="请选择统计口径" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="sold_value">按出库消耗金额</SelectItem>
            <SelectItem value="stock_value">按库存占用金额</SelectItem>
          </SelectContent>
        </Select>
        {basis.mixed && <p className="text-xs text-warning-ink">本仓原统计口径不一致，请选择本次重算口径。</p>}
      </div>
      {bySales && <div className="space-y-1">
        <Label htmlFor={id + '-days'}>统计天数</Label>
        <Input id={id + '-days'} inputMode="numeric" value={days} disabled={disabled}
          aria-invalid={invalid} aria-describedby={invalid ? id + '-error' : undefined}
          onChange={event => setDays(event.target.value)} className="h-9 tabular-nums" />
        <OrderFieldError id={id + '-error'}>{invalid && '统计天数必须是有效的正整数'}</OrderFieldError>
      </div>}
      <p className="text-xs leading-5 text-muted-foreground">本次设置只影响手工重算。自动排程仍按近 90 天出库消耗金额重算。</p>
      <OrderFieldError>{failure}</OrderFieldError>
    </form>
    <DialogFooter>
      <Button type="button" variant="outline" disabled={saving} onClick={() => onClose()}>取消</Button>
      {failure && <Button type="button" variant="outline" onClick={reload}>重新读取</Button>}
      <Button type="submit" form={id} disabled={invalid || disabled || !metricType}>{saving ? '重算中…' : '确认重算'}</Button>
    </DialogFooter>
  </>
}
