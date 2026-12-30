import { PERMISSION_GROUPS } from '@/lib/permission-codes'
import type { AgentCapabilitiesResponse, AgentCapabilityItem } from './types'

const labels = new Map<string, string>(PERMISSION_GROUPS.flatMap(g => g.items.map(i => [i.code, i.label] as const)))
export function permissionHint(item: AgentCapabilityItem) {
  const names = item.missingPermissions.map(group => group.split(' 或 ').map(key => labels.get(key) || '相关业务权限').join(' 或 '))
  return names.length ? '需要' + [...new Set(names)].join('、') : item.description
}
export function coverage(item: AgentCapabilityItem) {
  if (!item.allowed) return '未开通'
  if (item.actionCount && item.actions && item.actions.length < item.actionCount) return '部分开通 ' + item.actions.length + '/' + item.actionCount
  return '已开通'
}

const tasks = [
  ['orders.query', 'sale', '销售履约', '核对待发订单，逐仓确认可发量', '列出授权范围内待发的销售单，标明发货仓和待处理环节。'],
  ['orders.query', 'purchase', '采购到货', '跟进未到齐的采购单', '查未到齐的采购单，按供应商列出到货差异和原单。'],
  ['warehouse.ops_query', 'warehouse_tasks', '仓库作业', '整理本仓待处理任务', '按授权仓库列出未完成作业，区分待拣货与待复核。'],
  ['finance.query', 'unsettled_payments', '往来核对', '核对当前未结应收', '查当前客户未结应收，列出查询范围和需跟进的原单。'],
  ['inventory.inspect', 'replenishment', '补货建议', '结合可用量核对缺口', '查哪些商品急需补货'],
  ['inventory.inspect', 'product_stock', '分仓库存', '分清实存、预占和预计到货', '我要核查指定商品的分仓库存，请先让我确认货号和仓库。'],
  ['knowledge.search', '', '查找资料', '查看知识库原文', '请检索缓冲铰链的选型和安装说明，附上知识库来源。'],
  ['sale.create_draft', '', '销售草稿', '先确认客户、发货仓和明细', '帮我准备销售草稿，先核对客户、发货仓和商品明细。'],
  ['purchase.create_draft', '', '采购草稿', '核对商品和采购单位', '帮我准备采购草稿，先核对供应商、仓库和商品单位。'],
]
export function starterGoals(caps?: AgentCapabilitiesResponse | null) {
  return tasks.filter(([name, action]) => caps?.items.some(item => item.name === name && item.allowed &&
    (!action || item.actions?.includes(action)))).map(([, , title, summary, prompt]) => ({ title, summary, prompt }))
}
