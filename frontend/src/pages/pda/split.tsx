/**
 * PDA 散件盒作业 /pda/split
 *
 * 批 A 语义纠正：**扫散件盒 B → 人工逐箱 qty → 生成整件库存码 I**（还原整件），
 * 余量留在盒内。旧方向「从整件 I 拆出散件散件盒 B」保留为另一分支（扫到 I 时走原
 * splitContainerApi），后端能力不变——本页不再只有一个反方向入口。
 *
 * 还原整件沿原盒资源回执；I→B 普通拆分按来源ID绑定稳定键，并冻结原账号、
 * 服务器和完整载荷。未决结果只能主动核对或经新鲜未找到结果按原键原内容重试。
 */
import { useId, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Scissors } from 'lucide-react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useMutation } from '@tanstack/react-query'
import { parseBarcode } from '@/utils/barcode'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaNewBarcodeConfirmCard, {
  PdaNewBarcodeConfirmBottomBar,
} from '@/components/pda/PdaNewBarcodeConfirmCard'
import { useNewBarcodeConfirm, type NewBarcodeConfirmItem } from '@/hooks/useNewBarcodeConfirm'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  getContainerByBarcodeApi,
  repackPlasticBoxApi,
  splitContainerToCasesApi,
  type PlasticBoxRepackResult,
  type SplitContainerCasesBody,
  type SplitContainerCasesResult,
} from '@/api/inventory'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { usePendingRequests } from '@/hooks/usePendingRequests'
import PdaSplitRecoveryPanel from '@/components/pda/PdaSplitRecoveryPanel'
import { splitEndpoint } from '@/lib/pdaSplitRecovery'
import { usePdaRole } from '@/hooks/usePdaRole'
import { PERMISSIONS } from '@/lib/permission-codes'
import { plasticReadContext, usePdaPlasticReadGuard, usePlasticReadContext } from '@/hooks/usePdaPlasticReadGuard'
import { usePlasticResetNotice } from '@/hooks/usePlasticResetNotice'
import { usePdaSplitRecovery } from '@/hooks/usePdaSplitRecovery'
import { formatPdaActionError, formatPdaInventoryError, PDA_TRANSFER_IN_TRANSIT } from '@/utils/displayFormatters'
import { isComposingKey, pdaQuantityInput } from '@/lib/pdaInput'
import { quantityInputError, roundQuantity } from '@/lib/qtyStep'

type Mode = 'repack' | 'split' | 'cases'
const LEGACY_PAGE_TITLE = '拆箱与散件盒作业'

interface SplitPageProps {
  fixedMode?: Mode; active?: boolean; onBack?: () => void; onWorkStateChange?: (state: { hasInput: boolean; pending: boolean }) => void
}

export default function PdaSplitPage(props: SplitPageProps = {}) {
  const context = usePlasticReadContext()
  const reset = usePlasticResetNotice(context)
  return <SplitWorkspace key={context} {...props} {...reset} />
}

