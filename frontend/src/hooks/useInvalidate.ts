/**
 * useInvalidate — Keep-Alive 架构下的跨 Tab 缓存刷新机制
 *
 * 问题背景：
 *   KeepAliveOutlet 保持所有已打开 Tab 的组件实例常驻 DOM，
 *   页面不会 unmount，React Query 不会触发自动 refetch。
 *   当 Tab1 执行了业务操作（如销售确认），Tab2 的销售列表、
 *   Tab3 的仓库任务等均不会自动刷新，仍显示旧数据。
 *
 * 解决方案：
 *   集中维护一张「业务事件 → queryKey 集合」映射表（INVALIDATION_MAP）。
 *   mutation onSuccess 时调用 invalidate(event)，
 *   统一 invalidateQueries 所有受该操作影响的缓存键，
 *   使全部已挂载 Tab 自动重新请求最新数据。
 *
 * 使用方式：
 *   const invalidate = useInvalidate()
 *   // 在 mutation onSuccess 中：
 *   invalidate('sale_confirm')
 *
 * 设计约束：
 *   - 不依赖全局事件总线
 *   - 不使用 window.reload
 *   - 仅在 mutation onSuccess 中调用
 *   - 完全基于 queryClient.invalidateQueries
 */

import { useQueryClient } from '@tanstack/react-query'

// ─── 映射表 ────────────────────────────────────────────────────────────────────
//
// 键命名规则：{模块}_{操作}
// 值：所有需要失效的 queryKey 前缀数组（React Query 按前缀匹配，会失效所有子查询）
//
// 覆盖维度：
//   本模块数据（如 ['sale']）
//   + 因该操作直接影响的跨模块数据（如确认后新增任务 → ['warehouse-tasks']）
//   + 聚合统计类数据（如 ['dashboard-summary']、['warehouse-tasks-stats']）

