/**
 * PDA 工作台
 * 路由：/pda
 *
 * 结构分两层：
 * - 顶部「常用作业」：高频直达入口，支持按当前登录账号自定义移入/移出与恢复默认
 * - 下方「按业务分类」：4 大业务类折叠收纳（入库作业 / 出库作业 / 库内作业 / 特殊与系统），
 *   点开就地展开并展示汇总待办红点
 *
 * 图标统一用 lucide（不用 emoji）。
 */
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Inbox, ArrowUpFromLine, ArrowDownToLine, ClipboardList,
  ClipboardCheck, Package, PackageOpen, PackagePlus, PackageMinus, PackageX,
  Scissors, ScanSearch, Truck, ArrowLeftRight, Undo2, RotateCcw,
  PencilLine, Smartphone, ShieldAlert, Ban, ChevronDown, Search,
  Settings, MapPin, Link2, ListChecks, Boxes,
  SlidersHorizontal, Plus, Minus, Check, RotateCw,
  type LucideIcon,
} from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import { usePdaRole } from '@/hooks/usePdaRole'
import { stockcheckLabel } from './stockcheck-label'
import { Button } from '@/components/ui/button'
import { toast } from '@/lib/toast'
import { usePdaTodoCounts } from '@/hooks/usePdaTodoCounts'
import type { PdaPerm } from '@/hooks/usePdaRole'
import type { PdaTodoCounts } from '@/api/pda'
import PdaWarehousePicker from '@/components/pda/PdaWarehousePicker'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import SystemBrand from '@/components/shared/SystemBrand'
import { PERMISSIONS } from '@/lib/permission-codes'
import { performSessionLogout } from '@/lib/authSession'
import { formatDisplayDateTime, beijingHour } from '@/lib/dateTime'
import { getDeviceCredential, getDeviceSession } from '@/lib/pdaDeviceBinding'
import { visibleAccountIdentity } from '@/lib/visibleAccountIdentity'
import { usePdaSplitRecovery } from '@/hooks/usePdaSplitRecovery'
import { splitEndpoint } from '@/lib/pdaSplitRecovery'

// 三级语义色：核心主链（入库 info / 出库 primary）、常规辅助（中性 muted）、异常/退回（warning / destructive）
type OpTone = 'primary' | 'info' | 'neutral' | 'warning' | 'danger'
type OpGroupId = 'inbound' | 'outbound' | 'warehouse' | 'special'

const TONE_STYLES: Record<OpTone, { iconBg: string; iconColor: string }> = {
  primary: { iconBg: 'bg-primary/10',     iconColor: 'text-primary' },
  info:    { iconBg: 'bg-info/10',        iconColor: 'text-info-ink' },
  neutral: { iconBg: 'bg-muted',          iconColor: 'text-foreground' },
  warning: { iconBg: 'bg-warning/10',     iconColor: 'text-warning-ink' },
  danger:  { iconBg: 'bg-destructive/10', iconColor: 'text-destructive-ink' },
}

// ── 作业入口（带权限过滤）────────────────────────────────────────────────────
// perms：可空数组。有值 = 需同时具备（canAll，与路由树 required 的 AND 语义一致）；
// anyPerms：多组权限满足任一组即可（用于合并入口，如分拣复核）；
// 无值 = 单个 perm 判断。
// allowWithoutQualification：用于只读库存查询和盘点审批，其余实物作业一律要求库房现场资格。
interface OpEntry {
  icon: LucideIcon
  label: string
  path: string
  group: OpGroupId
  perm: PdaPerm
  perms?: PdaPerm[]
  anyPerms?: PdaPerm[][]
  tone: OpTone
  allowWithoutQualification?: boolean
  // 仅替换已获准入口的显示名称，常用作业仍按路径保存。
  progress?: { label: string; executeAny: PdaPerm[] }
}

interface WorkbenchTile {
  icon: LucideIcon
  label: string
  path: string
  group: OpGroupId
  tone: OpTone
  pinnable?: boolean
}

interface OpGroupMeta {
  id: OpGroupId
  label: string
  icon: LucideIcon
  tone: OpTone
}