function SplitWorkspace({
  fixedMode, active = true, onBack, onWorkStateChange, notice, onDraft,
}: SplitPageProps & ReturnType<typeof usePlasticResetNotice>) {
  const fieldId = useId()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const scanPrompt = fixedMode === 'repack' ? '扫散件盒码（B）'
    : fixedMode ? '扫整件库存码（I）' : '扫描散件盒或库存条码'
  const preferCases = fixedMode === 'cases' || (!fixedMode && searchParams.get('target') === 'cases')
  const { flash, ok, err } = usePdaFeedback()
  const { can } = usePdaRole()
  const canExecute = can(PERMISSIONS.INVENTORY_CONTAINER_SPLIT)
  const captureRead = usePdaPlasticReadGuard(active)
  const [formContext, setFormContext] = useState<string | null>(null)
  const contextCurrent = formContext === null || formContext === plasticReadContext()
  const [step, setStep] = useState<'scan' | 'form'>('scan')
  const [mode, setMode] = useState<Mode>(fixedMode ?? (preferCases ? 'cases' : 'repack'))
  const [boxId, setBoxId] = useState<number | null>(null)
  const [barcode, setBarcode] = useState<string | null>(null)
  const [productCode, setProductCode] = useState<string | null>(null)
  const [productName, setProductName] = useState<string | null>(null)
  const [productHint, setProductHint] = useState('')
  const [remaining, setRemaining] = useState(0)
  const [qtyStr, setQtyStr] = useState('1')
  const [perBoxQty, setPerBoxQty] = useState('1')
  const [boxCount, setBoxCount] = useState('1')
  // 逐箱清单：人工按每箱不同数量填（空格/逗号分隔），与「等量快捷」二选一
  const [repackMode, setRepackMode] = useState<'quick' | 'list'>('quick')
  const [itemsStr, setItemsStr] = useState('')
  const listInput = useRef<HTMLInputElement>(null)
  const [allowDecimal, setAllowDecimal] = useState(true)
  const [printLabel, setPrintLabel] = useState(true)
  const [dimension, setDimension] = useState<{ productId: number; warehouseId: number } | null>(null)
  const [lastConfirmBatch, setLastConfirmBatch] = useState<{
    title: string
    subtitle: string
    oldBarcodes: string[]
    items: NewBarcodeConfirmItem[]
    jobIds: number[]
  } | null>(null)
  const splitAction = usePdaSplitRecovery({ active, onConfirmed: (res, recovered) => {
    const jobIds = res.printJobIds ?? []
    const items: NewBarcodeConfirmItem[] = (res.pendingConfirmContainers && res.pendingConfirmContainers.length > 0)
      ? res.pendingConfirmContainers.map((c) => ({
          containerId: c.containerId,
          barcode: c.barcode,
          qty: c.qty,
          productId: res.productId,
          label: c.isRemainder ? '原箱余量新码' : '新散件盒',
          isRemainder: c.isRemainder,
        }))
      : [
          { productId: res.productId, containerId: res.newContainerId, barcode: res.newBarcode, qty: Number(qtyStr) || 0, label: '新散件盒' },
          ...(res.remainderContainerId && res.remainderBarcode
            ? [{ productId: res.productId, containerId: res.remainderContainerId, barcode: res.remainderBarcode, qty: Number(res.remainderQty || 0), label: '原箱余量新码', isRemainder: true }]
            : []),
        ]
    const oldBarcodes = res.sourceRemainingAfter === 0 && res.sourceBarcode && !/^B/i.test(res.sourceBarcode)
      ? [res.sourceBarcode]
      : []
    setLastConfirmBatch({
      title: '拆出散件盒完成 · 请打印并扫码确认',
      subtitle: res.remainderBarcode
        ? `新散件盒 ${res.newBarcode}，原箱余量已生成新码 ${res.remainderBarcode}`
        : `新散件盒 ${res.newBarcode}；原码余量 ${res.sourceRemainingAfter}`,
      oldBarcodes,
      items,
      jobIds,
    })
    ok(`${recovered ? '已核对：' : ''}拆分成功：新散件盒条码 ${res.newBarcode}${res.remainderBarcode ? `；余量新码 ${res.remainderBarcode}` : `；原码余量 ${res.sourceRemainingAfter}`}`)
    if (Number(res.noPrinterCount) + Number(res.renderFailedCount) > 0) err('有标签未打印，请在打印记录中核对并补打')
    finishReset()
  } })

  // 一大箱拆成多个小/中箱（I → 多 I，不依赖散件盒）
  const splitCasesAction = useCriticalPdaAction<SplitContainerCasesResult>({
    active,
    action: `inventory.container.split-cases.${boxId ?? 'none'}`,
    requestAction: 'inventory.container.split-cases',
    label: '拆成多个小箱',
    retryExecutor: (record, key, config) => {
      const body = record.metadata?.requestBody as {
        containerId?: number
        payload?: SplitContainerCasesBody
      } | undefined
      if (!body?.containerId || !body.payload) {
        throw Error('原拆箱参数不完整，请只查询原结果')
      }
      return splitContainerToCasesApi(body.containerId, body.payload, key, 'pda', config)
    },
    onConfirmed: (res, ctx) => {
      const codes = res.created.map((c) => `${c.barcode}(${c.qty})`).join('、')
      setLastConfirmBatch({
        title: '整件拆成多小箱完成 · 请打印并扫码确认',
        subtitle: `共生成 ${res.created.length} 个新条码${res.remainderContainer ? `（含原箱余量新码 ${res.remainderContainer.barcode}）` : ''}`,
        oldBarcodes: [res.sourceBarcode],
        items: res.created.map((c) => ({
          containerId: c.containerId,
          barcode: c.barcode,
          qty: c.qty,
          productId: res.productId,
          label: c.isRemainder ? '原箱余量新码' : '新小箱',
          isRemainder: c.isRemainder,
        })),
        jobIds: res.printJobIds ?? [],
      })
      ok(`${ctx.recovered ? '已核对：' : ''}拆箱成功：已生成 ${res.created.length} 个新条码：${codes}，请打印并逐一扫码确认`)
      const failed = Number(res.noPrinterCount || 0) + Number(res.renderFailedCount || 0)
      if (failed > 0) {
        const parts = []
        if (Number(res.noPrinterCount || 0) > 0) parts.push(`${res.noPrinterCount} 个无可用打印机`)
        if (Number(res.renderFailedCount || 0) > 0) parts.push(`${res.renderFailedCount} 个标签渲染失败`)
        err(`${failed} 个标签未打印（${parts.join('，')}），可在打印记录页补打`)
      }
      finishReset()
    },
  })

  // 还原整件走 useCriticalPdaAction：请求键随 pending 记录持久化，resource action 精确绑定盒，
  // 未确认期间不允许取消/改目标，也不按当前显示数量猜本次成功。
  const repackAction = useCriticalPdaAction<PlasticBoxRepackResult>({
    active,
    action: `plastic_box.repack.${boxId ?? 'none'}`,
    label: '还原整件',
    retryExecutor: (record, key, config) => {
      const body = record.metadata?.requestBody as {
        boxId?: number
        payload?: { perBoxQty?: number; boxCount?: number; items?: number[] }
      } | undefined
      if (!body?.boxId || !body.payload) {
        throw Error('原还原整件参数不完整，请只查询原结果')
      }
      return repackPlasticBoxApi(body.boxId, body.payload, key, 'pda', config)
    },
    onConfirmed: (res, ctx) => {
      const codes = res.created.map((c) => `${c.barcode}(${c.qty})`).join('、')
      setLastConfirmBatch({
        title: '盒还原整件完成 · 请打印并扫码确认',
        subtitle: `已生成 ${res.created.length} 个新整件码；散件盒余 ${res.boxRemainingAfter}`,
        oldBarcodes: [],
        items: res.created.map((c) => ({
          containerId: c.containerId,
          barcode: c.barcode,
          qty: c.qty,
          label: '新整件',
        })),
        jobIds: res.printJobIds ?? [],
      })
      ok(`${ctx.recovered ? '已核对：' : ''}已生成 ${res.created.length} 个整件码：${codes}；盒内余 ${res.boxRemainingAfter}，请打印并逐一扫码确认`)
      const failed = Number(res.noPrinterCount || 0) + Number(res.renderFailedCount || 0)
      if (failed > 0) {
        const parts = []
        if (Number(res.noPrinterCount || 0) > 0) parts.push(`${res.noPrinterCount} 个无可用打印机`)
        if (Number(res.renderFailedCount || 0) > 0) parts.push(`${res.renderFailedCount} 个标签渲染失败`)
        err(`${failed} 个标签未打印（${parts.join('，')}），可在打印记录页补打`)
      }
      // 已确定成功：用内部复位（不经防取消闸），保证正常成功与查回执成功都能回到扫码态
      finishReset()
    },
  })

  const loadMut = useMutation({
    mutationFn: async ({ bc, owner }: { bc: string; owner: ReturnType<typeof captureRead> }) => {
      const d = await getContainerByBarcodeApi(bc, owner.config)
      if (!owner.current()) return null
      if (d.containerStatus === 'waiting_putaway') {
        throw new Error(d.transferOrderId != null ? PDA_TRANSFER_IN_TRANSIT : '待上架库存条码不能操作')
      }
      if (d.lockedByTaskId) throw new Error(`该条码已被拣货任务 ${d.lockedByTaskNo ?? `#${d.lockedByTaskId}`} 锁定，不能操作`)
      const isBox = d.containerKind === 'plastic_box'
      if (fixedMode && (fixedMode === 'repack') !== isBox) throw new Error(fixedMode === 'repack' ? '本动作须扫散件盒B码，不能扫整件库存码' : '本动作须扫整件库存I码，不能扫散件盒')
      return d
    },
    onSuccess: (d, { owner }) => {
      if (!d || !owner.current()) return
      setFormContext(owner.contextKey)
      const isBox = d.containerKind === 'plastic_box'
      const nextMode: Mode = isBox ? 'repack' : (preferCases ? 'cases' : 'split')
      setDimension({ productId: d.productId, warehouseId: d.warehouseId })
      setMode(nextMode)
      setBoxId(d.containerId)
      setBarcode(d.barcode)
      setProductCode(d.productCode)
      setProductName(d.productName)
      setProductHint(`${d.productName}（${d.productCode}）`)
      setRemaining(d.remainingQty)
      setAllowDecimal(d.allowDecimalQty !== false)
      setQtyStr('1')
      setPerBoxQty('1')
      setBoxCount(nextMode === 'cases' ? '2' : '1')
      setItemsStr('')
      setStep('form')
      ok(`已识别 ${d.barcode}：${isBox ? '还原整件' : nextMode === 'cases' ? '拆成多个小箱' : '拆出散件盒'}`)
    },
    onError: (e: unknown, { owner }) => { if (owner.current()) err(formatPdaInventoryError(e, '查询失败')) },
  })

  /** 还原整件：B → 逐箱 qty → 生成 I（useCriticalPdaAction 提交，pending 时挂回查原回执） */
  // 关页重挂恢复：pending 记录持久化，但 action 依赖 boxId；重挂后按前缀扫本功能记录，
  // 校验「action 里的资源 ID == metadata.boxId」后再恢复原盒与表单快照。
  const { records } = usePendingRequests()
  const myPendings = useMemo(
    () => records.filter((r) => !r.unverifiedOwner && r.action.startsWith('plastic_box.repack.')),
    [records],
  )
  const myCasesPendings = useMemo(
    () => records.filter((r) => !r.unverifiedOwner && r.action.startsWith('inventory.container.split-cases.')),
    [records],
  )
  const [restored, setRestored] = useState(false)
  // 是否为「从待确认快照恢复」的界面（用于把余量标注成历史快照，避免被当成当前库存）
  const [restoredSnapshot, setRestoredSnapshot] = useState(false)
  useEffect(() => {
    if (restored || boxId || (fixedMode && fixedMode !== 'repack') || splitAction.records.length) return
    const rec = myPendings.find((r) => {
      const m = r.metadata as { boxId?: number } | undefined
      return m?.boxId != null && Number(m.boxId) > 0 && r.action === `plastic_box.repack.${Number(m.boxId)}`
    })
    if (!rec) return
    const m = rec.metadata as {
      boxId: number; barcode?: string; mode?: 'quick' | 'list'
      items?: number[]; perBoxQty?: number; boxCount?: number; remaining?: number
    }
    setFormContext(plasticReadContext())
    setBoxId(Number(m.boxId))
    setBarcode(m.barcode ?? `#${m.boxId}`)
    // 用**原提交时的余量快照**（不是当前库存，也不用默认 0），并标为历史快照
    if (Number.isFinite(Number(m.remaining))) setRemaining(Number(m.remaining))
    setRestoredSnapshot(true)
    setMode('repack')
    if (m.mode === 'list' && Array.isArray(m.items)) {
      setRepackMode('list')
      setItemsStr(m.items.join(' '))
    } else {
      setRepackMode('quick')
      setPerBoxQty(String(m.perBoxQty ?? 1))
      setBoxCount(String(m.boxCount ?? 1))
    }
    setStep('form')
    setRestored(true)
  }, [myPendings, restored, boxId, fixedMode, splitAction.records.length])

  // 整件拆成多小箱（I → 多 I）关页重挂恢复：按前缀匹配原 pending 记录并还原资源 ID 与快照
  useEffect(() => {
    if (restored || boxId || (fixedMode && fixedMode !== 'cases') || splitAction.records.length) return
    const rec = myCasesPendings.find((r) => {
      const m = r.metadata as { containerId?: number } | undefined
      return m?.containerId != null && Number(m.containerId) > 0 && r.action === `inventory.container.split-cases.${Number(m.containerId)}`
    })
    if (!rec) return
    const m = rec.metadata as {
      containerId: number; barcode?: string; mode?: 'quick' | 'list'
      items?: number[]; perBoxQty?: number; boxCount?: number; remaining?: number
    }
    setFormContext(plasticReadContext())
    setBoxId(Number(m.containerId))
    setBarcode(m.barcode ?? `#${m.containerId}`)
    if (Number.isFinite(Number(m.remaining))) setRemaining(Number(m.remaining))
    setRestoredSnapshot(true)
    setMode('cases')
    if (m.mode === 'list' && Array.isArray(m.items)) {
      setRepackMode('list')
      setItemsStr(m.items.join(' '))
    } else {
      setRepackMode('quick')
      setPerBoxQty(String(m.perBoxQty ?? 1))
      setBoxCount(String(m.boxCount ?? 2))
    }
    setStep('form')
    setRestored(true)
  }, [myCasesPendings, restored, boxId, fixedMode, splitAction.records.length])

  const submitRepack = useCallback(async () => {
    if (!active || !contextCurrent || !canExecute || !boxId) return
    let body: { perBoxQty?: number; boxCount?: number; items?: number[] }
    if (repackMode === 'list') {
      const tokens = itemsStr.split(/[\s,，]+/).filter(Boolean)
      if (!tokens.length) { err('请填写逐箱数量'); return }
      for (const token of tokens) {
        const tokenErr = quantityInputError(token, !allowDecimal)
        if (tokenErr) { err(`逐箱数量「${token}」${tokenErr}`); return }
      }
      const list = tokens.map(Number)
      if (list.some((v) => !Number.isFinite(v) || v <= 0)) { err('逐箱数量必须是大于 0 的数字'); return }
      const sum = roundQuantity(list.reduce((a, b) => a + b, 0))
      if (sum > remaining) { err(`合计 ${sum} 超过盒内余量 ${remaining}`); return }
      body = { items: list }
    } else {
      const perErr = quantityInputError(perBoxQty, !allowDecimal)
      if (perErr) { err(`每箱数量${perErr}`); return }
      const per = Number(perBoxQty)
      const cnt = Number(boxCount)
      if (!Number.isFinite(per) || per <= 0) { err('每箱数量无效'); return }
      if (!Number.isInteger(cnt) || cnt <= 0) { err('箱数无效'); return }
      const total = roundQuantity(per * cnt)
      if (total > remaining) { err(`合计 ${total} 超过盒内余量 ${remaining}`); return }
      body = { perBoxQty: per, boxCount: cnt }
    }
    try {
      const res = await repackAction.run(
        (requestKey, config) => config
          ? repackPlasticBoxApi(boxId, body, requestKey, 'pda', config)
          : repackPlasticBoxApi(boxId, body, requestKey, 'pda'),
        // 原提交快照：原盒 + 原箱数/清单（不依赖界面当前值）
        // remaining 也冻结进快照：重挂后若只剩默认 0，会把原提交清单算成「盒内 0 / 负留量」
        { boxId, barcode, mode: repackMode, remaining, ...body, requestBody: { boxId, payload: body } },
      )
      if (res.kind === 'pending') {
        err('结果未确认，请点「确认上次结果」核对原提交，暂勿重复提交')
      }
    } catch (e) {
      err(formatPdaActionError(e, '还原整件未提交成功'))
    }
  }, [active, contextCurrent, canExecute, boxId, barcode, allowDecimal, repackMode, itemsStr, perBoxQty, boxCount, remaining, repackAction, err])

  const submitSplitCases = useCallback(async () => {
    if (!active || !contextCurrent || !canExecute || !boxId) return
    let body: SplitContainerCasesBody
    if (repackMode === 'list') {
      const tokens = itemsStr.split(/[\s,，]+/).filter(Boolean)
      if (!tokens.length) { err('请填写逐箱数量'); return }
      for (const token of tokens) {
        const tokenErr = quantityInputError(token, !allowDecimal)
        if (tokenErr) { err(`逐箱数量「${token}」${tokenErr}`); return }
      }
      const list = tokens.map(Number)
      if (list.some((v) => !Number.isFinite(v) || v <= 0)) { err('逐箱数量必须是大于 0 的数字'); return }
      const sum = roundQuantity(list.reduce((a, b) => a + b, 0))
      if (sum > remaining) { err(`各箱合计 ${sum} 超过原箱余量 ${remaining}`); return }
      if (sum === remaining && list.length === 1) { err('单箱全量拆出与原箱一致，请拆成至少 2 箱'); return }
      body = { items: list, printLabel: true }
    } else {
      const perErr = quantityInputError(perBoxQty, !allowDecimal)
      if (perErr) { err(`每箱数量${perErr}`); return }
      const per = Number(perBoxQty)
      const cnt = Number(boxCount)
      if (!Number.isFinite(per) || per <= 0) { err('每箱数量无效'); return }
      if (!Number.isInteger(cnt) || cnt <= 0) { err('箱数无效'); return }
      const total = roundQuantity(per * cnt)
      if (total > remaining) { err(`各箱合计 ${total} 超过原箱余量 ${remaining}`); return }
      if (total === remaining && cnt === 1) { err('单箱全量拆出与原箱一致，请拆成至少 2 箱'); return }
      body = { perBoxQty: per, boxCount: cnt, printLabel: true }
    }
    try {
      const res = await splitCasesAction.run(
        (requestKey, config) => config
          ? splitContainerToCasesApi(boxId, body, requestKey, 'pda', config)
          : splitContainerToCasesApi(boxId, body, requestKey, 'pda'),
        { containerId: boxId, barcode, mode: repackMode, remaining, ...body, requestBody: { containerId: boxId, payload: body } },
      )
      if (res.kind === 'pending') {
        err('拆箱结果未确认，请点「确认上次结果」核对原提交，暂勿重复提交')
      }
    } catch (e) {
      err(formatPdaActionError(e, '拆箱未提交成功'))
    }
  }, [active, contextCurrent, canExecute, boxId, barcode, allowDecimal, repackMode, itemsStr, perBoxQty, boxCount, remaining, splitCasesAction, err])

  // 原拆分快照恢复不取当前库存、不自动POST。残缺快照只提供查询入口。
  useEffect(() => {
    const rec = splitAction.records.find(r => r.endpoint === splitEndpoint())
    if (!rec || boxId || (fixedMode && fixedMode !== 'split')) return
    setFormContext(plasticReadContext())
    setMode('split'); setBoxId(rec.sourceContainerId); setBarcode(rec.sourceBarcode ?? `#${rec.sourceContainerId}`)
    setProductHint('原提交数据，请先核对结果'); setRemaining(rec.remaining ?? 0)
    setQtyStr(rec.body ? String(rec.body.qty) : ''); setPrintLabel(rec.body?.printLabel ?? false)
    setRestoredSnapshot(true); setStep('form')
  }, [splitAction.records, boxId, fixedMode])
  const submitSplit = async () => {
    if (!active || !contextCurrent || !canExecute || !boxId || !barcode || !dimension) return
    const qtyErr = quantityInputError(qtyStr, !allowDecimal)
    if (qtyErr) { err(`拆分数量${qtyErr}`); return }
    const qty = Number(qtyStr)
    if (!Number.isFinite(qty) || qty <= 0 || qty >= remaining) { err('拆分数量须大于0且小于剩余数量'); return }
    try { await splitAction.run({ sourceContainerId: boxId, sourceBarcode: barcode, ...dimension, remaining }, { qty, printLabel }) }
    catch (error) { err(formatPdaActionError(error, '拆分未提交')) }
  }

  /**
   * 内部复位（**已确定成功**后调用）：不经防取消闸。
   *
   * 成功那一刻回调闭包里的 phase 可能仍是 submitting（正常成功）或 pending/confirming
   * （查回执成功），若走带 guard 的 resetToScan 会被自己拦住、界面永远回不到扫码态。
   */
  const finishReset = () => {
    setStep('scan')
    setBoxId(null)
    setBarcode(null)
    setProductCode(null)
    setProductName(null)
    setProductHint('')
    setRemaining(0)
    setQtyStr('1')
    setDimension(null)
    setFormContext(null)
    setPerBoxQty('1')
    setBoxCount('1')
    setItemsStr('')
    setRestored(false)
    setRestoredSnapshot(false)
  }

  /** 用户主动取消/重新扫码：仍带 guard（待确认时不能把记录藏起来） */
  const resetToScan = () => {
    if (splitAction.blocked || repackAction.phase === 'submitting' || repackAction.phase === 'pending'
        || repackAction.phase === 'confirming' || repackAction.pendingRecord
        || splitCasesAction.phase === 'submitting' || splitCasesAction.phase === 'pending'
        || splitCasesAction.phase === 'confirming' || splitCasesAction.pendingRecord) {
      err('有原作业结果待确认，请先核对，暂勿重新扫码或切换目标')
      return
    }
    finishReset()
  }

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    if (!active || !canExecute || splitAction.blocked || repackAction.submitBlocked || splitCasesAction.submitBlocked) return 'ignored'
    const parsed = parseBarcode(raw)
    if (parsed.type !== 'container' && parsed.type !== 'unknown') {
      err('扫描库存条码或散件盒条码')
      return 'rejected'
    }
    const owner = captureRead()
    try {
      const data = await loadMut.mutateAsync({ bc: raw.trim(), owner })
      return data && owner.current() ? 'accepted' : 'ignored'
    } catch { return owner.current() ? 'rejected' : 'ignored' }
  }, [err, loadMut, active, canExecute, captureRead, splitAction.blocked, repackAction.submitBlocked, splitCasesAction.submitBlocked])

  // 未确认期间锁住输入与模式：不能一边等回执一边改目标/改数量（防止「按当前输入猜成功」）
  const repackLocked = repackAction.phase === 'submitting'
    || repackAction.phase === 'pending'
    || repackAction.phase === 'confirming'
    || Boolean(repackAction.pendingRecord)
  const casesLocked = splitCasesAction.phase === 'submitting'
    || splitCasesAction.phase === 'pending'
    || splitCasesAction.phase === 'confirming'
    || Boolean(splitCasesAction.pendingRecord)

  const pending = fixedMode === 'repack'
    ? repackLocked
    : fixedMode === 'cases'
      ? casesLocked
      : fixedMode === 'split'
        ? splitAction.blocked
        : splitAction.blocked || repackLocked || casesLocked
  useEffect(() => {
    const hasInput = step !== 'scan'
    onDraft(hasInput && !pending)
    onWorkStateChange?.({ hasInput, pending })
  }, [step, pending, onDraft, onWorkStateChange])
  const perNum = Number(perBoxQty)
  const cntNum = Number(boxCount)
  const estTotal = Number.isFinite(perNum) && Number.isInteger(cntNum) && perNum > 0 && cntNum > 0 ? Math.round(perNum * cntNum * 100) / 100 : 0
  const listTokens = itemsStr.split(/[\s,，]+/).filter(Boolean)
  const listQtys = listTokens.map(Number).filter(v => Number.isFinite(v) && v > 0)
  const listLocked = mode === 'repack' ? repackLocked : casesLocked
  const nextBox = () => {
    const input = listInput.current
    if (!input || listLocked) return
    // 数字键盘不一定有逗号或空格。保留整串粘贴，下一箱只追加一个分隔符。
    const invalid = listTokens.find(token => quantityInputError(token, !allowDecimal) || Number(token) <= 0)
    if (invalid) {
      err(`逐箱数量「${invalid}」${quantityInputError(invalid, !allowDecimal) ?? '须大于 0'}`)
      return
    }
    input.setSelectionRange(input.value.length, input.value.length)
    if (listTokens.length && !/[\s,，]$/.test(itemsStr)) setItemsStr(itemsStr + ' ')
  }
  const listCount = listQtys.length
  const listSum = Math.round(listQtys.reduce((a, b) => a + b, 0) * 100) / 100

  const showConfirm = step === 'scan' && Boolean(lastConfirmBatch)
  const confirmItems = useMemo(
    () => (showConfirm && lastConfirmBatch ? lastConfirmBatch.items : []),
    [showConfirm, lastConfirmBatch],
  )
  const confirmOldBarcodes = useMemo(
    () => (showConfirm && lastConfirmBatch ? lastConfirmBatch.oldBarcodes : []),
    [showConfirm, lastConfirmBatch],
  )
  const barcodeConfirm = useNewBarcodeConfirm({
    items: confirmItems,
    oldBarcodes: confirmOldBarcodes,
    active: active && canExecute && showConfirm,
  })

  return (
    <div className="flex min-h-screen flex-1 flex-col bg-background">
      <PdaHeader
        title={fixedMode === 'cases' ? '整件拆成多小箱' : fixedMode === 'split' ? '拆出散件盒' : fixedMode === 'repack' ? '盒还原整件' : LEGACY_PAGE_TITLE}
        onBack={onBack ?? (() => navigate('/pda'))}
      />
      <PdaFlash flash={contextCurrent ? flash ?? notice : null} />
      {!canExecute && <p className="px-4 py-2 text-sm text-warning-ink">当前无拆分执行权限，仍可核对本人原拆分结果。</p>}
      {fixedMode !== 'split' && fixedMode !== 'cases' && <PdaCriticalActionNotice {...repackAction}
        onConfirm={() => void repackAction.confirmPending()}
        onRetry={repackAction.canRetry ? () => { void repackAction.retryPending() } : undefined}
        onClear={repackAction.clearPending}
        onDismissError={repackAction.clearError} />}
      {fixedMode !== 'repack' && fixedMode !== 'split' && <PdaCriticalActionNotice {...splitCasesAction}
        onConfirm={() => void splitCasesAction.confirmPending()}
        onRetry={splitCasesAction.canRetry ? () => { void splitCasesAction.retryPending() } : undefined}
        onClear={splitCasesAction.clearPending}
        onDismissError={splitCasesAction.clearError} />}
      {fixedMode !== 'cases' && <PdaSplitRecoveryPanel recovery={splitAction} onError={err} />}

      <div className="flex-1 overflow-y-auto px-4 py-4 max-w-md mx-auto w-full space-y-4">
        {showConfirm && lastConfirmBatch && (
          <PdaNewBarcodeConfirmCard
            title={lastConfirmBatch.title}
            subtitle={lastConfirmBatch.subtitle}
            oldBarcodes={confirmOldBarcodes}
            printJobIds={lastConfirmBatch.jobIds}
            printLabel="打印全部新条码"
            confirm={barcodeConfirm}
          />
        )}
        {step === 'scan' && !lastConfirmBatch && (
          <PdaEmptyCard
            icon={<Scissors className="h-12 w-12 text-muted-foreground" />}
            title={fixedMode === 'repack' ? '扫描散件盒条码还原整件' : fixedMode === 'cases' ? '扫描大箱库存条码拆成多小箱' : fixedMode === 'split' ? '扫描整件库存条码拆出散件' : '扫码选择拆箱方式'}
            description={fixedMode === 'repack' ? '扫描散件盒 B 码，填写各整件数量生成整件库存码' : fixedMode === 'cases' ? '扫描整件库存 I 码，按等量或逐箱拆分生成多个小/中箱 I 码' : fixedMode === 'split' ? '扫描整件库存 I 码，填写拆出散件数量生成散件盒' : '整件码 I 可拆小箱或拆出散件盒。盒码 B 可还原整件。'}
          />
        )}

        {!contextCurrent && <div role="alert" className="space-y-2 rounded border border-warning/30 bg-warning/10 p-3 text-sm text-warning-ink"><p>账号、服务器或权限已变。请先核对原作业，再重新扫码。</p><Button className="px-3" size="lg" variant="outline" onClick={resetToScan}>重新扫码</Button></div>}
        {step === 'form' && boxId && contextCurrent && (
          <div className="rounded-2xl border border-primary/30 bg-primary/5 p-4 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-mono text-xl font-black text-foreground [overflow-wrap:anywhere]">{barcode}</p>
                {(productCode || productName)
                  ? <PdaProductIdentity code={productCode} name={productName} view="detail" />
                  : productHint ? <p className="text-sm text-foreground">{productHint}</p> : null}
              </div>
              <div className="shrink-0 rounded-xl bg-background/80 px-2.5 py-1 text-right tabular-nums">
                <p className="text-xs text-muted-foreground">{restoredSnapshot ? '原余量' : '当前余量'}</p>
                <p className="text-xl font-black leading-tight text-primary">{remaining}</p>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              作业方向：<span className="font-semibold text-foreground">{mode === 'repack' ? '还原整件（盒 → 整件码）' : mode === 'cases' ? '拆成多个小箱（大箱 → 多小箱 I 码）' : '拆出散件盒（整件 → 盒）'}</span>
            </p>
            {!fixedMode && !preferCases && mode !== 'repack' && (
              <PdaSegmentedControl
                value={mode}
                onChange={(v) => setMode(v)}
                disabled={splitAction.blocked || casesLocked}
                ariaLabel="整件拆分目标"
                options={[
                  { value: 'split', label: '拆出散件盒' },
                  { value: 'cases', label: '拆成多个小箱' },
                ]}
              />
            )}
            <p className="sr-only">
              {restoredSnapshot ? '盒内余量（原提交时数据）' : '当前余量'}：{remaining}
            </p>

            {mode === 'repack' || mode === 'cases' ? (
              <>
                <PdaSegmentedControl
                  value={repackMode}
                  onChange={setRepackMode}
                  disabled={mode === 'repack' ? repackLocked : casesLocked}
                  ariaLabel={mode === 'repack' ? '还原整件录入方式' : '拆成小箱录入方式'}
                  options={[
                    { value: 'quick', label: '等量快捷' },
                    { value: 'list', label: '逐箱清单' },
                  ]}
                />

                {repackMode === 'quick' ? (
                  <>
                    <div data-pda-quantity-group className="flex gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <label htmlFor={`${fieldId}-per-box`} className="text-xs text-muted-foreground">每箱数量</label>
                        <Input id={`${fieldId}-per-box`} quantity {...pdaQuantityInput(allowDecimal, true)} min={allowDecimal ? 0.01 : 1} value={perBoxQty} disabled={mode === 'repack' ? repackLocked : casesLocked}
                          onChange={e => setPerBoxQty(e.target.value)} className="min-h-11 font-mono text-lg tabular-nums" />
                      </div>
                      <div className="flex-1 space-y-1">
                        <label htmlFor={`${fieldId}-box-count`} className="text-xs text-muted-foreground">箱数</label>
                        <Input id={`${fieldId}-box-count`} quantity {...pdaQuantityInput(false)} min={1} max={100} value={boxCount} disabled={mode === 'repack' ? repackLocked : casesLocked}
                          onChange={e => setBoxCount(e.target.value)} className="min-h-11 font-mono text-lg tabular-nums" />
                      </div>
                    </div>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      将生成 <span className="font-semibold text-foreground">{estTotal > 0 ? Math.floor(cntNum) : 0}</span> 个{mode === 'cases' ? '小箱整件码' : '整件码'}，合计
                      <span className="font-semibold text-foreground"> {estTotal}</span>，{mode === 'cases' ? '原箱留' : '盒内留'}
                      <span className="font-semibold text-foreground"> {Math.max(0, Math.round((remaining - estTotal) * 100) / 100)}</span>
                    </p>
                  </>
                ) : (
                  <>
                    <div className="space-y-1">
                      <label htmlFor={`${fieldId}-box-list`} className="text-xs text-muted-foreground">逐箱数量（也可粘贴空格或逗号分隔的清单）</label>
                      <div className="flex gap-2">
                        <Input
                          ref={listInput}
                          id={`${fieldId}-box-list`}
                          type="text"
                          inputMode={allowDecimal ? 'decimal' : 'numeric'}
                          autoComplete="off"
                          enterKeyHint="next"
                          value={itemsStr}
                          disabled={listLocked}
                          onChange={e => setItemsStr(e.target.value)}
                          onKeyDown={e => {
                            if (e.key !== 'Enter' || isComposingKey(e)) return
                            e.preventDefault()
                            if (!e.repeat) nextBox()
                          }}
                          placeholder="如 25 20 15"
                          className="min-h-11 min-w-0 flex-1 font-mono text-lg tabular-nums"
                        />
                        <Button type="button" variant="outline" className="min-h-11 shrink-0 px-3"
                          disabled={listLocked || listTokens.length === 0}
                          onMouseDown={e => e.preventDefault()} onClick={nextBox}>
                          下一箱
                        </Button>
                      </div>
                    </div>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      共 <span className="font-semibold text-foreground">{listCount}</span> 箱，合计
                      <span className="font-semibold text-foreground"> {listSum}</span>，{mode === 'cases' ? '原箱留' : '盒内留'}
                      <span className="font-semibold text-foreground"> {Math.max(0, Math.round((remaining - listSum) * 100) / 100)}</span>
                    </p>
                  </>
                )}
                {mode === 'cases' && (
                  <p className="rounded-lg bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                    确认后原旧条码立即失效（无识别），若有余量将同步生成全新整件码；打印贴标后逐一扫码确认即可生效在库。
                  </p>
                )}
              </>
            ) : (
              <>
                <div className="space-y-1">
                  <label htmlFor={`${fieldId}-split-qty`} className="text-xs text-muted-foreground">拆分数量</label>
                  <Input id={`${fieldId}-split-qty`} quantity {...pdaQuantityInput(allowDecimal)} min={allowDecimal ? 0.01 : 1} max={Math.max(0, roundQuantity(remaining - (allowDecimal ? 0.01 : 1)))}
                    value={qtyStr} disabled={splitAction.blocked} onChange={e => setQtyStr(e.target.value)} className="min-h-11 font-mono text-lg tabular-nums" />
                </div>
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="checkbox" checked={printLabel} disabled={splitAction.blocked} onChange={e => setPrintLabel(e.target.checked)}
                    className="h-4 w-4 rounded border-border" />
                  同时准备新散件盒条码标签
                </label>
                <p className="rounded-lg bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                  提交后原旧整件条码立即失效（无识别），余量会生成全新整件码；打印贴标后逐一扫码确认生效。
                </p>
              </>
            )}
          </div>
        )}
      </div>

      {showConfirm && (
        <PdaNewBarcodeConfirmBottomBar
          confirm={barcodeConfirm}
          onDismiss={() => setLastConfirmBatch(null)}
        />
      )}

      {step === 'scan' && !lastConfirmBatch && (
        <PdaBottomBar>
          <PdaScanner onScan={handleScan} placeholder={scanPrompt} busy={loadMut.isPending} disabled={!active || !canExecute || loadMut.isPending || splitAction.blocked || repackAction.submitBlocked || splitCasesAction.submitBlocked} />
        </PdaBottomBar>
      )}

      {step === 'form' && boxId && contextCurrent && (
        <PdaBottomBar>
          <div className="flex items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
            <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{barcode}</span>
            <span className="shrink-0">
              {mode === 'repack' || mode === 'cases'
                ? <>本次合计 <strong className="font-semibold text-foreground">{repackMode === 'quick' ? estTotal : listSum}</strong></>
                : <>拆出 <strong className="font-semibold text-foreground">{Number.isFinite(Number(qtyStr)) && Number(qtyStr) > 0 ? Number(qtyStr) : 0}</strong> / 余 <strong className="font-semibold text-foreground">{remaining}</strong></>}
            </span>
          </div>
          <div className="flex gap-2">
            <Button size="lg" variant="outline" className="min-h-11 px-3 flex-1"
              onClick={() => { if (repackAction.phase === 'submitting' || splitCasesAction.phase === 'submitting') { err('提交中，暂勿取消'); return } resetToScan() }}
              disabled={repackAction.phase === 'submitting' || splitCasesAction.phase === 'submitting'}>
              重新扫码
            </Button>
            <Button size="lg"
              className="min-h-11 px-3 flex-1 font-semibold"
              onClick={() => { if (mode === 'repack') void submitRepack(); else if (mode === 'cases') void submitSplitCases(); else void submitSplit() }}
              disabled={!active || !canExecute || (mode === 'repack' ? repackAction.phase === 'submitting' || repackAction.submitBlocked : mode === 'cases' ? splitCasesAction.phase === 'submitting' || splitCasesAction.submitBlocked : splitAction.blocked)}
            >
              {mode === 'repack'
                ? (repackAction.phase === 'submitting' ? '提交中…' : '确认还原')
                : mode === 'cases'
                  ? (splitCasesAction.phase === 'submitting' ? '提交中…' : '确认拆箱')
                  : '确认拆分'}
            </Button>
          </div>
        </PdaBottomBar>
      )}
    </div>
  )
}
