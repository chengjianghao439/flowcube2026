import { PERMISSIONS, PERMISSION_GROUPS, type PermissionCode } from './permission-codes'

export interface XiaomanCapabilityDef {
  id: string
  label: string
  description: string
  /** 全部满足的必需权限 */
  allOf?: PermissionCode[]
  /** 满足其一即可的权限组 */
  anyOf?: PermissionCode[]
}

export interface XiaomanCapabilityStatus extends XiaomanCapabilityDef {
  enabled: boolean
  missingLabels: string[]
}

const CODE_LABEL_MAP = new Map<string, string>()
for (const group of PERMISSION_GROUPS) {
  for (const item of group.items) {
    CODE_LABEL_MAP.set(item.code, item.label)
  }
}

export function permissionLabel(code: string): string {
  return CODE_LABEL_MAP.get(code) || code
}

/**
 * 小满能力与现有系统权限的唯一映射清单。
 * 小满不另设第二套权限表：先验总开关「使用小满（assistant.use）」，再实时联动下方对应业务权限与用户仓库范围。
 */
export const XIAOMAN_CAPABILITIES: XiaomanCapabilityDef[] = [
  {
    id: 'inventory',
    label: '查库存与导出库存',
    description: '查询现存、预占、可用量、库位库存条码并导出库存表',
    allOf: [PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.PRODUCT_VIEW, PERMISSIONS.WAREHOUSE_VIEW, PERMISSIONS.DASHBOARD_VIEW],
  },
  {
    id: 'sale_query',
    label: '查销售单 / 销量 / 天月销量与导出',
    description: '查询销售单列表、商品销量、客户出货去向、天/月销量趋势及导出 Excel',
    allOf: [PERMISSIONS.SALE_ORDER_VIEW],
  },
  {
    id: 'purchase_query',
    label: '查采购单 / 采购明细与导出',
    description: '查询采购单列表、供应商采购记录、商品采购汇总及导出 Excel',
    allOf: [PERMISSIONS.PURCHASE_ORDER_VIEW],
  },
  {
    id: 'profit',
    label: '查利润 / 毛利 / 滞销库存与导出',
    description: '查看经营毛利、商品利润榜、库存占用与滞销库存分析并导出 4 表 Excel',
    allOf: [PERMISSIONS.REPORT_VIEW],
  },
  {
    id: 'price_trend',
    label: '查采购进价趋势与导出',
    description: '查询商品历史采购均价波动趋势并导出 Excel',
    anyOf: [PERMISSIONS.REPORT_VIEW, PERMISSIONS.PURCHASE_ORDER_VIEW],
  },
  {
    id: 'aging_ledger',
    label: '查账龄 / 客户往来与导出',
    description: '查询应收/应付账龄、客户往来欠款并导出账龄表',
    allOf: [PERMISSIONS.PAYMENT_VIEW],
  },
  {
    id: 'returns_sale',
    label: '查销售退货与导出',
    description: '查询销售退货记录并导出销售退货表',
    allOf: [PERMISSIONS.RETURN_ORDER_VIEW, PERMISSIONS.SALE_ORDER_VIEW],
  },
  {
    id: 'returns_purchase',
    label: '查采购退货与导出',
    description: '查询采购退货记录并导出采购退货表',
    allOf: [PERMISSIONS.RETURN_ORDER_VIEW, PERMISSIONS.PURCHASE_ORDER_VIEW],
  },
  {
    id: 'inventory_logs',
    label: '查出入库流水与导出',
    description: '按商品、仓库、类型追溯出入库流水并导出 Excel',
    allOf: [PERMISSIONS.INVENTORY_VIEW],
  },
  {
    id: 'sale_draft',
    label: '起草销售单与模板导出',
    description: '生成销售草稿预览、按打印模板导出 Excel/PDF 核对并人工确认保存',
    allOf: [PERMISSIONS.SALE_ORDER_CREATE, PERMISSIONS.SALE_ORDER_VIEW, PERMISSIONS.CUSTOMER_VIEW, PERMISSIONS.PRODUCT_VIEW, PERMISSIONS.PRICE_LIST_VIEW],
  },
  {
    id: 'purchase_draft',
    label: '起草采购单与模板导出',
    description: '自由指定供应商或按补货建议生成采购草稿、按打印模板导出并确认保存',
    allOf: [PERMISSIONS.PURCHASE_ORDER_CREATE, PERMISSIONS.PURCHASE_ORDER_VIEW, PERMISSIONS.SUPPLIER_VIEW, PERMISSIONS.PRODUCT_VIEW, PERMISSIONS.WAREHOUSE_VIEW],
  },
  {
    id: 'knowledge_read',
    label: '专业知识库问答',
    description: '基于商品分类树检索百隆、大一多选型手册与公司业务规则',
    allOf: [PERMISSIONS.KNOWLEDGE_VIEW],
  },
  {
    id: 'knowledge_manage',
    label: '管理知识库与审核全员经验',
    description: '上传/按分类导入知识文档，审核员工纠错并采纳为全员生效经验',
    allOf: [PERMISSIONS.KNOWLEDGE_MANAGE],
  },
]

export function resolveXiaomanCapabilities(
  granted: Set<string> | string[],
  options: { isSuperAdmin?: boolean } = {},
): { entryEnabled: boolean; items: XiaomanCapabilityStatus[] } {
  const permSet = granted instanceof Set ? granted : new Set(granted)
  const isSuper = Boolean(options.isSuperAdmin)
  const entryEnabled = isSuper || permSet.has(PERMISSIONS.ASSISTANT_USE)

  const items: XiaomanCapabilityStatus[] = XIAOMAN_CAPABILITIES.map(cap => {
    if (isSuper) {
      return { ...cap, enabled: true, missingLabels: [] }
    }
    const missing: string[] = []
    if (!entryEnabled) missing.push(permissionLabel(PERMISSIONS.ASSISTANT_USE))
    if (cap.allOf) {
      for (const code of cap.allOf) {
        if (!permSet.has(code)) missing.push(permissionLabel(code))
      }
    }
    if (cap.anyOf && !cap.anyOf.some(code => permSet.has(code))) {
      missing.push(cap.anyOf.map(permissionLabel).join(' 或 '))
    }
    return {
      ...cap,
      enabled: entryEnabled && missing.length === 0,
      missingLabels: missing,
    }
  })

  return { entryEnabled, items }
}
