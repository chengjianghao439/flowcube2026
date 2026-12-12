/** 调拨单状态常量（与后端 transfer_orders.status 保持一致） */
export const TRANSFER_ORDER_STATUS = {
  DRAFT: 1,
  PENDING_OUT: 2,
  IN_TRANSIT: 3,
  COMPLETED: 4,
  CANCELLED: 5,
} as const

/** 退货 PDA 任务状态常量（与后端 return_tasks.status 保持一致） */
export const RETURN_TASK_STATUS = {
  PENDING_RECEIVE: 1,
  RECEIVING: 2,
  CHECKING: 3,
  WAITING_PUTAWAY: 4,
  COMPLETED: 5,
  CANCELLED: 6,
} as const

/** 库存容器待上架状态常量（与后端 CONTAINER_STATUS.PENDING_PUTAWAY 一致） */
export const CONTAINER_STATUS_PENDING_PUTAWAY = 4
