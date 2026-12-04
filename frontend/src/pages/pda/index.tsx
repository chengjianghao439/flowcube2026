/**
 * PDA 工作台
 * 路由：/pda
 *
 * 入口分两级：
 * - 常用（被下达任务）：大图标卡片直点进入
 * - 更多（自主操作）：收进底部「更多功能」折叠区
 *
 * 图标统一用 lucide（不用 emoji）。
 */
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Inbox, ArrowUpFromLine, ClipboardList, Shuffle,
  ClipboardCheck, Package, Scissors, ScanSearch, Truck, ArrowLeftRight,
  Undo2, PackageX, PencilLine, Smartphone, ShieldAlert, Ban, MoreHorizontal, ChevronDown,
  Search, LogOut, Sun, Moon, MapPin, type LucideIcon,
} from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import { useThemeStore } from '@/store/themeStore'
import { usePdaRole } from '@/hooks/usePdaRole'
import { usePdaTodoCounts } from '@/hooks/usePdaTodoCounts'
import type { PdaPerm } from '@/hooks/usePdaRole'
import type { PdaTodoCounts } from '@/api/pda'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import PdaDialog from '@/components/pda/PdaDialog'
import SystemBrand from '@/components/shared/SystemBrand'
import { Button } from '@/components/ui/button'
import { PERMISSIONS } from '@/lib/permission-codes'
import { performSessionLogout } from '@/lib/authSession'
import { formatDisplayDateTime, beijingHour } from '@/lib/dateTime'
import { getDeviceCredential, getDeviceSession } from '@/lib/pdaDeviceBinding'
import { visibleAccountIdentity } from '@/lib/visibleAccountIdentity'
import { usePdaSplitRecovery } from '@/hooks/usePdaSplitRecovery'
import { splitEndpoint } from '@/lib/pdaSplitRecovery'

// 三级语义色：核心主链（入库 info / 出库 primary）、常规辅助（中性 muted）、异常/退回（warning / destructive）
type OpTone = 'primary' | 'info' | 'neutral' | 'warning' | 'danger'

const TONE_STYLES: Record<OpTone, { iconBg: string; iconColor: string }> = {
  primary: { iconBg: 'bg-accent',         iconColor: 'text-accent-foreground' },
  info:    { iconBg: 'bg-info/10',        iconColor: 'text-info-ink' },
  neutral: { iconBg: 'bg-muted',          iconColor: 'text-foreground' },
  warning: { iconBg: 'bg-warning/10',     iconColor: 'text-warning-ink' },
  danger:  { iconBg: 'bg-destructive/10', iconColor: 'text-destructive-ink' },
}

// ── 作业入口（带权限过滤）────────────────────────────────────────────────────
// perms：可空数组。有值 = 需同时具备（canAll，与路由树 required 的 AND 语义一致）；
// 无值 = 单个 perm 判断。分拣作业实际权限是 SORTING_BIN_VIEW + WAREHOUSE_TASK_SORT。
// more: true 表示收进底部「更多功能」（自主操作类）。
interface OpEntry {
  icon: LucideIcon
  label: string
  path: string
  perm: PdaPerm
  perms?: PdaPerm[]
  tone: OpTone
  more?: boolean
}