const OP_GROUPS: readonly OpGroupMeta[] = [
  { id: 'inbound',   label: '入库作业',   icon: ArrowDownToLine,   tone: 'info' },
  { id: 'outbound',  label: '出库作业',   icon: Truck,             tone: 'primary' },
  { id: 'warehouse', label: '库内作业',   icon: Boxes,             tone: 'neutral' },
  { id: 'special',   label: '特殊与系统', icon: SlidersHorizontal, tone: 'neutral' },
]

const ALL_OPS: readonly OpEntry[] = [
  // ── 入库作业 ──
  { icon: Inbox,           label: '采购收货', path: '/pda/inbound',         group: 'inbound',   perm: PERMISSIONS.INBOUND_ORDER_VIEW, tone: 'info',
    progress: { label: '收货进度', executeAny: [PERMISSIONS.INBOUND_RECEIVE_EXECUTE] } },
  { icon: ArrowUpFromLine, label: '扫码上架', path: '/pda/putaway',         group: 'inbound',   perm: PERMISSIONS.INBOUND_ORDER_VIEW, tone: 'info',
    progress: { label: '上架进度', executeAny: [PERMISSIONS.INBOUND_PUTAWAY_EXECUTE] } },
  { icon: PackagePlus,     label: '销退收货', path: '/pda/sale-return',     group: 'inbound',   perm: PERMISSIONS.RETURN_ORDER_VIEW, tone: 'warning',
    progress: { label: '销退进度', executeAny: [PERMISSIONS.RETURN_ORDER_EXECUTE] } },
  { icon: RotateCcw,       label: '收货撤回', path: '/pda/inbound-void',    group: 'inbound',   perm: PERMISSIONS.INBOUND_ORDER_VOID_EXECUTE, anyPerms: [[PERMISSIONS.INBOUND_ORDER_VIEW], [PERMISSIONS.INBOUND_ORDER_VOID_EXECUTE]], tone: 'danger',
    progress: { label: '撤回进度', executeAny: [PERMISSIONS.INBOUND_ORDER_VOID_EXECUTE] } },

  // ── 出库作业 ──
  { icon: ClipboardList,   label: '扫码拣货', path: '/pda/picking',         group: 'outbound',  perm: PERMISSIONS.WAREHOUSE_TASK_VIEW, tone: 'primary',
    progress: { label: '拣货进度', executeAny: [PERMISSIONS.WAREHOUSE_TASK_PICK] } },
  { icon: ClipboardCheck,  label: '分拣复核', path: '/pda/sort',            group: 'outbound',  perm: PERMISSIONS.SORTING_BIN_VIEW, anyPerms: [[PERMISSIONS.SORTING_BIN_VIEW], [PERMISSIONS.WAREHOUSE_TASK_VIEW], [PERMISSIONS.WAREHOUSE_TASK_SORT], [PERMISSIONS.WAREHOUSE_TASK_CHECK]], tone: 'primary' },
  { icon: Package,         label: '打包装箱', path: '/pda/pack',            group: 'outbound',  perm: PERMISSIONS.WAREHOUSE_TASK_VIEW, tone: 'primary',
    progress: { label: '装箱进度', executeAny: [PERMISSIONS.WAREHOUSE_TASK_PACK] } },
  { icon: Truck,           label: '出库确认', path: '/pda/ship',            group: 'outbound',  perm: PERMISSIONS.WAREHOUSE_TASK_SHIP, anyPerms: [[PERMISSIONS.WAREHOUSE_TASK_VIEW], [PERMISSIONS.WAREHOUSE_TASK_SHIP]], tone: 'primary',
    progress: { label: '出库进度', executeAny: [PERMISSIONS.WAREHOUSE_TASK_SHIP] } },
  { icon: PackageMinus,    label: '采退出库', path: '/pda/purchase-return', group: 'outbound',  perm: PERMISSIONS.WAREHOUSE_TASK_VIEW, tone: 'warning',
    progress: { label: '采退进度', executeAny: [PERMISSIONS.WAREHOUSE_TASK_PICK, PERMISSIONS.WAREHOUSE_TASK_SHIP] } },
  { icon: Undo2,           label: '拣货退回', path: '/pda/cancel-return',   group: 'outbound',  perm: PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN_VIEW, tone: 'danger',
    progress: { label: '退回进度', executeAny: [PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN] } },
  { icon: PencilLine,      label: '改单截停', path: '/pda/adjustments',     group: 'outbound',  perm: PERMISSIONS.WAREHOUSE_TASK_ADJUST_VIEW, tone: 'warning',
    progress: { label: '改单进度', executeAny: [PERMISSIONS.WAREHOUSE_TASK_ADJUST] } },

  // ── 库内作业 ──
  { icon: Search,          label: '库存查询', path: '/pda/inventory-query', group: 'warehouse', perm: PERMISSIONS.INVENTORY_VIEW, tone: 'neutral', allowWithoutQualification: true },
  { icon: MapPin,          label: '库内移库', path: '/pda/move',            group: 'warehouse', perm: PERMISSIONS.INVENTORY_CONTAINER_MOVE, tone: 'neutral' },
  { icon: Scissors,        label: '整件拆合', path: '/pda/case-ops',        group: 'warehouse', perm: PERMISSIONS.INVENTORY_CONTAINER_SPLIT, anyPerms: [[PERMISSIONS.INVENTORY_CONTAINER_SPLIT], [PERMISSIONS.INVENTORY_VIEW]], tone: 'neutral' },
  { icon: PackageOpen,     label: '散件盒',   path: '/pda/plastic-box',     group: 'warehouse', perm: PERMISSIONS.INVENTORY_CONTAINER_SPLIT, anyPerms: [[PERMISSIONS.INVENTORY_CONTAINER_SPLIT], [PERMISSIONS.INVENTORY_VIEW]], tone: 'neutral' },
  { icon: ScanSearch,      label: '扫码盘点', path: '/pda/stockcheck',      group: 'warehouse', perm: PERMISSIONS.STOCKCHECK_VIEW, tone: 'neutral', allowWithoutQualification: true },
  { icon: Link2,           label: '货架绑定', path: '/pda/rack-binding',    group: 'warehouse', perm: PERMISSIONS.RACK_UPDATE, anyPerms: [[PERMISSIONS.RACK_VIEW], [PERMISSIONS.RACK_UPDATE], [PERMISSIONS.LOCATION_VIEW], [PERMISSIONS.LOCATION_UPDATE], [PERMISSIONS.INVENTORY_CONTAINER_MOVE]], tone: 'neutral' },
  { icon: ArrowLeftRight,  label: '调拨出入', path: '/pda/transfer',        group: 'warehouse', perm: PERMISSIONS.TRANSFER_ORDER_VIEW, tone: 'neutral',
    progress: { label: '调拨进度', executeAny: [PERMISSIONS.TRANSFER_ORDER_EXECUTE] } },

  // ── 特殊与系统 ──
  { icon: PackageX,        label: '其他出库', path: '/pda/misc-outbound',   group: 'special',   perm: PERMISSIONS.STOCK_OUTBOUND_EXECUTE, anyPerms: [[PERMISSIONS.STOCK_OUTBOUND_EXECUTE], [PERMISSIONS.INVENTORY_DISPOSAL_EXECUTE], [PERMISSIONS.INVENTORY_VIEW], [PERMISSIONS.INVENTORY_DISPOSAL_VIEW]], tone: 'danger' },
  { icon: ListChecks,      label: '期初核实', path: '/pda/stock-init',      group: 'special',   perm: PERMISSIONS.STOCK_INIT_EXECUTE, anyPerms: [[PERMISSIONS.STOCK_INIT_EXECUTE], [PERMISSIONS.STOCKCHECK_VIEW], [PERMISSIONS.INVENTORY_VIEW], [PERMISSIONS.IMPORT_STOCK_EXECUTE], [PERMISSIONS.STOCK_INIT_APPROVE]], tone: 'info',
    progress: { label: '期初进度', executeAny: [PERMISSIONS.STOCK_INIT_EXECUTE] } },
]

