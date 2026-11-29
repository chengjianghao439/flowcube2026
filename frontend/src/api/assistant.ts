import axios from 'axios'
import client, { ApiClientError, getApiClientBaseURL } from './client'
import { useAuthStore } from '@/store/authStore'
import type { ApiResponse } from '@/types'

export class AssistantRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message) }
}

/** 小满与 ERP 使用同一服务器、登录与续期；未知结果交给原任务恢复。 */
export async function requestAssistant<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const baseURL = getApiClientBaseURL()
  const generation = useAuthStore.getState().sessionGeneration
  try {
    const response = await client.request<ApiResponse<T>>({
      url: `/assistant${path}`, method: body === undefined ? 'GET' : 'POST', data: body,
      baseURL, signal, timeout: 60000, skipGlobalError: true,
      _erpApiFallbackTried: true, _authSessionGeneration: generation,
    })
    if (signal?.aborted || generation !== useAuthStore.getState().sessionGeneration || baseURL !== getApiClientBaseURL()) {
      throw new DOMException('连接或登录状态已变化', 'AbortError')
    }
    const envelope = response.data
    if (!envelope || envelope.success !== true || !envelope.data || typeof envelope.data !== 'object') {
      throw new AssistantRequestError('暂时没能取得完整结果，请查询原任务后再继续。', 502)
    }
    return envelope.data
  } catch (cause) {
    if (axios.isCancel(cause)) throw new DOMException('请求已中止', 'AbortError')
    if (cause instanceof ApiClientError) throw new AssistantRequestError(cause.message, cause.status ?? 0, cause.code ?? undefined)
    throw cause
  }
}

function parseFilenameFromHeader(header: unknown, fallback: string): string {
  const raw = typeof header === 'string' ? header : ''
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(raw)
  if (utf8Match?.[1]) {
    try { return decodeURIComponent(utf8Match[1]) } catch { /* ignore malformed encoding */ }
  }
  const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(raw)
  if (plainMatch?.[1]) return plainMatch[1].trim()
  return fallback
}

/** 导出小满待确认或已保存的销售/采购草稿（Excel 或 PDF），沿用同一鉴权与会话保护。 */
export async function downloadAssistantDraft(
  taskId: string,
  format: 'xlsx' | 'pdf',
  signal?: AbortSignal,
): Promise<{ blob: Blob; filename: string }> {
  const baseURL = getApiClientBaseURL()
  const generation = useAuthStore.getState().sessionGeneration
  try {
    const response = await client.request<Blob>({
      url: `/assistant/tasks/${encodeURIComponent(taskId)}/export`,
      method: 'GET',
      params: { format },
      responseType: 'blob',
      baseURL, signal, timeout: 60000, skipGlobalError: true,
      _erpApiFallbackTried: true, _authSessionGeneration: generation,
    })
    if (signal?.aborted || generation !== useAuthStore.getState().sessionGeneration || baseURL !== getApiClientBaseURL()) {
      throw new DOMException('连接或登录状态已变化', 'AbortError')
    }
    const blob = response.data instanceof Blob ? response.data : new Blob([response.data])
    const disposition = response.headers?.['content-disposition']
    const filename = parseFilenameFromHeader(disposition, `草稿_${taskId.slice(0, 8)}.${format}`)
    return { blob, filename }
  } catch (cause) {
    if (axios.isCancel(cause)) throw new DOMException('请求已中止', 'AbortError')
    if (cause instanceof ApiClientError) throw new AssistantRequestError(cause.message, cause.status ?? 0, cause.code ?? undefined)
    if (axios.isAxiosError(cause) && cause.response?.data instanceof Blob) {
      try {
        const text = await cause.response.data.text()
        const parsed = JSON.parse(text) as { message?: string; code?: string }
        throw new AssistantRequestError(parsed.message || '导出草稿失败，请稍后重试。', cause.response.status, parsed.code)
      } catch (inner) {
        if (inner instanceof AssistantRequestError) throw inner
      }
    }
    throw cause
  }
}

export type AssistantMemoryCategory =
  | 'default_warehouse'
  | 'customer_alias'
  | 'product_alias'
  | 'output_style'
  | 'workflow_habit'

