import type { KnowledgeDocType } from '@/api/knowledge'

export interface FlatCategoryOption {
  id: number
  name: string
  level: number
  fullPath: string
}

export const DOC_TYPE_LABELS: Record<KnowledgeDocType, string> = {
  product_knowledge: '产品知识',
  business_rule: '业务规则',
  sop: '操作规范',
}

export const DOC_TYPE_TONE: Record<KnowledgeDocType, 'info' | 'draft' | 'warning'> = {
  product_knowledge: 'info',
  business_rule: 'draft',
  sop: 'warning',
}