/** 系统设置不设业务权限门槛，统一收纳进「特殊与系统」，不在工作台外部重复展示设置内各项 */
const SETTINGS_ENTRY: WorkbenchTile = {
  icon: Settings,
  label: '系统设置',
  path: '/pda/settings',
  group: 'special',
  tone: 'neutral',
  pinnable: false,
}

/** 默认置顶在首屏「常用作业」的 6 个高频主链入口 */
const DEFAULT_PINNED_PATHS: readonly string[] = [
  '/pda/inbound',
  '/pda/putaway',
  '/pda/picking',
  '/pda/sort',
  '/pda/pack',
  '/pda/ship',
]

const PINNED_STORAGE_PREFIX = 'pda_home_pinned_ops_v1:'

function pinnedStorageKey(userId: number | string | null | undefined): string {
  return `${PINNED_STORAGE_PREFIX}${userId ?? 'anon'}`
}

function readCustomPinnedPaths(userId: number | string | null | undefined): string[] | null {
  try {
    const raw = window.localStorage.getItem(pinnedStorageKey(userId))
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed.filter((x): x is string => typeof x === 'string')
  } catch {
    return null
  }
}

function writeCustomPinnedPaths(userId: number | string | null | undefined, paths: string[] | null): void {
  try {
    const key = pinnedStorageKey(userId)
    if (paths === null) {
      window.localStorage.removeItem(key)
    } else {
      window.localStorage.setItem(key, JSON.stringify(paths))
    }
  } catch {
    // 忽略隐私模式或配额满时的本地存储异常
  }
}