export interface AssistantMemory {
  id: number
  memoryKey: string
  category: AssistantMemoryCategory
  content: string
  structuredValue: Record<string, unknown> | null
  source: 'explicit' | 'manual' | 'suggested'
  isActive: boolean
  outOfScope: boolean
  hitCount: number
  lastUsedAt: string | null
  createdAt: string
  updatedAt: string
}

export type AssistantFeedbackIssueType =
  | 'wrong_intent'
  | 'wrong_product'
  | 'wrong_rule'
  | 'wrong_tone'
  | 'missing_knowledge'
  | 'other'

export interface AssistantFeedbackRecord {
  id: number
  userId: number
  userName: string
  conversationId: string | null
  taskId: string | null
  rating: 'up' | 'down'
  issueType: AssistantFeedbackIssueType | null
  userQuery: string
  assistantReplyExcerpt: string
  correctionNote: string
  status: 'pending' | 'adopted' | 'dismissed'
  reviewedByName: string | null
  reviewedAt: string | null
  createdAt: string
}

export interface AssistantExperienceRule {
  id: number
  scope: 'personal' | 'global'
  ownerUserId: number | null
  scenarioTag: string
  triggerKeywords: string
  lessonContent: string
  sourceFeedbackId: number | null
  status: 'active' | 'disabled'
  approvedByName: string | null
  hitCount: number
  createdAt: string
  updatedAt: string
}

async function assistantJson<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const baseURL = getApiClientBaseURL()
  const generation = useAuthStore.getState().sessionGeneration
  try {
    const response = await client.request<ApiResponse<T>>({
      url: `/assistant${path}`,
      method,
      data: body,
      params,
      baseURL,
      signal,
      timeout: 30000,
      skipGlobalError: true,
      _erpApiFallbackTried: true,
      _authSessionGeneration: generation,
    })
    if (signal?.aborted || generation !== useAuthStore.getState().sessionGeneration || baseURL !== getApiClientBaseURL()) {
      throw new DOMException('连接或登录状态已变化', 'AbortError')
    }
    if (!response.data || response.data.success !== true) {
      throw new AssistantRequestError(response.data?.message || '操作失败', response.status)
    }
    return response.data.data
  } catch (cause) {
    if (axios.isCancel(cause)) throw new DOMException('请求已中止', 'AbortError')
    if (cause instanceof ApiClientError) throw new AssistantRequestError(cause.message, cause.status ?? 0, cause.code ?? undefined)
    throw cause
  }
}

export const deleteAssistantTask = (taskId: string, signal?: AbortSignal) =>
  assistantJson<{ deleted: boolean; id: string }>('DELETE', `/tasks/${encodeURIComponent(taskId)}`, undefined, undefined, signal)

export const clearCompletedAssistantTasks = (signal?: AbortSignal) =>
  assistantJson<{ deletedCount: number }>('DELETE', '/tasks/completed', undefined, undefined, signal)

export const cancelAssistantDraft = <T>(taskId: string, revision: number, signal?: AbortSignal) =>
  assistantJson<T>('POST', `/tasks/${encodeURIComponent(taskId)}/cancel`, { revision }, undefined, signal)

/** 通过 SSE 流式接收小满步骤进度与最终答复；若令牌需刷新或环境不支持流式，则无缝回退 /assistant/chat。 */
const STREAM_IDLE_TIMEOUT_MS = 75_000

