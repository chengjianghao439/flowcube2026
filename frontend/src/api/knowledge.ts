import client, { payloadClient as apiClient } from './client'

export type KnowledgeDocType = 'product_knowledge' | 'business_rule' | 'sop'
export type KnowledgeScopeType = 'category' | 'global'

export interface KnowledgeCategoryRef {
  categoryId: number
  level: number
  name: string
  fullPath: string
}

export interface KnowledgeDocument {
  id: number
  docType: KnowledgeDocType
  scopeType: KnowledgeScopeType
  title: string
  summary: string
  sourceFilename: string | null
  fileExt: string | null
  fileSize: number
  parseStatus: 'ready' | 'failed'
  parseError: string | null
  version: number
  isActive: boolean
  tags: string[]
  chunkCount?: number
  categories: KnowledgeCategoryRef[]
  inherited?: boolean
  createdByName: string
  updatedByName: string
  createdAt: string
  updatedAt: string
}

export interface KnowledgeDocumentDetail extends KnowledgeDocument {
  rawMarkdown: string
  chunks: {
    id: number
    chunkIndex: number
    heading: string
    content: string
    tokenCount: number
  }[]
}

export interface KnowledgeAlias {
  id: number
  aliasTerm: string
  canonicalTerm: string
  categoryId: number | null
  categoryPath: string
  documentId: number | null
  notes: string
  isActive: boolean
  createdAt: string
}

export interface KnowledgeSearchResult {
  query: string
  matchedCategories: string[]
  hits: {
    chunkId: number
    documentId: number
    title: string
    docType: KnowledgeDocType
    scopeType: KnowledgeScopeType
    categories: KnowledgeCategoryRef[]
    heading: string
    snippet: string
    score: number
  }[]
  relatedProducts: {
    productId: number
    code: string
    name: string
    spec: string
    unit: string
    categoryPath: string
  }[]
}

export const listKnowledgeDocsApi = (params?: {
  docType?: KnowledgeDocType | ''
  scopeType?: KnowledgeScopeType | ''
  categoryId?: number | null
  includeInherited?: boolean
  keyword?: string
  page?: number
  pageSize?: number
}) => apiClient.get<{ list: KnowledgeDocument[]; total: number; page: number; pageSize: number }>('/knowledge', { params })

export const getKnowledgeDocDetailApi = (id: number) =>
  apiClient.get<KnowledgeDocumentDetail>(`/knowledge/${id}`)

export const createKnowledgeMarkdownApi = (body: {
  title: string
  docType: KnowledgeDocType
  scopeType: KnowledgeScopeType
  categoryIds: number[]
  summary?: string
  rawMarkdown: string
  tags?: string[]
}) => apiClient.post<{ id: number; chunkCount: number }>('/knowledge', body)

export const updateKnowledgeDocApi = (
  id: number,
  body: {
    title?: string
    docType?: KnowledgeDocType
    scopeType?: KnowledgeScopeType
    categoryIds?: number[]
    summary?: string
    rawMarkdown?: string
    tags?: string[]
    isActive?: boolean
  },
) => apiClient.put<{ id: number; version: number }>(`/knowledge/${id}`, body)

export const toggleKnowledgeDocStatusApi = (id: number, isActive: boolean) =>
  apiClient.patch<{ id: number; isActive: boolean }>(`/knowledge/${id}/status`, { isActive })

export const deleteKnowledgeDocApi = (id: number) =>
  apiClient.delete(`/knowledge/${id}`)

export const uploadKnowledgeFileApi = (payload: {
  file: File
  title?: string
  docType: KnowledgeDocType
  scopeType: KnowledgeScopeType
  categoryIds: number[]
  tags?: string[]
}) => {
  const form = new FormData()
  form.append('file', payload.file)
  if (payload.title) form.append('title', payload.title)
  form.append('docType', payload.docType)
  form.append('scopeType', payload.scopeType)
  form.append('categoryIds', JSON.stringify(payload.categoryIds))
  if (payload.tags?.length) form.append('tags', JSON.stringify(payload.tags))
  return apiClient.post<{ id: number; parseStatus: string; parseError: string | null; chunkCount: number }>('/knowledge/upload', form, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 60000,
  })
}

export const importKnowledgeByCategoriesApi = (file: File) => {
  const form = new FormData()
  form.append('file', file)
  return apiClient.post<{ importedCount: number; errorCount: number; errors: { rowNo: number; message: string }[] }>(
    '/knowledge/import-categories',
    form,
    { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 60000 },
  )
}

export const downloadKnowledgeTemplateApi = async () => {
  const res = await client.request<Blob>({
    url: '/knowledge/template',
    method: 'GET',
    responseType: 'blob',
    timeout: 60000,
  })
  const blob = res.data instanceof Blob ? res.data : new Blob([res.data])
  const url = URL.createObjectURL(blob)
  try {
    const a = document.createElement('a')
    a.href = url
    a.download = '知识库按分类导入模板.xlsx'
    document.body.appendChild(a)
    a.click()
    a.remove()
  } finally {
    URL.revokeObjectURL(url)
  }
}

export const listKnowledgeAliasesApi = (params?: { categoryId?: number | null; keyword?: string }) =>
  apiClient.get<KnowledgeAlias[]>('/knowledge/aliases', { params })

export const createKnowledgeAliasApi = (body: {
  aliasTerm: string
  canonicalTerm: string
  categoryId?: number | null
  notes?: string
}) => apiClient.post<{ id: number }>('/knowledge/aliases', body)

export const deleteKnowledgeAliasApi = (id: number) =>
  apiClient.delete(`/knowledge/aliases/${id}`)

export const searchKnowledgeApi = (params: { q: string; categoryId?: number | null; docType?: KnowledgeDocType | ''; limit?: number }) =>
  apiClient.get<KnowledgeSearchResult>('/knowledge/search', { params })