/** 作业入口 path → todo-counts 计数 key。无可数待办的作业不映射（拆分/移库等自主操作入口） */
const OP_TODO_KEY: Partial<Record<string, keyof PdaTodoCounts>> = {
  '/pda/inbound':         'inbound',
  '/pda/putaway':         'putaway',
  '/pda/picking':         'picking',
  '/pda/sort':            'sorting',
  '/pda/check':           'checking',
  '/pda/pack':            'packing',
  '/pda/stockcheck':      'stockcheck',
  '/pda/ship':            'shipping',
  '/pda/purchase-return': 'purchaseReturn',
  '/pda/transfer':        'transfer',
  '/pda/sale-return':     'saleReturn',
  '/pda/cancel-return':   'cancelReturn',
  '/pda/adjustments':     'adjustments',
  '/pda/case-ops':        'pendingConfirm',
  '/pda/misc-outbound':   'miscOutbound',
  '/pda/inbound-void':    'inboundVoid',
  '/pda/stock-init':      'stockInit',
}

function getTodoCount(path: string, todoCounts?: PdaTodoCounts): number {
  if (!todoCounts) return 0
  if (path === '/pda/sort') {
    return (todoCounts.sorting ?? 0) + (todoCounts.checking ?? 0)
  }
  const key = OP_TODO_KEY[path]
  return key ? (todoCounts[key] ?? 0) : 0
}

