/**
 * 条码打印查询 — 模块内共享状态常量
 * 列表页与查询弹窗共用，避免两处各自定义一份导致漂移。
 * 含「全部状态（__all__）」占位项，两份使用方均需要它。
 */
export const BARCODE_PRINT_STATUS_OPTIONS = [
  { value: '__all__', label: '全部状态' },
  { value: 'awaiting_print', label: '待手动打印' },
  { value: 'unassigned', label: '未配置打印机' },
  { value: 'queued', label: '待派发' },
  { value: 'printing', label: '打印中' },
  { value: 'success', label: '已打印' },
  { value: 'failed', label: '打印失败' },
  { value: 'timeout', label: '超时待确认' },
  { value: 'cancelled', label: '已取消' },
  // 容器作废（撤回收货等）：只对 VOID 收紧，其余容器状态照旧参与上方各筛选。
  { value: 'voided', label: '条码已作废' },
] as const
