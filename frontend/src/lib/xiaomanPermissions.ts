import { PERMISSIONS } from './permission-codes'

export const DOMAIN_LABELS: Record<string, string> = {
  general: '全局检索与单据',
  master: '基础资料与报价',
  inventory: '库存与容器',
  orders: '业务单据',
  sale: '销售与履约',
  purchase: '采购管理',
  warehouse: '仓储作业',
  finance: '往来与资金',
  accounting: '会计核算',
  returns: '退货管理',
  analytics: '经营分析与画像',
  approvals: '审批查询',
  knowledge: '知识库与记忆',
  operations: '扩展业务域',
  export: '报表导出',
  system: '系统辅助',
}

export const RISK_TIER_LABELS: Record<string, string> = {
  R0: '只读查证',
  R1: '个人习惯',
  R2: '写入·须确认',
  R3: '系统禁止',
}

const PERM_LABEL_MAP: Record<string, string> = {
  [PERMISSIONS.ASSISTANT_USE]: '使用小满（总开关）',
  [PERMISSIONS.KNOWLEDGE_VIEW]: '查看知识库',
  [PERMISSIONS.INVENTORY_VIEW]: '库存查看',
  [PERMISSIONS.SALE_ORDER_VIEW]: '销售单查看',
  [PERMISSIONS.SALE_ORDER_CREATE]: '销售单新建',
  [PERMISSIONS.SALE_ORDER_RESERVE]: '销售单占库',
  [PERMISSIONS.PURCHASE_ORDER_VIEW]: '采购单查看',
  [PERMISSIONS.PURCHASE_ORDER_CREATE]: '采购单新建',
  [PERMISSIONS.RETURN_ORDER_VIEW]: '退货单查看',
  [PERMISSIONS.TRANSFER_ORDER_VIEW]: '调拨单查看',
  [PERMISSIONS.STOCKCHECK_VIEW]: '盘点单查看',
  [PERMISSIONS.PAYMENT_VIEW]: '收付款查看',
  [PERMISSIONS.PAYMENT_EXECUTE]: '收付款执行',
  [PERMISSIONS.REPORT_VIEW]: '经营报表查看',
  [PERMISSIONS.ACCOUNTING_LEDGER_VIEW]: '会计总账与报表查看',
  [PERMISSIONS.APPROVAL_TASK_VIEW]: '待审批查看',
}

interface RolePreviewCapability {
  id: string
  label: string
  description: string
  allOf: string[]
}

const ROLE_PREVIEW_CAPABILITIES: RolePreviewCapability[] = [
  { id: 'inventory', label: '库存与容器核查', description: '查 ACTIVE 容器实存、预占、流水与库龄', allOf: [PERMISSIONS.INVENTORY_VIEW] },
  { id: 'sale_read', label: '销售单与客户画像', description: '查销售订单、交接进度与客户交易习惯', allOf: [PERMISSIONS.SALE_ORDER_VIEW] },
  { id: 'sale_write', label: '销售草稿与占库提案', description: '准备销售草稿与占库确认卡', allOf: [PERMISSIONS.SALE_ORDER_CREATE] },
  { id: 'purchase_read', label: '采购单与供应商画像', description: '查采购单、逾期到货与历史进价', allOf: [PERMISSIONS.PURCHASE_ORDER_VIEW] },
  { id: 'purchase_write', label: '采购草稿提案', description: '按补货建议或指定供应商起草采购单', allOf: [PERMISSIONS.PURCHASE_ORDER_CREATE] },
  { id: 'warehouse_ops', label: '仓储调拨与盘点核查', description: '查调拨在途、盘点差异与仓储作业', allOf: [PERMISSIONS.TRANSFER_ORDER_VIEW] },
  { id: 'returns', label: '退货进度查询', description: '查销售退货与采购退货状态', allOf: [PERMISSIONS.RETURN_ORDER_VIEW] },
  { id: 'finance_read', label: '往来账款与账龄核对', description: '查应收应付台账、月结对账单与逾期账龄', allOf: [PERMISSIONS.PAYMENT_VIEW] },
  { id: 'finance_write', label: '收款登记与核销提案', description: '分两步确认登记客户收款与应收核销', allOf: [PERMISSIONS.PAYMENT_EXECUTE] },
  { id: 'analytics', label: '利润/滞销/补货分析', description: '跨模块经营分析、滞销与补货建议', allOf: [PERMISSIONS.REPORT_VIEW] },
  { id: 'accounting', label: '会计凭证与财务报表', description: '只读查凭证、试算平衡与三大报表', allOf: [PERMISSIONS.ACCOUNTING_LEDGER_VIEW] },
  { id: 'approvals', label: '待审批队列查看', description: '只读查看待办审批任务', allOf: [PERMISSIONS.APPROVAL_TASK_VIEW] },
  { id: 'knowledge', label: '产品与规则知识库', description: '按商品分类树检索技术参数与业务规则', allOf: [PERMISSIONS.KNOWLEDGE_VIEW] },
]

export interface ResolvedXiaomanCapability {
  id: string
  label: string
  description: string
  enabled: boolean
  missingLabels: string[]
}

/** 供「权限管理」页实时预览当前角色勾选权限后小满具备哪些业务域能力（运行态以 /api/assistant/capabilities 为准）。 */
export function resolveXiaomanCapabilities(
  permissions: Iterable<string>,
  options: { isSuperAdmin?: boolean } = {},
): { entryEnabled: boolean; items: ResolvedXiaomanCapability[] } {
  const isSuper = Boolean(options.isSuperAdmin)
  const permSet = new Set(permissions || [])
  const entryEnabled = isSuper || permSet.has(PERMISSIONS.ASSISTANT_USE)

  const items: ResolvedXiaomanCapability[] = ROLE_PREVIEW_CAPABILITIES.map(cap => {
    if (isSuper) {
      return { id: cap.id, label: cap.label, description: cap.description, enabled: true, missingLabels: [] }
    }
    const missingCodes: string[] = []
    if (!entryEnabled) missingCodes.push(PERMISSIONS.ASSISTANT_USE)
    for (const code of cap.allOf) {
      if (!permSet.has(code)) missingCodes.push(code)
    }
    return {
      id: cap.id,
      label: cap.label,
      description: cap.description,
      enabled: missingCodes.length === 0,
      missingLabels: missingCodes.map(c => PERM_LABEL_MAP[c] || c),
    }
  })

  return { entryEnabled, items }
}