const INVALIDATION_MAP = {

  /** 六类审批来源的提交、撤回、节点推进或结束；仅由真实成功回调调用。 */
  approval_pending_changed: [
    ['approval-pending'],
    ['dash-pending-approvals'],
  ],

  // ── 销售 ──────────────────────────────────────────────────────────────────

  /** 新建草稿：仅影响销售列表 */
  sale_create: [
    ['sale'],
  ],

  /** 编辑草稿：仅影响销售单本身 */
  sale_update: [
    ['sale'],
    ['fulfillment'],
  ],

  /** 占用库存：预占量增加，影响销售单状态与库存可用量 */
  sale_reserve: [
    ['sale'],
    ['fulfillment'],
    ['inventory-stock'],
    ['inventory-overview'],
  ],

  /** 确认销售单：触发仓库任务自动生成 */
  sale_confirm: [
    ['sale'],
    ['warehouse-tasks'],
    ['warehouse-tasks-stats'],
    ['dashboard-summary'],
  ],

  /** 直接出库（无仓库任务路径）：库存/账款同时变化 */
  sale_ship: [
    ['sale'],
    ['fulfillment'],
    ['warehouse-tasks'],
    ['warehouse-tasks-stats'],
    ['inventory-stock'],
    ['inventory-logs'],
    ['inventory-overview'],
    ['inventory-containers'],
    ['dashboard-summary'],
    ['payments'],
  ],

  /** 删除销售单：已占库时释放预占 */
  sale_delete: [
    ['sale'],
    ['inventory-stock'],
    ['inventory-overview'],
    ['dashboard-summary'],
  ],

  /** 取消销售单：释放预占，可用库存增加 */
  sale_cancel: [
    ['sale'],
    ['fulfillment'],
    ['warehouse-tasks'],
    ['warehouse-tasks-stats'],
    ['inventory-stock'],
    ['inventory-overview'],
    ['dashboard-summary'],
  ],

  /** 执行期改单：预占/仓库任务明细/容器/箱子均可能变化，pending 时还会影响改单确认池 */
  sale_adjust: [
    ['sale'],
    ['warehouse-tasks'],
    ['warehouse-tasks-stats'],
    ['inventory-stock'],
    ['inventory-overview'],
    ['inventory-containers'],
    ['pda-adjustments-pending'],
    ['pda-adjustment-detail'],
  ],

  // ── 采购 ──────────────────────────────────────────────────────────────────

  /** 新建草稿 */
  purchase_create: [
    ['purchase'],
  ],

  /** 确认采购单（不再自动生成入库任务） */
  purchase_confirm: [
    ['purchase'],
    ['approval-pending'],
    ['dash-pending-approvals'],
  ],

  /** 取消采购单 */
  purchase_cancel: [
    ['purchase'],
    ['approval-pending'],
    ['dash-pending-approvals'],
  ],

  /** 编辑采购单草稿 */
  purchase_update: [
    ['purchase'],
  ],

  /** 关闭剩余结案采购单 */
  purchase_close: [
    ['purchase'],
  ],

  /** 撤回确认：回到草稿，同步统一待办与首页摘要 */
  purchase_withdraw_confirm: [
    ['purchase'],
    ['approval-pending'],
    ['dash-pending-approvals'],
  ],

  /** 采购审批通过（审计 4.7）：待审批 → 已提交，刷新采购列表 + 待我审批 */
  purchase_approve: [
    ['purchase'],
    ['approval-pending'],
    ['dash-pending-approvals'],
  ],

  /** 采购审批驳回（审计 4.7）：待审批 → 草稿，刷新采购列表 + 待我审批 */
  purchase_reject: [
    ['purchase'],
    ['approval-pending'],
    ['dash-pending-approvals'],
  ],

  // ── 入库任务 ──────────────────────────────────────────────────────────────

  /** 新建入库任务 */
  inbound_create: [
    ['inbound-tasks'],
    ['purchase'],
  ],

  /** 提交到 PDA / 审核通过 / 审核退回 */
  inbound_submit: [
    ['inbound-tasks'],
    ['pda-inbound-tasks'],
    ['pda-inbound-task'],
    ['barcode-print-records'],
  ],

  /** 入库任务收货（仅任务与容器，不计库存） */
  inbound_receive: [
    ['inbound-tasks'],
    ['pda-inbound-tasks'],
    ['pda-inbound-task'],
    ['barcode-print-records'],
  ],

  /** 入库任务上架：创建容器 + 库存变化 + 可能完成采购单 */
  inbound_putaway: [
    ['inbound-tasks'],
    ['purchase'],
    ['inventory-stock'],
    ['inventory-logs'],
    ['inventory-overview'],
    ['inventory-containers'],
    ['dashboard-summary'],
    ['payments'],
  ],

  /** 入库任务取消：采购单可再次创建入库任务 */
  inbound_cancel: [
    ['inbound-tasks'],
    ['purchase'],
  ],

  /** 结束收货：已全部上架时同事务完成并结算，刷新原单/采购/应付 */
  inbound_close_receiving: [
    ['inbound-tasks'],
    ['purchase'],
    ['payments'],
    ['dashboard-summary'],
    ['pda-inbound-tasks'],
  ],

  /** 撤回收货：反冲容器/库存/应付，可能把采购单退回已提交，与上架的影响面对称 */
  inbound_void_receipt: [
    ['inbound-tasks'],
    ['purchase'],
    ['inventory-stock'],
    ['inventory-logs'],
    ['inventory-overview'],
    ['inventory-containers'],
    ['dashboard-summary'],
    ['payments'],
  ],

  // ── 仓库任务 ──────────────────────────────────────────────────────────────

  /** 分配/开始备货/标记完成/取消等常规操作：仅影响任务自身 */
  task_action: [
    ['warehouse-tasks'],
    ['warehouse-tasks-stats'],
  ],

  /** 任务出库：同时完成销售单 + 扣减库存 + 生成应收账款 */
  task_ship: [
    ['warehouse-tasks'],
    ['warehouse-tasks-stats'],
    ['sale'],
    ['inventory-stock'],
    ['inventory-logs'],
    ['inventory-overview'],
    ['inventory-containers'],
    ['dashboard-summary'],
    ['payments'],
  ],

  // ── 库存手动操作 ─────────────────────────────────────────────────────────

  /** 只重算账面库存与预占，不生成实物流水或更改条码。 */
  inventory_reconcile: [
    ['inventory-stock'],
    ['inventory-overview'],
    ['dashboard-summary'],
    ['dash-inventory-stats'],
    ['report-inv'],
    ['replenishment'],
  ],

  /** 手动入库 / 出库 / 调整：库存数据全维度刷新 */
  inventory_change: [
    ['inventory-stock'],
    ['inventory-logs'],
    ['inventory-overview'],
    ['inventory-containers'],
    ['dashboard-summary'],
  ],

  // ── 库存盘点 ─────────────────────────────────────────────────────────────

  /** 创建 / 取消盘点单 */
  stockcheck_action: [
    ['stockcheck'],
  ],

  /** 提交盘点结果：调整容器库存，库存数据全维度刷新 */
  stockcheck_submit: [
    ['stockcheck'],
    ['inventory-stock'],
    ['inventory-logs'],
    ['inventory-overview'],
    ['inventory-containers'],
    ['dashboard-summary'],
  ],

  // ── 滞销库存处理（P2-9）──────────────────────────────────────────────────

  /** 处置原状态动作：更新处置列表及统一待办 */
  disposals_action: [
    ['disposals'],
    ['approval-pending'],
    ['dash-pending-approvals'],
  ],

  /** 建议圈选（新建页面）：滞销商品列表 */
  disposal_suggestion: [
    ['disposal-suggestions'],
  ],

  /** 执行处置：FIFO 扣容器，库存全维度刷新（处置后建议列表也应刷新——该商品已不滞销） */
  disposal_execute: [
    ['approval-pending'],
    ['dash-pending-approvals'],
    ['disposals'],
    ['disposal-suggestions'],
    ['inventory-stock'],
    ['inventory-logs'],
    ['inventory-overview'],
    ['inventory-containers'],
    ['dashboard-summary'],
  ],

  // ── 批次拣货 ──────────────────────────────────────────────────────────────

  /** 创建批次 */
  wave_create: [
    ['picking-waves'],
    ['warehouse-tasks'],
    ['warehouse-tasks-stats'],
  ],

  /** 批次拣货/分拣/完成 */
  wave_action: [
    ['picking-waves'],
  ],

  /** 批次完成：回写任务状态 */
  wave_finish: [
    ['picking-waves'],
    ['warehouse-tasks'],
    ['warehouse-tasks-stats'],
    ['sale'],
  ],

  // ── 调拨 ─────────────────────────────────────────────────────────────────

  /** 调拨完成：两个仓库的库存均发生变化 */
  transfer_complete: [
    ['inventory-stock'],
    ['inventory-logs'],
    ['inventory-overview'],
    ['inventory-containers'],
    ['dashboard-summary'],
  ],

  // ── 退货 ─────────────────────────────────────────────────────────────────

  /** 退货处理完成：库存与账款均受影响 */
  return_complete: [
    ['inventory-stock'],
    ['inventory-logs'],
    ['inventory-overview'],
    ['inventory-containers'],
    ['dashboard-summary'],
    ['payments'],
  ],

} as const

