import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createInboundTaskApi } from '@/api/inbound-tasks'
import { getOperationRequestStatusApi } from '@/api/operation-requests'
import { inboundCreateFingerprint, mayCreateInbound, validInboundCreateResult, type InboundCreateResult } from '@/hooks/useInboundTaskCreateRecovery'
import { captureInboundEditOwner, inboundEditConfig, inboundEditOwnerCurrent, mayViewInbound, subscribeInboundEdit } from '@/hooks/useInboundTaskEditRecovery'
import { OPERATION_CLOCK_MARGIN_MS, OPERATION_RETENTION_MS } from '@/lib/criticalTerminalStorage'
import { queryClient } from '@/lib/queryClient'
import { createRequestKey } from '@/lib/requestKey'
import { toast } from '@/lib/toast'
import { useCompanyStore } from '@/store/companyStore'
import { useWorkspaceStore } from '@/store/workspaceStore'
import type { PurchaseOrder } from '@/types/purchase'

// 整单快建的正文固定为 { poId }，与手工选行的创建记录分开。只在用户点击后查询或发送。
const PREFIX = 'flowcube-inbound-po-v1:', DONE = PREFIX + 'done:'
type Pending = {
  owner: string; body: { poId: number }; warehouseId: number; supplierId: number; quantity: number
  requestKey: string; fingerprint: string; createdAt: number
}
const listeners = new Set<() => void>(), flights = new Set<string>()
let revision = 0, companyEpoch = 0, subscribed = false
const notify = () => { revision++; listeners.forEach(fn => fn()) }
function subscribe(listener: () => void) {
  if (!subscribed) {
    subscribed = true
    subscribeInboundEdit(notify)
    useCompanyStore.subscribe((s, previous) => { if (s.companyId !== previous.companyId) { companyEpoch++; notify() } })
    window.addEventListener('storage', e => { if (!e.key || e.key.startsWith(PREFIX)) notify() })
  }
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0
const keyFor = (r: Pending) => PREFIX + r.owner + ':' + r.body.poId + ':' + r.requestKey
const terminal = (r: Pending) => DONE + keyFor(r)
const fresh = (time: number, limit = OPERATION_RETENTION_MS - OPERATION_CLOCK_MARGIN_MS) =>
  positive(time) && Date.now() >= time && Date.now() - time < limit
const conflict = '原收货请求记录已变化，请保留记录并核对'
// 只回收本账号、本服务器和本账套已办完的临时标记。待确认记录和异常标记都保留。
function collectFinished(owner: string) {
  const prefix = DONE + PREFIX + owner + ':'
  const threshold = Date.now() - OPERATION_RETENTION_MS - OPERATION_CLOCK_MARGIN_MS
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue
    const raw = localStorage.getItem(key)
    if (!raw) continue
    try {
      const r: Pending = JSON.parse(raw)
      if (r.owner === owner && positive(r.createdAt) && r.createdAt < threshold && terminal(r) === key
        && localStorage.getItem(keyFor(r)) === null && localStorage.getItem(key) === raw) localStorage.removeItem(key)
    } catch { /* 无法确认完成状态，留待核对。 */ }
  }
}
function read(owner: string) {
  const records = new Map<number, Pending | null>(), prefix = PREFIX + owner + ':'
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue
    const id = Number(key.slice(prefix.length).split(':')[0])
    if (!positive(id)) throw Error(conflict)
    try {
      const r: Pending = JSON.parse(localStorage.getItem(key) || 'null')
      if (records.has(id) || r.owner !== owner || r.body.poId !== id || Object.keys(r.body).length !== 1 || keyFor(r) !== key
        || !positive(r.warehouseId) || !positive(r.supplierId) || !Number.isFinite(r.quantity) || r.quantity <= 0 || !positive(r.createdAt)
        || !/^inbound-from-po-[\w-]{1,80}$/.test(r.requestKey) || !/^[a-f0-9]{64}$/.test(r.fingerprint) || localStorage.getItem(terminal(r)) !== null) throw Error(conflict)
      records.set(id, r)
    } catch { records.set(id, null) } // 同单多笔或损坏只阻断这一单，不覆盖、合并或换键。
  }
  return records
}
const eligible = (o: PurchaseOrder | undefined) => o?.status === 2 && (o.availableToCreateQty ?? 0) > 0
const matches = (r: Pending, o: PurchaseOrder | undefined) => eligible(o) && o?.warehouseId === r.warehouseId && o.supplierId === r.supplierId && o.availableToCreateQty === r.quantity