// ── 主组件 ────────────────────────────────────────────────────────────────────
export default function PdaWorkbench() {
  const navigate = useNavigate()
  const user     = useAuthStore(s => s.user)
  const userId   = user?.id
  // 问候语按北京时间分时段（不依赖设备时区——仓库 PDA 时间被改慢/改快不影响显示）
  const hour     = beijingHour()
  const greeting = hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好'
  const { roleLabel, roleColor, can, canAll, permissionsMissing, hasWarehouseQualification } = usePdaRole()
  const splitRecovery = usePdaSplitRecovery({ active: false })
  const hasSplitRecovery = splitRecovery.records.some(r => r.endpoint === splitEndpoint())
  const [editingPinned, setEditingPinned] = useState(false)
  const [openGroups, setOpenGroups] = useState<Partial<Record<OpGroupId, boolean>>>({})
  const [customPinnedState, setCustomPinnedState] = useState<{
    ownerKey: string
    paths: string[] | null
  }>(() => ({
    ownerKey: pinnedStorageKey(userId),
    paths: readCustomPinnedPaths(userId),
  }))
  const [now, setNow] = useState(() => new Date())

  const currentOwnerKey = pinnedStorageKey(userId)
  const customPinnedPaths = customPinnedState.ownerKey === currentOwnerKey
    ? customPinnedState.paths
    : readCustomPinnedPaths(userId)

  // 登录换票及切仓后立即更新当前仓库和作业入口。
  const [, setBindingTick] = useState(0)
  useEffect(() => {
    const onChange = () => setBindingTick(t => t + 1)
    window.addEventListener('pda:device-binding-change', onChange)
    return () => window.removeEventListener('pda:device-binding-change', onChange)
  }, [])
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 30_000)
    return () => window.clearInterval(id)
  }, [])
  const deviceCredential = getDeviceCredential()
  const deviceBound = !!deviceCredential
  const deviceSession = getDeviceSession()
  const sessionReady = deviceBound && !!deviceSession?.warehouseId
  // 未绑定不查计数；禁用query仍可能保留缓存，展示也须使用同一绑定门。
  const counts = usePdaTodoCounts(sessionReady, deviceSession?.warehouseId)
  const todoCounts = sessionReady && !counts.isError ? counts.data : undefined

  const allowedOps = useMemo(() => ALL_OPS.filter(op => {
    if (!op.allowWithoutQualification && !hasWarehouseQualification) return false
    return op.anyPerms
      ? op.anyPerms.some(group => canAll(group))
      : op.perms ? canAll(op.perms) : can(op.perm)
  }).map(op => {
    if (op.progress && !op.progress.executeAny.some(can)) return { ...op, label: op.progress.label }
    if (op.path === '/pda/stockcheck') {
      const label = stockcheckLabel({
        update: can(PERMISSIONS.STOCKCHECK_UPDATE),
        submit: can(PERMISSIONS.STOCKCHECK_SUBMIT),
        approve: can(PERMISSIONS.STOCKCHECK_APPROVE),
      })
      return { ...op, label }
    }
    if (op.path === '/pda/sort') {
      const sort = can(PERMISSIONS.WAREHOUSE_TASK_SORT)
      const check = can(PERMISSIONS.WAREHOUSE_TASK_CHECK)
      if (!sort || !check) return { ...op, label: check ? '复核确认' : sort ? '分拣入格' : '分拣复核进度' }
    }
    return op
  }), [can, canAll, hasWarehouseQualification])

  const allowedByPath = useMemo(
    () => new Map(allowedOps.map(op => [op.path, op])),
    [allowedOps],
  )

  const defaultPinnedOps = useMemo(() => {
    const preferred = DEFAULT_PINNED_PATHS
      .map(p => allowedByPath.get(p))
      .filter((x): x is OpEntry => !!x)
    return preferred.length > 0 ? preferred : allowedOps.slice(0, 6)
  }, [allowedByPath, allowedOps])

  const pinnedOps = useMemo(() => {
    if (customPinnedPaths === null) return defaultPinnedOps
    return customPinnedPaths
      .map(p => allowedByPath.get(p))
      .filter((x): x is OpEntry => !!x)
  }, [allowedByPath, customPinnedPaths, defaultPinnedOps])

  const pinnedPathSet = useMemo(() => new Set(pinnedOps.map(op => op.path)), [pinnedOps])

  const updatePinned = (nextPaths: string[] | null) => {
    writeCustomPinnedPaths(userId, nextPaths)
    setCustomPinnedState({ ownerKey: currentOwnerKey, paths: nextPaths })
  }

  const togglePin = (path: string) => {
    const base = pinnedOps.map(op => op.path)
    const next = base.includes(path)
      ? base.filter(p => p !== path)
      : [...base, path]
    updatePinned(next)
  }

  const toggleGroup = (id: OpGroupId) => {
    setOpenGroups(prev => ({ ...prev, [id]: !prev[id] }))
  }

  // 4 大业务类分组：未绑定/权限异常时仅保留「特殊与系统 → 系统设置」，确保可绑定、排查或换班退出
  const visibleGroups = useMemo(() => {
    const activeOps = sessionReady && !permissionsMissing ? allowedOps : []
    return OP_GROUPS.map(meta => {
      const entries: WorkbenchTile[] = activeOps
        .filter(op => op.group === meta.id)
        .map(op => ({ ...op, pinnable: true }))
      if (meta.id === 'special') {
        entries.push(SETTINGS_ENTRY)
      }
      const todoTotal = sessionReady
        ? entries.reduce((sum, entry) => sum + getTodoCount(entry.path, todoCounts), 0)
        : 0
      return { meta, entries, todoTotal }
    }).filter(g => g.entries.length > 0)
  }, [allowedOps, sessionReady, permissionsMissing, todoCounts])

  const canUseWorkbench = hasWarehouseQualification || can(PERMISSIONS.STOCKCHECK_APPROVE)
  const canShowWorkbench = sessionReady && !permissionsMissing && canUseWorkbench && allowedOps.length > 0

  return (
    <div className="flex-1 bg-background">
      <div className="border-b border-border bg-card px-4 pt-[max(0.625rem,env(safe-area-inset-top))] pb-2">
        <div className="max-w-md mx-auto">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* 系统品牌（极序，产品门面恒为系统 Logo，不受公司 Logo 影响） */}
            <SystemBrand variant="lockup" boxClassName="h-7 w-7 rounded-lg" wordmarkClassName="h-4" />
            {sessionReady && <PdaWarehousePicker />}
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <h1 className="min-w-0 break-words text-base font-semibold text-foreground">{greeting}，{visibleAccountIdentity(user ?? {}).name}</h1>
            <span className={`shrink-0 rounded-label border px-2.5 py-0.5 text-xs font-semibold ${roleColor}`}>{roleLabel}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <p className="text-xs text-muted-foreground tabular-nums">
              {formatDisplayDateTime(now)}
            </p>
          </div>
        </div>
      </div>

      <div className="max-w-md mx-auto px-4 pt-2.5 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
        {sessionReady && hasSplitRecovery && <button type="button" className="mb-4 w-full rounded-xl border border-warning/30 bg-warning/10 p-3 text-left text-sm text-warning-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => navigate('/pda/split-recovery')}>拆分结果待确认 · 核对本人原请求</button>}
        {deviceBound && !permissionsMissing && hasWarehouseQualification && (can(PERMISSIONS.INVENTORY_CONTAINER_SPLIT) || can(PERMISSIONS.INVENTORY_VIEW)) && (todoCounts?.pendingConfirm ?? 0) > 0 && (
          <button
            type="button"
            onClick={() => navigate('/pda/plastic-box?action=confirm')}
            className="mb-4 w-full rounded-2xl border border-warning/40 bg-warning/10 p-3 text-left transition-all motion-safe:active:scale-95 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <p className="text-sm font-semibold text-warning-ink">
              有 {todoCounts?.pendingConfirm} 个拆合新条码待扫码确认
            </p>
            <p className="mt-0.5 text-xs text-warning-ink">
              未确认前不可拣货，查看待确认条码 →
            </p>
          </button>
        )}
        <div>
          {!deviceBound ? (
            <PdaEmptyCard
              icon={<Smartphone className="h-12 w-12 text-warning-ink" />}
              title="当前 PDA 未绑定设备"
              description="系统已切换为受限模式。未绑定的机器无法执行任何作业，请先到「设备绑定」页面扫码绑定管理员生成的绑定码。"
              actionText="去绑定设备"
              onAction={() => navigate('/pda/bind')}
            />
          ) : !sessionReady ? (
            <PdaWarehousePicker />
          ) : permissionsMissing ? (
            <PdaEmptyCard
              icon={<ShieldAlert className="h-12 w-12 text-warning-ink" />}
              title="权限未加载，PDA 已切换至受限模式"
              description="未获取到权限信息，PDA 部分功能不可用。请重新登录；若仍异常，请联系管理员。"
              actionText="重新登录"
              onAction={() => {
                // 必须走标准登出（2026-09-18 审计 P2）：原先直接调 store 的 logout()，只清了本地会话，
                // 不清 React Query 缓存、不作废服务端 refresh token、也不清 PDA 待确认请求记录。
                // PDA 是共用设备，换班/换人后可能看到上一账号的列表数据与「结果待确认」误报。
                // performSessionLogout 内部已按当前路由 replace 到 /pda/login，无需再 navigate。
                performSessionLogout()
              }}
            />
          ) : !canUseWorkbench ? (
            <PdaEmptyCard
              icon={<Ban className="h-12 w-12 text-destructive-ink" />}
              title="未授予库房现场作业资格"
              description="当前账号无法在 PDA 收货、拣货、出库或变更库存。如需现场作业，请切换到库房作业员账号或联系管理员授权。"
            />
          ) : allowedOps.length === 0 ? (
            <PdaEmptyCard
              icon={<Ban className="h-12 w-12 text-destructive-ink" />}
              title="当前账号没有可用 PDA 作业权限"
              description="当前账号没有收货、拣货、分拣、复核、打包、出库等操作权限。请联系管理员分配权限。"
            />
          ) : (
            <section aria-label="常用作业">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">常用作业</h2>
                {counts.isError && !editingPinned && (
                  <Button type="button" variant="link" aria-label="重试读取待办数量" loading={counts.isFetching}
                    className="-my-2 h-11 px-1 text-sm text-warning-ink"
                    onClick={async () => {
                      const result = await counts.refetch()
                      if (result.isSuccess) toast.success('待办数量已更新')
                    }}>
                    {!counts.isFetching && <RotateCw aria-hidden="true" />}
                    {counts.isFetching ? '更新中…' : '重试待办数量'}
                  </Button>
                )}
                <div className="flex shrink-0 items-center gap-1.5">
                  {editingPinned && customPinnedPaths !== null && (
                    <button
                      type="button"
                      onClick={() => updatePinned(null)}
                      className="relative inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground after:absolute after:-inset-y-[9px] after:inset-x-0 motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <RotateCw className="h-3 w-3" aria-hidden="true" />
                      <span>恢复默认</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setEditingPinned(v => !v)}
                    className={`relative inline-flex h-7 items-center rounded-md border px-2.5 text-xs font-semibold after:absolute after:-inset-y-[9px] after:inset-x-0 motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      editingPinned
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-card text-foreground'
                    }`}
                  >
                    {editingPinned ? '完成' : '编辑常用'}
                  </button>
                </div>
              </div>

              {editingPinned && (
                <p className="mb-2.5 rounded-xl border border-info/30 bg-info/10 px-3 py-2 text-xs text-info-ink">
                  点常用作业移出，点下方分类里的作业添加。按账号自动保存。
                </p>
              )}

              {pinnedOps.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-border bg-card/60 px-4 py-6 text-center text-xs text-muted-foreground">
                  暂无常用作业，点击下方业务分类中的功能即可移入主页。
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2.5 min-[360px]:grid-cols-3">
                  {pinnedOps.map(op => {
                    const Icon = op.icon
                    const tone = TONE_STYLES[op.tone]
                    const count = getTodoCount(op.path, todoCounts)
                    return (
                      <button
                        key={op.path}
                        type="button"
                        aria-label={editingPinned ? `从常用移出 ${op.label}` : undefined}
                        onClick={() => (editingPinned ? togglePin(op.path) : navigate(op.path))}
                        className={`relative flex flex-col items-center justify-center gap-1.5 rounded-xl border bg-card px-1.5 py-2.5 motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                          editingPinned ? 'border-primary/40 border-dashed' : 'border-border'
                        }`}
                      >
                        {editingPinned && (
                          <span
                            aria-hidden="true"
                            className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-destructive text-destructive-foreground"
                          >
                            <Minus className="h-3 w-3" />
                          </span>
                        )}
                        <span className={`relative flex h-9 w-9 items-center justify-center rounded-xl ${tone.iconBg}`}>
                          <Icon className={`h-5 w-5 ${tone.iconColor}`} aria-hidden="true" />
                          {!editingPinned && count > 0 && (
                            <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-md bg-destructive px-1 text-xs font-bold text-destructive-foreground tabular-nums">
                              {count > 99 ? '99+' : count}
                            </span>
                          )}
                        </span>
                        <p className="text-sm font-medium text-foreground text-center leading-tight">{op.label}</p>
                      </button>
                    )
                  })}
                </div>
              )}
            </section>
          )}

          {/* 4 大业务类折叠收纳（入库 / 出库 / 库内 / 特殊与系统） */}
          <section aria-label="按业务分类" className="mt-4 space-y-2.5">
            {canShowWorkbench && (
              <p className="text-xs font-semibold text-muted-foreground">按业务分类</p>
            )}
            {visibleGroups.map(({ meta, entries, todoTotal }) => {
              const GroupIcon = meta.icon
              const groupTone = TONE_STYLES[meta.tone]
              const expanded = editingPinned || Boolean(openGroups[meta.id])
              return (
                <div key={meta.id} className="overflow-hidden rounded-2xl border border-border bg-card">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    disabled={editingPinned}
                    onClick={() => toggleGroup(meta.id)}
                    className={`flex min-h-14 w-full items-center gap-3 px-3.5 py-2.5 text-left max-[359px]:gap-1.5 max-[359px]:px-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      editingPinned ? 'cursor-default' : 'hover:bg-muted/30'
                    }`}
                  >
                    <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${groupTone.iconBg}`}>
                      <GroupIcon className={`h-4 w-4 ${groupTone.iconColor}`} aria-hidden="true" />
                    </span>
                    <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-1.5 gap-y-1">
                      <span className="text-sm font-semibold text-foreground">{meta.label}</span>
                      {todoTotal > 0 && (
                        <span className="rounded-label bg-primary/10 px-2 py-1 text-xs font-semibold text-info-ink tabular-nums">
                          {todoTotal > 99 ? '99+' : todoTotal} 项待办
                        </span>
                      )}
                    </div>
                    {!editingPinned && (
                      <ChevronDown
                        aria-hidden="true"
                        className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
                      />
                    )}
                  </button>

                  {expanded && (
                    <div className="grid grid-cols-2 gap-2.5 border-t border-border/60 bg-muted/20 p-3 min-[360px]:grid-cols-3">
                      {entries.map(op => {
                        const Icon = op.icon
                        const tone = TONE_STYLES[op.tone]
                        const count = sessionReady ? getTodoCount(op.path, todoCounts) : 0
                        const isPinned = pinnedPathSet.has(op.path)
                        const canPinHere = editingPinned && canShowWorkbench && op.pinnable !== false
                        return (
                          <button
                            key={op.path}
                            type="button"
                            aria-label={canPinHere ? (isPinned ? `从常用移出 ${op.label}` : `移入常用 ${op.label}`) : undefined}
                            onClick={() => (canPinHere ? togglePin(op.path) : navigate(op.path))}
                            className={`relative flex flex-col items-center justify-center gap-1.5 rounded-xl border bg-card px-1.5 py-3 motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                              canPinHere && isPinned ? 'border-primary/50 bg-primary/5' : 'border-border'
                            }`}
                          >
                            {canPinHere && (
                              <span
                                aria-hidden="true"
                                className={`absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full ${
                                  isPinned
                                    ? 'bg-primary text-primary-foreground'
                                    : 'border border-border bg-muted text-muted-foreground'
                                }`}
                              >
                                {isPinned ? <Check className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
                              </span>
                            )}
                            <span className={`relative flex h-10 w-10 items-center justify-center rounded-xl ${tone.iconBg}`}>
                              <Icon className={`h-5 w-5 ${tone.iconColor}`} aria-hidden="true" />
                              {!canPinHere && count > 0 && (
                                <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-md bg-destructive px-1 text-xs font-bold text-destructive-foreground tabular-nums">
                                  {count > 99 ? '99+' : count}
                                </span>
                              )}
                            </span>
                            <p className="text-xs font-medium text-foreground text-center leading-tight">{op.label}</p>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </section>
        </div>
      </div>
    </div>
  )
}
