import { payloadClient as client } from './client'

/** PDA 工作台「作业待办通知」计数（按设备绑定仓库聚合，仅 PDA 可调） */
export interface PdaTodoCounts {
  inbound: number      // 收货订单（待收货 / 收货中）
  putaway?: number     // 扫码上架（待上架 / 收货中有待上架箱）
  picking: number      // 拣货
  sorting: number      // 待分拣
  checking: number     // 复核
  packing: number      // 打包
  shipping: number      // 待出库
  purchaseReturn?: number // 采购退货（待拣/待出库）
  saleReturn: number   // 销售退货
  transfer: number     // 调拨
  stockcheck: number   // 盘点
  cancelReturn: number // 拣货退回
  adjustments: number  // 改单确认
  pendingConfirm?: number // 拆合待扫码确认新条码
  miscOutbound?: number   // 其他出库 + 报废出库待办
  inboundVoid?: number    // 采购收货撤回待 PDA 逐箱核实
  stockInit?: number      // 期初导入待 PDA 现场核实
}

export const getPdaTodoCountsApi = () =>
  client.get<PdaTodoCounts>('/pda/todo-counts', { headers: { 'X-Client': 'pda' } })
