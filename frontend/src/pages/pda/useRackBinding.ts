import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { PdaScanOutcome } from '@/components/pda/PdaScanner'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { resolveRackBindingTargetApi, createRackBindingApi, setPrimaryRackBindingApi, deleteRackBindingApi } from '@/api/racks'
import type { ProductRackBinding, RackBindingTarget } from '@/types/racks'
import { formatPdaInventoryError } from '@/utils/displayFormatters'
import { checkNewBinding, isCurrentTarget, withPrimary, withoutBinding } from './rackBindingResults'

type Operation = { kind: 'locate' | 'refresh' }
  | { kind: 'bind' | 'primary' | 'unbind'; item?: ProductRackBinding }
const actionNames = { bind: '绑定', primary: '设主', unbind: '解绑' }
const productLabel = (item: ProductRackBinding) => item.productName || item.productCode || '该商品'

function rejectionStatus(error: unknown) {
  if (!error || typeof error !== 'object' || !('status' in error)) return null
  const status = Number(error.status)
  return [400, 401, 403, 404, 409, 413, 422, 429].includes(status) ? status : null
}

export function useRackBinding(warehouseId: number, canWrite: boolean) {
  const [searchParams, setSearchParams] = useSearchParams()
  const { flash, ok, err, warn, clear } = usePdaFeedback()
  const [target, setTarget] = useState<RackBindingTarget | null>(null)
  const [pendingUnbind, setPendingUnbind] = useState<ProductRackBinding | null>(null)
  const [setNewAsPrimary, setPrimary] = useState(false)
  const [action, setAction] = useState<Operation | null>(null)
  const [review, setReview] = useState<string | null>(null)
  const gate = useRef<'confirm' | 'running' | null>(null)
  const view = useMemo(() => ({ target, review, setNewAsPrimary }), [target, review, setNewAsPrimary])
  const visible = useRef<typeof view | null>(null)
  const consumed = useRef(false)
  useLayoutEffect(() => {
    visible.current = view
    return () => { visible.current = null }
  }, [view])

  // 按钮、键盘和扫码广播共用同步入口。弹窗只接受当前解绑，异步回包不能带入下一位操作员或新仓。
  const run = useCallback(async <T,>(op: Operation, request: () => Promise<T>, accept: (value: T) => void): Promise<PdaScanOutcome> => {
    if (visible.current !== view) return 'ignored'
    if (gate.current !== (op.kind === 'unbind' ? 'confirm' : null)) return 'ignored'
    const kind = op.kind
    const writing = kind !== 'locate' && kind !== 'refresh'
    if (writing && (!canWrite || review)) return 'ignored'
    gate.current = 'running'
    clear()
    setAction(op)
    try {
      const result = await request()
      if (visible.current !== view) return 'ignored'
      accept(result)
      return 'accepted'
    } catch (error) {
      if (visible.current !== view) return 'ignored'
      const status = rejectionStatus(error)
      if (writing && status == null) {
        warn('请勿重复提交', 1500)
        setReview(actionNames[kind] + '结果未确认')
      } else {
        if (writing && op.kind !== 'bind' && (status === 404 || status === 409)) setReview('绑定可能已变更')
        err(formatPdaInventoryError(error, writing ? '操作失败，请核对绑定' : '无法读取当前位置'))
      }
      return 'rejected'
    } finally {
      gate.current = null
      if (visible.current) {
        setAction(null)
        if (op.kind === 'unbind') setPendingUnbind(null)
      }
    }
  }, [canWrite, clear, err, review, view, warn])

  const locate = useCallback((raw: string, previous: RackBindingTarget | null = null): Promise<PdaScanOutcome> => {
    const code = raw.trim()
    if (!code || warehouseId <= 0) return Promise.resolve('ignored')
    return run({ kind: previous ? 'refresh' : 'locate' }, () => resolveRackBindingTargetApi(code), data => {
      if (!isCurrentTarget(data, warehouseId, previous)) {
        setTarget(null)
        setReview(null)
        setPrimary(false)
        throw new Error('位置或清单已变更，请重新扫描货架或库位')
      }
      setTarget(data)
      setReview(null)
      if (!previous) {
        setPrimary(false)
        const location = data.location ? '库位 ' + data.location.code : '货架 ' + data.rack.code
        ok('已定位' + location)
      } else if (review) ok('已更新当前位置的绑定清单')
    })
  }, [ok, review, run, warehouseId])

  useEffect(() => {
    if (consumed.current) return
    const code = searchParams.get('target')?.trim()
    if (!code) return
    consumed.current = true
    const next = new URLSearchParams(searchParams)
    next.delete('target')
    setSearchParams(next, { replace: true })
    void locate(code)
  }, [locate, searchParams, setSearchParams])

  function refreshTarget() {
    if (target) void locate(target.location?.barcode || target.location?.code || target.rack.barcode || target.rack.code, target)
  }

  function changeTarget() {
    if (gate.current) return
    setTarget(null)
    setPrimary(false)
    setReview(null)
    clear()
  }

  async function handleScanProduct(raw: string): Promise<PdaScanOutcome> {
    const scanCode = raw.trim()
    if (!target || !scanCode) return 'ignored'
    return run({ kind: 'bind' }, () => createRackBindingApi({
      rackId: target.rack.id,
      locationId: target.location?.id ?? null,
      scanCode,
      setAsPrimary: setNewAsPrimary,
    }), result => {
      if (!checkNewBinding(target, result, setNewAsPrimary)) throw new Error('绑定结果与当前位置不符')
      setTarget({ ...target, bindings: result.targetBindings })
      const name = productLabel(result.binding)
      if (!result.alreadyBound) ok('已绑定 ' + name + (result.binding.isPrimary ? '（主位）' : ''))
      else if (result.promotedToPrimary) ok(name + ' 已设为主位')
      else warn(name + ' 已绑定至此位置')
    })
  }

  function handleSetPrimary(item: ProductRackBinding) {
    if (!target) return
    void run({ kind: 'primary', item }, () => setPrimaryRackBindingApi(item.id), result => {
      const next = withPrimary(target, item, result)
      if (!next) throw new Error('主位结果与当前商品不符')
      setTarget(next)
      ok('已将 ' + productLabel(item) + ' 设为主位')
    })
  }

  function confirmRemoval(item: ProductRackBinding | null) {
    if (gate.current === 'running' || (item && (gate.current || review || !canWrite))) return
    gate.current = item ? 'confirm' : null
    setPendingUnbind(item)
  }

  function handleConfirmUnbind() {
    const item = pendingUnbind
    if (!item || !target) return
    void run({ kind: 'unbind', item }, () => deleteRackBindingApi(item.id), result => {
      const next = withoutBinding(target, item, result)
      if (!next) throw new Error('解绑结果与当前商品不符')
      setTarget(next)
      ok('已解除 ' + productLabel(item) + ' 的绑定' + (result.promotedBindingId ? '，已递补主位' : ''))
    })
  }

  return {
    flash, target, pendingUnbind, setNewAsPrimary, action, review,
    busy: action !== null, writePaused: !!(action || pendingUnbind || review),
    locate, refreshTarget, changeTarget, handleScanProduct, handleSetPrimary, confirmRemoval, handleConfirmUnbind,
    togglePrimary: () => { if (!gate.current && !review) setPrimary(v => !v) },
  }
}
