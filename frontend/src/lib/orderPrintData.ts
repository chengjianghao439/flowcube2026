/**
 * 订单打印数据适配器
 * 将各订单类型的数据映射为 TemplateRenderer 所需的 data map + items 数组
 */

import { formatDisplayDateTime, formatDisplayDate } from '@/lib/dateTime'
import { commercialPrintRows, hasFrozenSaleAmount, saleOrderNetAmount } from '@/lib/saleCommercialDisplay'
import { money, unitPrice } from '@/lib/format'
import type { PrintItem } from '@/components/print/TemplateRenderer'
import type { SaleOrder } from '@/types/sale'
import type { PurchaseOrder } from '@/types/purchase'
import type { InboundTask } from '@/types/inbound-tasks'
import type { CashMoneyProof, SaleReturn } from '@/api/returns'
import { ordinaryNetLabel, returnNet } from './returnSourcePresentation'

// ─── 销售单 ─────────────────────────────────────────────────────────────────

export function mapSaleOrderToPrint(order: SaleOrder): { data: Record<string, string>; items: PrintItem[] } {
  return {
    data: {
      title:           '销售订单',
      orderNo:         order.orderNo ?? '',
      customerName:    order.customerName ?? '',
      supplierName:    '',
      orderDate:       formatDisplayDate(order.saleDate || order.createdAt, ''),
      warehouseName:   order.warehouseName ?? '',
      salesperson:     order.operatorName ?? '',
      receiverName:    order.receiverName ?? '',
      receiverPhone:   order.receiverPhone ?? '',
      receiverAddress: order.receiverAddress ?? '',
      totalAmount:     money(order.totalAmount),
      discountAmount:  money(order.discountAmount ?? 0),
      netAmount:       money(saleOrderNetAmount(order)),
      ...(hasFrozenSaleAmount(order) ? { saleAmountBasis: 'frozen' } : {}),
      remark:          order.remark ?? '',
      operator:        order.operatorName ?? '',
      printDate:       formatDisplayDateTime(new Date()),
    },
    items: order.commercialModel === 'kit-v1' ? commercialPrintRows(order.commercialGroups ?? []) : (order.items ?? []).map(it => ({
      productCode: it.productCode,
      productName: it.productName,
      unit: it.unit,
      quantity: it.quantity,
      unitPrice: Number(it.unitPrice),
      priceText: unitPrice(Number(it.unitPrice)),
      amount: Number(it.amount),
      articleNumber: it.articleNumber ?? '',
      spec: it.spec ?? '',
      color: it.color ?? '',
      remark: it.remark ?? '',
    })),
  }
}

// ─── 采购单 ─────────────────────────────────────────────────────────────────

export function mapPurchaseOrderToPrint(order: PurchaseOrder): { data: Record<string, string>; items: PrintItem[] } {
  return {
    data: {
      title:           '采购订单',
      orderNo:         order.orderNo ?? '',
      customerName:    '',
      supplierName:    order.supplierName ?? '',
      orderDate:       formatDisplayDate(order.createdAt, ''),
      expectedDate:    formatDisplayDate(order.expectedDate, ''),
      warehouseName:   order.warehouseName ?? '',
      salesperson:     order.operatorName ?? '',
      receiverName:    '',
      receiverPhone:   '',
      receiverAddress: '',
      totalAmount:     money(order.totalAmount),
      remark:          order.remark ?? '',
      operator:        order.operatorName ?? '',
      printDate:       formatDisplayDateTime(new Date()),
    },
    items: (order.items ?? []).map(it => ({
      productCode: it.productCode,
      productName: it.productName,
      unit: it.unit,
      quantity: it.quantity,
      unitPrice: Number(it.unitPrice),
      priceText: unitPrice(it.unitPrice, 8),
      amount: Number(it.amount),
      articleNumber: it.articleNumber ?? '',
      spec: it.spec ?? '',
      color: it.color ?? '',
      remark: it.remark ?? '',
    })),
  }
}

// ─── 收货订单 ───────────────────────────────────────────────────────────────