export type InvalidationEvent = keyof typeof INVALIDATION_MAP

/** ACTIVE 容器数量或预占改变时，所有已打开的商品查找器都要重取可用量。 */
const FINDER_STOCK_EVENTS = new Set<InvalidationEvent>([
  'sale_reserve', 'sale_cancel', 'sale_delete', 'sale_adjust', 'sale_ship', 'task_ship',
  'inbound_putaway', 'inbound_void_receipt', 'stockcheck_submit', 'transfer_complete',
  'return_complete', 'disposal_execute', 'inventory_change', 'inventory_reconcile',
])

// ─── Hook ─────────────────────────────────────────────────────────────────────

/**
 * useInvalidate
 *
 * 返回一个 invalidate(event) 函数，调用后会批量失效该事件关联的所有 queryKey。
 * 仅应在 mutation onSuccess 回调中调用。
 *
 * @example
 *   const invalidate = useInvalidate()
 *   useMutation({
 *     mutationFn: confirmSaleApi,
 *     onSuccess: () => invalidate('sale_confirm'),
 *   })
 */
export function useInvalidate() {
  const qc = useQueryClient()

  return (event: InvalidationEvent) => {
    for (const key of INVALIDATION_MAP[event]) {
      qc.invalidateQueries({ queryKey: key as readonly string[] })
    }
    if (FINDER_STOCK_EVENTS.has(event)) {
      qc.invalidateQueries({ queryKey: ['products', 'finder'] })
    }
  }
}