const ALL_OPS: OpEntry[] = [
  // ── 常用（被下达任务，首页直点） ──
  // 按作业链路流程排序：入库（收货→上架）→ 出库（拣货→分拣→复核→打包→出库）
  // → 调拨/退货/盘点 等辅助与异常收尾
  { icon: Inbox,           label: '收货订单', path: '/pda/inbound',       perm: PERMISSIONS.INBOUND_ORDER_VIEW, tone: 'info' },
  { icon: ArrowUpFromLine, label: '扫码上架', path: '/pda/putaway',       perm: PERMISSIONS.INBOUND_PUTAWAY_EXECUTE, perms: [PERMISSIONS.INBOUND_ORDER_VIEW, PERMISSIONS.INBOUND_PUTAWAY_EXECUTE], tone: 'info' },
  { icon: ClipboardList,   label: '拣货任务', path: '/pda/picking',       perm: PERMISSIONS.WAREHOUSE_TASK_PICK, perms: [PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_PICK], tone: 'primary' },
  { icon: Shuffle,         label: '订单分拣', path: '/pda/sort',          perm: PERMISSIONS.SORTING_BIN_VIEW, perms: [PERMISSIONS.SORTING_BIN_VIEW, PERMISSIONS.WAREHOUSE_TASK_SORT], tone: 'primary' },
  { icon: ClipboardCheck,  label: '复核任务', path: '/pda/check',         perm: PERMISSIONS.WAREHOUSE_TASK_CHECK, perms: [PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_CHECK], tone: 'primary' },
  { icon: Package,         label: '打包作业', path: '/pda/pack',          perm: PERMISSIONS.WAREHOUSE_TASK_PACK, perms: [PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_PACK], tone: 'primary' },
  { icon: Truck,           label: '出库确认', path: '/pda/ship',          perm: PERMISSIONS.WAREHOUSE_TASK_SHIP, tone: 'primary' },
  { icon: ArrowLeftRight,  label: '调拨执行', path: '/pda/transfer',      perm: PERMISSIONS.TRANSFER_ORDER_VIEW, tone: 'neutral' },
  { icon: PackageX,        label: '销售退货', path: '/pda/sale-return',   perm: PERMISSIONS.RETURN_ORDER_VIEW, tone: 'warning' },
  { icon: ScanSearch,      label: '扫码盘点', path: '/pda/stockcheck',    perm: PERMISSIONS.STOCKCHECK_VIEW, tone: 'neutral' },
  { icon: Undo2,           label: '拣货退回', path: '/pda/cancel-return', perm: PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN_VIEW, tone: 'danger' },
  { icon: PencilLine,      label: '改单确认', path: '/pda/adjustments',   perm: PERMISSIONS.WAREHOUSE_TASK_ADJUST_VIEW, tone: 'warning' },
  // ── 更多（自主操作，收进底部折叠区） ──
  { icon: Scissors,        label: '塑料盒作业', path: '/pda/plastic-box',     perm: PERMISSIONS.INVENTORY_CONTAINER_SPLIT, tone: 'neutral', more: true },
  { icon: MapPin,          label: '库内移库',   path: '/pda/move',            perm: PERMISSIONS.INVENTORY_CONTAINER_MOVE, tone: 'neutral', more: true },
  { icon: Search,          label: '库存查询',   path: '/pda/inventory-query', perm: PERMISSIONS.INVENTORY_VIEW, tone: 'neutral', more: true },
]

/** 作业入口 path → todo-counts 计数 key。无可数待办的作业不映射（上架/分拣/拆分等扫码执行入口） */
const OP_TODO_KEY: Partial<Record<string, keyof PdaTodoCounts>> = {
  '/pda/inbound':       'inbound',
  '/pda/picking':       'picking',
  '/pda/sort':          'sorting',
  '/pda/check':         'checking',
  '/pda/pack':          'packing',
  '/pda/stockcheck':    'stockcheck',
  '/pda/ship':          'shipping',
  '/pda/transfer':      'transfer',
  '/pda/sale-return':   'saleReturn',
  '/pda/cancel-return': 'cancelReturn',
  '/pda/adjustments':   'adjustments',
}