export function mapInboundTaskToPrint(task: InboundTask): { data: Record<string, string>; items: PrintItem[] } {
  const sources = new Set((task.items ?? []).map(item => item.purchaseOrderNo).filter(Boolean))
  return {
    data: {
      title:           '收货订单',
      documentKind:    'receipt',
      orderNo:         task.taskNo ?? '',
      customerName:    '',
      supplierName:    task.supplierName ?? '',
      orderDate:       formatDisplayDate(task.createdAt, ''),
      warehouseName:   task.warehouseName ?? '',
      salesperson:     task.operatorName ?? '',
      receiverName:    '',
      receiverPhone:   '',
      receiverAddress: '',
      totalAmount:     '',
      purchaseOrderNo: task.purchaseOrderNo || (sources.size === 1 ? [...sources][0] : '') || '',
      purchaseSource:  sources.size > 1 ? '混合采购' : '',
      remark:          task.remark ?? '',
      operator:        task.operatorName ?? '',
      printDate:       formatDisplayDateTime(new Date()),
    },
    items: (task.items ?? []).map(it => ({
      productCode: it.productCode ?? '',
      productName: it.productName ?? '',
      unit: it.unit ?? '',
      quantity: it.orderedQty ?? 0,
      unitPrice: 0,
      amount: 0,
      articleNumber: it.articleNumber ?? '',
      spec: it.spec ?? '',
      color: it.color ?? '',
      remark: it.remark ?? '',
    })),
  }
}

// ─── 退货单（通用） ─────────────────────────────────────────────────────────

interface ReturnOrderLike extends CashMoneyProof {
  returnNo?: string
  orderNo?: string
  type?: string
  status?: number
  moneyModel?: SaleReturn['moneyModel']
  amountBasis?: SaleReturn['amountBasis']
  commercialModel?: SaleReturn['commercialModel']
  supplierName?: string
  customerName?: string
  warehouseName?: string
  totalAmount?: number
  operatorName?: string
  remark?: string
  createdAt?: string
  statusName?: string
  items?: Array<{
    dispatchComponentId?: number | null
    productCode?: string | null
    productName?: string | null
    unit?: string | null
    quantity?: number | null
    unitPrice?: number | null
    amount?: number | null
    articleNumber?: string | null
    spec?: string | null
    color?: string | null
    remark?: string | null
  }>
}

export function mapReturnOrderToPrint(order: ReturnOrderLike): { data: Record<string, string>; items: PrintItem[] } {
  const typeLabel = order.type === 'purchase' ? '采购退货单' : '销售退货单'
  const kit = order.type === 'sale' && (order.commercialModel === 'kit-v1' || order.items?.some(it => it.dispatchComponentId != null))
  const ordinary = order.type === 'sale' && order.moneyModel === 'ordinary-net-v1' && order.amountBasis
  const amountLabel = kit ? (order.status === 3 ? '实际净冲减' : order.status === 4 ? '原估算（已取消）' : '预计最多冲减')
    : ordinary ? ordinaryNetLabel(ordinary, order.status ?? 0) : '退货金额'
  const formatAmount = (value: number) => kit || ordinary ? `¥${returnNet(value, order)}` : money(value)
  return {
    data: {
      title:           order.status === 4 ? `${typeLabel}（已取消）` : typeLabel,
      orderNo:         order.returnNo ?? order.orderNo ?? '',
      returnParty:     (order.type === 'purchase' ? order.supplierName : order.customerName) ?? '',
      returnPartyLabel: order.type === 'purchase' ? '供应商' : '客户',
      customerName:    order.customerName ?? '',
      supplierName:    order.supplierName ?? '',
      orderDate:       formatDisplayDate(order.createdAt, ''),
      warehouseName:   order.warehouseName ?? '',
      salesperson:     order.operatorName ?? '',
      receiverName:    '',
      receiverPhone:   '',
      receiverAddress: '',
      totalAmount:     order.totalAmount != null ? formatAmount(order.totalAmount) : '',
      returnAmountLabel: amountLabel,
      returnPriceLabel: ordinary ? '原单价参考' : '单价',
      remark:          order.remark ?? '',
      operator:        order.operatorName ?? '',
      printDate:       formatDisplayDateTime(new Date()),
    },
    items: (order.items ?? []).map(it => ({
      productCode: it.productCode ?? '',
      productName: it.productName ?? '',
      unit: it.unit ?? '',
      quantity: it.quantity ?? 0,
      unitPrice: Number(it.unitPrice ?? 0),
      priceText: it.unitPrice == null ? '' : unitPrice(Number(it.unitPrice), 8),
      amount: Number(it.amount ?? 0),
      amountText: it.amount == null ? '' : formatAmount(Number(it.amount)),
      articleNumber: it.articleNumber ?? '',
      spec: it.spec ?? '',
      color: it.color ?? '',
      remark: it.remark ?? '',
    })),
  }
}