export async function streamAssistantChat<T>(
  body: unknown,
  onStatus?: (label: string) => void,
  signal?: AbortSignal,
): Promise<T> {
  const baseURL = getApiClientBaseURL()
  const auth = useAuthStore.getState()
  const generation = auth.sessionGeneration
  const token = auth.token
  if (!token || typeof fetch !== 'function' || typeof ReadableStream === 'undefined') {
    return requestAssistant<T>('/chat', body, signal)
  }
  const url = `${(baseURL || '/api').replace(/\/$/, '')}/assistant/chat-stream`
  const streamController = new AbortController()
  let streamTimedOut = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const resetIdleTimer = () => {
    if (idleTimer != null) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      streamTimedOut = true
      streamController.abort()
    }, STREAM_IDLE_TIMEOUT_MS)
  }
  const onCallerAbort = () => streamController.abort()
  if (signal?.aborted) throw new DOMException('请求已中止', 'AbortError')
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  const cleanupStreamGuard = () => {
    if (idleTimer != null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    signal?.removeEventListener('abort', onCallerAbort)
  }

  let res: Response
  try {
    resetIdleTimer()
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: streamController.signal,
    })
  } catch {
    cleanupStreamGuard()
    if (signal?.aborted) throw new DOMException('请求已中止', 'AbortError')
    if (streamTimedOut) {
      throw new AssistantRequestError('小满响应超时，请稍后重试或到「最近记录」查看原任务。', 504, 'ASSISTANT_STREAM_TIMEOUT')
    }
    return requestAssistant<T>('/chat', body, signal)
  }

  // 401 交由 axios client 走正式 refresh token 续期；非 SSE 响应同样回退
  const contentType = res.headers.get('content-type') || ''
  if (res.status === 401 || !res.ok || !contentType.includes('text/event-stream') || !res.body) {
    cleanupStreamGuard()
    if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 404) {
      try {
        const errBody = await res.json() as { message?: string; code?: string }
        throw new AssistantRequestError(errBody.message || '请求失败', res.status, errBody.code)
      } catch (inner) {
        if (inner instanceof AssistantRequestError) throw inner
      }
    }
    return requestAssistant<T>('/chat', body, signal)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let donePayload: T | null = null
  let streamError: AssistantRequestError | null = null

  const consumeChunk = (chunk: string) => {
    let eventName = 'message'
    let dataText = ''
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) dataText += line.slice(5).trim()
    }
    if (!dataText) return
    try {
      const parsed = JSON.parse(dataText) as Record<string, unknown>
      if (eventName === 'status' && typeof parsed.label === 'string') {
        onStatus?.(parsed.label)
      } else if (eventName === 'done' && parsed.success === true && parsed.data && typeof parsed.data === 'object') {
        donePayload = parsed.data as T
      } else if (eventName === 'error') {
        streamError = new AssistantRequestError(
          typeof parsed.message === 'string' ? parsed.message : '操作失败',
          typeof parsed.status === 'number' ? parsed.status : 500,
          typeof parsed.code === 'string' ? parsed.code : undefined,
        )
      }
    } catch { /* ignore malformed partial chunk */ }
  }

  try {
    while (true) {
      resetIdleTimer()
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const chunks = buffer.split(/\r?\n\r?\n/)
      buffer = chunks.pop() || ''
      for (const chunk of chunks) consumeChunk(chunk)
    }
    buffer += decoder.decode()
    if (buffer.trim()) consumeChunk(buffer)
  } catch (err) {
    if (signal?.aborted) throw new DOMException('请求已中止', 'AbortError')
    if (streamTimedOut) {
      throw new AssistantRequestError('小满响应超时，请稍后重试或到「最近记录」查看原任务。', 504, 'ASSISTANT_STREAM_TIMEOUT')
    }
    throw err
  } finally {
    cleanupStreamGuard()
    try { reader.releaseLock() } catch { /* ignore */ }
  }

  if (signal?.aborted || generation !== useAuthStore.getState().sessionGeneration || baseURL !== getApiClientBaseURL()) {
    throw new DOMException('连接或登录状态已变化', 'AbortError')
  }
  if (streamError) throw streamError
  if (donePayload) return donePayload
  throw new AssistantRequestError('暂时没能取得完整结果，请查询原任务后再继续。', 502)
}

export const listAssistantMemoriesApi = () => assistantJson<AssistantMemory[]>('GET', '/memories')
export const saveAssistantMemoryApi = (body: { memoryKey?: string; category: AssistantMemoryCategory; content: string; structuredValue?: Record<string, unknown> | null; source?: 'manual' | 'explicit' }) =>
  assistantJson<AssistantMemory>('POST', '/memories', body)
export const updateAssistantMemoryApi = (id: number, body: { content?: string; category?: AssistantMemoryCategory; isActive?: boolean }) =>
  assistantJson<AssistantMemory>('PUT', `/memories/${id}`, body)
export const deleteAssistantMemoryApi = (id: number) =>
  assistantJson<{ id: number }>('DELETE', `/memories/${id}`)