// ── 主组件 ────────────────────────────────────────────────────────────────────
export default function PdaWorkbench() {
  const navigate = useNavigate()
  const user     = useAuthStore(s => s.user)
  const resolvedTheme = useThemeStore(s => s.resolved)
  const toggleLightDark = useThemeStore(s => s.toggleLightDark)
  // 问候语按北京时间分时段（不依赖设备时区——仓库 PDA 时间被改慢/改快不影响显示）
  const hour     = beijingHour()
  const greeting = hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好'
  const { roleLabel, roleColor, can, canAll, permissionsMissing } = usePdaRole()
  const splitRecovery = usePdaSplitRecovery({ active: false })
  const hasSplitRecovery = splitRecovery.records.some(r => r.endpoint === splitEndpoint())
  const [moreOpen, setMoreOpen] = useState(false)
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false)
  // 订阅设备绑定与票据变化事件：登录后异步换票完成时立即刷新提示条，避免停在「设备授权将过期」
  const [, setBindingTick] = useState(0)
  useEffect(() => {
    const onChange = () => setBindingTick(t => t + 1)
    window.addEventListener('pda:device-binding-change', onChange)
    return () => window.removeEventListener('pda:device-binding-change', onChange)
  }, [])
  const deviceCredential = getDeviceCredential()
  const deviceBound = !!deviceCredential
  const deviceCode = deviceCredential?.deviceCode ?? ''
  const sessionReady = !!getDeviceSession()
  // 未绑定不查计数；禁用query仍可能保留缓存，展示也须使用同一绑定门。
  const { data: todoCounts } = usePdaTodoCounts(deviceBound)

  const allowedOps = ALL_OPS.filter(op => op.perms ? canAll(op.perms) : can(op.perm))
  const commonOps = allowedOps.filter(op => !op.more)
  const moreOps = allowedOps.filter(op => op.more)

  // 有权限且可数的作业待办列表（供顶部汇总条展示）
  const todoItems = allowedOps
    .map(op => ({ op, key: OP_TODO_KEY[op.path] as keyof PdaTodoCounts | undefined }))
    .filter((x): x is { op: (typeof allowedOps)[number]; key: keyof PdaTodoCounts } => !!x.key)
    .map(x => ({ ...x, count: todoCounts?.[x.key] ?? 0 }))
    .filter(x => x.count > 0)
  const totalTodo = todoItems.reduce((s, i) => s + i.count, 0)

  return (
    <div className="flex-1 bg-background">
      <div className="border-b border-border bg-card px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-4">
        <div className="max-w-md mx-auto">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {/* 系统品牌（极序，产品门面恒为系统 Logo，不受公司 Logo 影响） */}
              <SystemBrand variant="lockup" boxClassName="h-7 w-7 rounded-lg" wordmarkClassName="h-4" />
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={toggleLightDark}
                aria-label={resolvedTheme === 'dark' ? '切换为浅色模式' : '切换为深色模式'}
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[8px] border border-border px-2 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-95"
              >
                {resolvedTheme === 'dark' ? <Sun className="h-4 w-4" aria-hidden="true" /> : <Moon className="h-4 w-4" aria-hidden="true" />}
              </button>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event('pda:check-update'))}
                className="min-h-11 rounded-[8px] border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-95"
              >
                检查更新
              </button>
              <button
                type="button"
                onClick={() => setLogoutConfirmOpen(true)}
                className="inline-flex min-h-11 items-center gap-1 rounded-[8px] border border-border px-2.5 py-1 text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:scale-95"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                换班/退出
              </button>
            </div>
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <h1 className="min-w-0 break-words text-xl font-semibold text-foreground">{greeting}，{visibleAccountIdentity(user ?? {}).name}</h1>
            <span className={`shrink-0 rounded-[6px] border px-2.5 py-0.5 text-xs font-semibold ${roleColor}`}>{roleLabel}</span>
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {formatDisplayDateTime(new Date())}
          </p>
        </div>
      </div>

      <div className="max-w-md mx-auto px-4 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
        {hasSplitRecovery && <button type="button" className="mb-4 w-full rounded-xl border border-warning/30 bg-warning/10 p-3 text-left text-sm text-warning-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => navigate('/pda/split-recovery')}>拆分结果待确认 · 核对本人原请求</button>}
        {/* 设备绑定状态。设备会话是硬性要求，未绑定的机器点任何作业都会被拒，
            所以这块必须显眼且常驻——否则员工只会看到一堆点不动的按钮，
            却找不到「哪里能绑定」。 */}
        {deviceBound && !sessionReady ? (
          <button
            type="button"
            onClick={() => navigate('/pda/bind')}
            className="mb-4 w-full rounded-2xl border border-warning/30 bg-warning/5 p-3 text-left motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <p className="text-sm font-medium text-warning-ink">设备授权将过期，请重新登录</p>
            <p className="mt-0.5 text-xs text-muted-foreground">重新登录即可自动恢复；若仍未恢复，点击此处检查绑定状态。</p>
          </button>
        ) : null}

        {/* 作业待办汇总条：有可数待办且当前账号有权限时显示，点击直接进入对应作业 */}
        {deviceBound && totalTodo > 0 && (
          <div className="mb-4 rounded-2xl border border-border bg-card p-3">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-xs font-semibold text-foreground">待办任务</p>
              <span className="text-xs font-semibold text-destructive-ink tabular-nums">{totalTodo} 项</span>
            </div>
            <div className="flex gap-2 overflow-x-auto pb-0.5">
              {todoItems.map(({ op, count }) => (
                <button
                  key={op.path}
                  type="button"
                  onClick={() => navigate(op.path)}
                  className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-[8px] border border-border bg-muted/40 px-3 py-1.5 text-xs text-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="font-medium">{op.label}</span>
                  <span className="font-bold text-destructive-ink tabular-nums">{count > 99 ? '99+' : count}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div>
          {deviceBound && <p className="text-xs text-muted-foreground mb-3">{roleLabel} 可用作业（{allowedOps.length} 项）</p>}
          {!deviceBound ? (
            <PdaEmptyCard
              icon={<Smartphone className="h-12 w-12 text-warning-ink" />}
              title="当前 PDA 未绑定设备"
              description="系统已切换为受限模式。未绑定的机器无法执行任何作业，请先到「设备绑定」页面扫码绑定管理员生成的绑定码。"
              actionText="去绑定设备"
              onAction={() => navigate('/pda/bind')}
            />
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
          ) : allowedOps.length === 0 ? (
            <PdaEmptyCard
              icon={<Ban className="h-12 w-12 text-destructive-ink" />}
              title="当前账号没有可用 PDA 作业权限"
              description="当前账号没有收货、拣货、分拣、复核、打包、出库等操作权限。请联系管理员分配权限。"
            />
          ) : (
            <>
              {/* 常用：大图标卡片直点 */}
              <div className="grid grid-cols-2 gap-3 min-[360px]:grid-cols-3">
                {commonOps.map(op => {
                  const Icon = op.icon
                  const tone = TONE_STYLES[op.tone]
                  const count = OP_TODO_KEY[op.path] ? todoCounts?.[OP_TODO_KEY[op.path] as keyof PdaTodoCounts] ?? 0 : 0
                  return (
                    <button key={op.path} type="button" onClick={() => navigate(op.path)}
                      className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-card p-4 motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <span className={`relative flex h-12 w-12 items-center justify-center rounded-xl ${tone.iconBg}`}>
                        <Icon className={`h-6 w-6 ${tone.iconColor}`} aria-hidden="true" />
                        {count > 0 && (
                          <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-[6px] bg-destructive px-1 text-xs font-bold text-destructive-foreground tabular-nums">
                            {count > 99 ? '99+' : count}
                          </span>
                        )}
                      </span>
                      <p className="text-sm font-medium text-foreground text-center leading-tight">{op.label}</p>
                    </button>
                  )
                })}
              </div>

              {/* 更多（自主操作）：收进折叠区 */}
              {moreOps.length > 0 && (
                <div className="mt-3">
                  <button
                    type="button"
                    aria-expanded={moreOpen}
                    onClick={() => setMoreOpen(v => !v)}
                    className="flex min-h-11 w-full items-center justify-center gap-1 rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-muted-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                    更多功能
                    <ChevronDown className={`h-4 w-4 transition-transform motion-reduce:transition-none ${moreOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                  </button>
                  {moreOpen && (
                    <div className="mt-2 grid grid-cols-2 gap-3 min-[360px]:grid-cols-3">
                      {moreOps.map(op => {
                        const Icon = op.icon
                        const tone = TONE_STYLES[op.tone]
                        const count = OP_TODO_KEY[op.path] ? todoCounts?.[OP_TODO_KEY[op.path] as keyof PdaTodoCounts] ?? 0 : 0
                        return (
                          <button key={op.path} type="button" onClick={() => navigate(op.path)}
                            className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-card p-4 motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                            <span className={`relative flex h-12 w-12 items-center justify-center rounded-xl ${tone.iconBg}`}>
                              <Icon className={`h-6 w-6 ${tone.iconColor}`} aria-hidden="true" />
                              {count > 0 && (
                                <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-[6px] bg-destructive px-1 text-xs font-bold text-destructive-foreground tabular-nums">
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
                </div>
              )}
            </>
          )}
          {/* 已绑定时入口收到底部：日常不打扰，换机/解绑时还找得到 */}
          {deviceBound && (
            <button
              type="button"
              onClick={() => navigate('/pda/bind')}
              className="mt-4 flex min-h-11 w-full items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left text-sm text-muted-foreground motion-safe:active:scale-95 transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Smartphone className="h-4 w-4" aria-hidden="true" />
              设备绑定：{deviceCode}
            </button>
          )}
        </div>
      </div>

      {logoutConfirmOpen && (
        <PdaDialog
          title="退出当前账号"
          description="退出后将返回操作员登录页，下一位同事可直接登录作业。"
          onDismiss={() => setLogoutConfirmOpen(false)}
          footer={
            <div className="flex gap-2">
              <Button variant="outline" size="lg" className="min-h-11 flex-1" onClick={() => setLogoutConfirmOpen(false)}>
                取消
              </Button>
              <Button
                variant="destructive"
                size="lg"
                className="min-h-11 flex-1"
                onClick={() => {
                  setLogoutConfirmOpen(false)
                  performSessionLogout()
                }}
              >
                确认退出
              </Button>
            </div>
          }
        >
          <p className="text-sm text-foreground">
            当前操作员：<span className="font-semibold">{visibleAccountIdentity(user ?? {}).name}</span>
          </p>
        </PdaDialog>
      )}
    </div>
  )
}