export function useQuickInbound(page: string | number | null, rows: PurchaseOrder[], navigate: (path: string) => void) {
  const version = useSyncExternalStore(subscribe, () => revision)
  const owner = captureInboundEditOwner(), { companyId } = useCompanyStore.getState(), epoch = companyEpoch
  const scope = encodeURIComponent(JSON.stringify([owner.userId, owner.baseURL, companyId]))
  const latest = useRef({ page, rows, serial: 0, mounted: false })
  useLayoutEffect(() => {
    const life = latest.current
    life.mounted = true
    return () => { life.mounted = false; life.serial++ }
  }, [])
  if (latest.current.page !== page) latest.current.serial++
  latest.current.page = page; latest.current.rows = rows
  const serial = latest.current.serial
  const current = () => page !== null && latest.current.mounted && latest.current.serial === serial && inboundEditOwnerCurrent(owner)
    && epoch === companyEpoch && companyId === useCompanyStore.getState().companyId
  const [busy, setBusy] = useState<number | null>(null)
  const [proof, setProof] = useState<{ key: string; at: number; valid: () => boolean } | null>(null)
  const seen = useRef(new Map<string, Pending>())
  const snapshot = useMemo(() => {
    try {
      const records = read(scope)
      for (const [key, r] of seen.current) {
        if (r.owner !== scope) continue
        if (localStorage.getItem(terminal(r)) === JSON.stringify(r)) seen.current.delete(key)
        else if (JSON.stringify(records.get(r.body.poId)) !== JSON.stringify(r)) records.set(r.body.poId, null)
      }
      for (const r of records.values()) if (r) seen.current.set(keyFor(r), r)
      return { records, version }
    } catch { return { records: null, version } }
  }, [scope, version])
  const canRetry = (r: Pending, view: boolean) => mayCreateInbound() && fresh(r.createdAt)
    && (!view || proof?.key === keyFor(r) && proof.valid() && fresh(proof.at, 30_000))

  async function run(order: PurchaseOrder, original: Pending | undefined, retry: boolean) {
    const id = order.id, flight = scope + ':' + id, view = mayViewInbound()
    if (busy != null || flights.has(flight) || !current()) return
    flights.add(flight); setBusy(id); setProof(null); notify()
    const config = { ...inboundEditConfig(owner), _companyScopeId: companyId }
    const row = () => latest.current.rows.find(o => o.id === id)
    function assertStored(r?: Pending) {
      if (!current() || !row() || JSON.stringify(read(scope).get(id)) !== JSON.stringify(r)) throw Error(conflict)
    }
    function finish(r: Pending, data?: InboundCreateResult) {
      assertStored(r)
      localStorage.setItem(terminal(r), JSON.stringify(r))
      if (localStorage.getItem(terminal(r)) !== JSON.stringify(r)) throw Error(conflict)
      localStorage.removeItem(keyFor(r))
      if (localStorage.getItem(keyFor(r)) !== null) throw Error('原结果已确认，记录未清理，请核对')
      if (!data) return
      void queryClient.invalidateQueries({ queryKey: ['purchase'] })
      void queryClient.invalidateQueries({ queryKey: ['inbound-tasks'] })
      toast.success((original ? '已查到原收货订单 ' : '已创建收货订单 ') + data.taskNo)
      const path = '/inbound-tasks/' + data.taskId
      useWorkspaceStore.getState().addTab({ key: path, path, title: data.taskNo })
      navigate(path)
    }
    async function perform() {
      if (!positive(id) || !positive(owner.userId) || !positive(companyId) || !owner.baseURL) throw Error(conflict)
      const body = { poId: id }, fingerprint = await inboundCreateFingerprint(body)
      assertStored(original)
      let r = original
      if (r) {
        if (r.fingerprint !== fingerprint) throw Error(conflict)
        if (retry && (!canRetry(r, view) || !matches(r, row()))) throw Error('重试条件已变化，请重新核对原单')
        if (view) {
          const response = await getOperationRequestStatusApi(r.requestKey, 'inbound.create', { ...config, params: { warehouseId: r.warehouseId, requestFingerprint: fingerprint } })
          assertStored(r)
          if (response.status === 'success') {
            if (response.resourceType !== 'inbound_task' || !validInboundCreateResult(response.data, r) || response.resourceId !== response.data.taskId) throw Error(conflict)
            return finish(r, response.data)
          }
          if (response.status !== 'not_found' || response.data !== null || response.resourceId != null || response.resourceType != null) {
            throw Error('原收货结果待确认，请稍后再查')
          }
          if (!retry) {
            if (!fresh(r.createdAt) || !matches(r, row()) || !mayCreateInbound()) throw Error('未查到原结果，请核对原单、权限和请求时间')
            setProof({ key: keyFor(r), at: Date.now(), valid: current })
            return toast.warning('未查到原结果，可在 30 秒内按原请求重试')
          }
        }
        if (!retry || !canRetry(r, view) || !matches(r, row())) throw Error('原单或重试条件已变化，请先核对')
      } else {
        r = { owner: scope, body, warehouseId: order.warehouseId, supplierId: order.supplierId, quantity: order.availableToCreateQty!,
          requestKey: createRequestKey('inbound-from-po'), fingerprint, createdAt: Date.now() }
        if (!mayCreateInbound() || !matches(r, row()) || !positive(r.warehouseId) || !positive(r.supplierId) || localStorage.getItem(terminal(r)) !== null) throw Error('采购来源或收货创建权限已变化，请核对')
        collectFinished(scope)
        localStorage.setItem(keyFor(r), JSON.stringify(r))
        assertStored(r)
        seen.current.set(keyFor(r), r)
        notify()
      }
      let result
      try {
        result = await createInboundTaskApi(body, config, r.requestKey)
      } catch (e) {
        const failure = e as { status?: number; response?: { status?: number }; data?: { inboundCreateNotExecuted?: boolean } }
        const status = failure?.status ?? failure?.response?.status
        if (!original && status != null && status >= 400 && status < 500 && status !== 408 && failure.data?.inboundCreateNotExecuted === true) finish(r)
        throw e
      }
      if (!validInboundCreateResult(result, r)) throw Error(conflict)
      finish(r, result)
    }
    try {
      if (navigator.locks?.request) {
        await navigator.locks.request(PREFIX + flight, { ifAvailable: true }, lock => {
          if (!lock) throw Error('其他窗口正在办理这张采购单，请稍后核对收货结果')
          return perform()
        })
      } else {
        await perform()
      }
    } catch (e) {
      if (current()) toast.error((e as { message?: string })?.message || '收货请求尚未确认，请先核对原结果')
    } finally {
      flights.delete(flight); if (latest.current.mounted) setBusy(null)
      notify()
    }
  }

  function actions(order: PurchaseOrder) {
    const r = snapshot.records?.get(order.id), view = mayViewInbound(), create = mayCreateInbound()
    if (!create && !view) return []
    const working = flights.has(scope + ':' + order.id)
    const button = (label: string, record?: Pending, retry = false) => ({
      label: working ? '收货处理中…' : label, disabled: working || busy !== null,
      onClick: () => { void run(order, record, retry) },
    })
    if (snapshot.records === null || r === null || (r && !view && (!canRetry(r, view) || !matches(r, order)))) {
      return [{ label: '收货记录待核对', disabled: true, onClick: () => {} }]
    }
    if (!r) return create && eligible(order) ? [button('新建收货订单')] : []
    const result = view ? [button('查询原收货结果', r)] : []
    if ((!view || !working) && canRetry(r, view) && matches(r, order)) result.push(button('按原请求重试', r, true))
    return result
  }
  return { busy: busy !== null, actions }
}