export const submitAssistantFeedbackApi = (body: {
  conversationId?: string | null
  taskId?: string | null
  turnSeq?: number
  rating: 'up' | 'down'
  issueType?: AssistantFeedbackIssueType
  userQuery?: string
  assistantReplyExcerpt?: string
  correctionNote?: string
  createPersonalRule?: boolean
}) => assistantJson<{ id: number; personalRuleId: number | null }>('POST', '/feedback', body)

export const listFeedbackQueueApi = (params?: { status?: 'pending' | 'adopted' | 'dismissed'; rating?: 'up' | 'down'; limit?: number }) =>
  assistantJson<AssistantFeedbackRecord[]>('GET', '/feedback/queue', undefined, params)

export const reviewFeedbackApi = (id: number, body: { action: 'adopt_global' | 'dismiss'; lessonContent?: string; triggerKeywords?: string; scenarioTag?: string }) =>
  assistantJson<{ feedbackId: number; status: string; ruleId: number | null }>('POST', `/feedback/${id}/review`, body)

export const listExperiencesApi = () => assistantJson<AssistantExperienceRule[]>('GET', '/experiences')
export const createGlobalExperienceApi = (body: { scenarioTag?: string; triggerKeywords?: string; lessonContent: string }) =>
  assistantJson<{ id: number }>('POST', '/experiences', body)
export const toggleExperienceStatusApi = (id: number, status: 'active' | 'disabled') =>
  assistantJson<{ id: number; status: string }>('PATCH', `/experiences/${id}/status`, { status })
export const deleteExperienceApi = (id: number) =>
  assistantJson<{ id: number }>('DELETE', `/experiences/${id}`)

export type AssistantEntityType = 'customer' | 'supplier' | 'product'

export type AssistantEntityNoteCategory =
  | 'shipping_pref'
  | 'product_pref'
  | 'billing_pref'
  | 'moq_leadtime'
  | 'pricing_terms'
  | 'delivery_pref'
  | 'general'

export interface AssistantEntityNote {
  id: number
  entityType: AssistantEntityType
  entityId: number
  entityName: string
  category: AssistantEntityNoteCategory
  content: string
  structuredValue: Record<string, unknown> | null
  isActive: boolean
  createdBy: number | null
  createdByName: string
  updatedBy: number | null
  createdAt: string
  updatedAt: string
}

export interface OrderHabitAlert {
  code: string
  severity: 'warning' | 'info'
  title: string
  detail: string
  lineIndex?: number
  productId?: number
  noteId?: number
  suggestedValue?: unknown
}

export interface OrderHabitCheckItemInput {
  productId?: number | null
  productName?: string
  quantity?: number | string | null
  unitPrice?: number | string | null
  warehouseId?: number | null
}

export interface OrderHabitCheckResult {
  orderType: 'sale' | 'purchase'
  partyId: number | null
  partyName: string
  alerts: OrderHabitAlert[]
  profileHint?: {
    orderCount?: number
    topWarehouse?: { warehouseId: number; warehouseName: string; ratio: number } | null
    topCarrier?: { carrier: string; ratio: number } | null
    activeNotesCount?: number
  } | null
}

export const listEntityNotesApi = (params?: {
  entityType?: AssistantEntityType
  entityId?: number
  keyword?: string
  includeInactive?: boolean
  limit?: number
}) => assistantJson<AssistantEntityNote[]>('GET', '/entity-notes', undefined, params)

export const createEntityNoteApi = (body: {
  entityType: AssistantEntityType
  entityId: number
  category?: AssistantEntityNoteCategory
  content: string
}) => assistantJson<AssistantEntityNote>('POST', '/entity-notes', body)

export const updateEntityNoteApi = (
  id: number,
  body: { content?: string; category?: AssistantEntityNoteCategory; isActive?: boolean },
) => assistantJson<AssistantEntityNote>('PUT', `/entity-notes/${id}`, body)

export const deleteEntityNoteApi = (id: number) =>
  assistantJson<{ id: number }>('DELETE', `/entity-notes/${id}`)

export const checkOrderHabitsApi = (
  body: {
    orderType: 'sale' | 'purchase'
    partyId?: number | null
    warehouseId?: number | null
    carrier?: string | null
    items: OrderHabitCheckItemInput[]
  },
  signal?: AbortSignal,
) => assistantJson<OrderHabitCheckResult>('POST', '/order-check', body, undefined, signal)
