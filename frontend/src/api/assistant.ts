import axios from 'axios'
import client, { ApiClientError, getApiClientBaseURL } from './client'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import type { ApiResponse } from '@/types'
import type {
  AgentAuditLogItem,
  AgentAuditSummary,
  AgentCapabilitiesResponse,
  AgentMeResponse,
  AgentMessage,
  AgentProposal,
  AgentSession,
  AgentToolTrace,
  AgentTurnResult,
  AgentUiBlock,
} from '@/components/agent/types'

export class AssistantRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

function resolveCurrentCompanyId(): number {
  const raw = Number(useCompanyStore.getState().companyId)
  return Number.isInteger(raw) && raw > 0 ? raw : 1
}

interface AssistantRequestContext {
  baseURL: string
  generation: number
  userId: number | null
  companyId: number
}

function captureAssistantContext(): AssistantRequestContext {
  const auth = useAuthStore.getState()
  const rawUid = auth.user?.id
  return {
    baseURL: getApiClientBaseURL() || '',
    generation: auth.sessionGeneration,
    userId: rawUid != null ? Number(rawUid) : null,
    companyId: resolveCurrentCompanyId(),
  }
}

function getAssistantContextDriftError(origin: AssistantRequestContext): Error | null {
  const auth = useAuthStore.getState()
  const currentBaseURL = getApiClientBaseURL() || ''
  const rawUid = auth.user?.id
  const currentUserId = rawUid != null ? Number(rawUid) : null
  if (
    auth.sessionGeneration !== origin.generation
    || currentUserId !== origin.userId
    || currentBaseURL !== origin.baseURL
  ) {
    return new DOMException('连接或登录状态已变化', 'AbortError')
  }
  if (resolveCurrentCompanyId() !== origin.companyId) {
    return new AssistantRequestError('当前账套已切换，请重新发起请求', 409, 'COMPANY_SCOPE_CHANGED')
  }
  return null
}

function assertAssistantContextUnchanged(origin: AssistantRequestContext): void {
  const drift = getAssistantContextDriftError(origin)
  if (drift) throw drift
}

async function assistantJson<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  params?: Record<string, unknown>,
  signal?: AbortSignal,
  timeout = 45000,
  originContext?: AssistantRequestContext,
): Promise<T> {
  const origin = originContext ?? captureAssistantContext()
  assertAssistantContextUnchanged(origin)
  try {
    const response = await client.request<ApiResponse<T>>({
      url: `/assistant${path}`,
      method,
      data: body,
      params,
      baseURL: origin.baseURL,
      signal,
      timeout,
      skipGlobalError: true,
      _erpApiFallbackTried: true,
      _authSessionGeneration: origin.generation,
      _companyScopeId: origin.companyId,
    })
    if (signal?.aborted) {
      throw new DOMException('请求已中止', 'AbortError')
    }
    assertAssistantContextUnchanged(origin)
    const envelope = response.data
    if (!envelope || envelope.success !== true) {
      throw new AssistantRequestError(envelope?.message || '请求失败，请稍后重试。', 502)
    }
    return envelope.data as T
  } catch (cause) {
    if (axios.isCancel(cause)) {
      assertAssistantContextUnchanged(origin)
      throw new DOMException('请求已中止', 'AbortError')
    }
    if (cause instanceof ApiClientError) {
      throw new AssistantRequestError(cause.message, cause.status ?? 0, cause.code ?? undefined)
    }
    throw cause
  }
}

export async function requestAssistant<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return assistantJson<T>(body === undefined ? 'GET' : 'POST', path, body, undefined, signal, 60000)
}

export interface AgentStreamCallbacks {
  onStepStatus?: (label: string) => void
  onReasoningDelta?: (delta: string) => void
  onTextDelta?: (delta: string) => void
  onToolStart?: (trace: AgentToolTrace) => void
  onToolResult?: (trace: AgentToolTrace) => void
  onUiBlock?: (block: AgentUiBlock) => void
  onProposalCreated?: (proposal: AgentProposal) => void
  onProposalUpdated?: (proposal: AgentProposal, status?: string) => void
}

const STREAM_IDLE_TIMEOUT_MS = 95_000

async function streamAssistantEndpoint<T>(
  path: string,
  body: Record<string, unknown>,
  callbacks: AgentStreamCallbacks = {},
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new DOMException('请求已中止', 'AbortError')
  const origin = captureAssistantContext()
  const token = useAuthStore.getState().token

  const isTestEnv = import.meta.env?.MODE === 'test'
  if (isTestEnv || !token || typeof fetch !== 'function' || typeof ReadableStream === 'undefined') {
    const fallbackPath = path.replace(/-stream$/, '').replace(/\/turns\/stream$/, '/turns')
    return assistantJson<T>('POST', fallbackPath === '/chat' ? '/chat' : fallbackPath, body, undefined, signal, 90000, origin)
  }

  const streamUrl = `${origin.baseURL.replace(/\/$/, '')}/assistant${path}`
  const ctrl = new AbortController()
  let timedOut = false
  let contextDriftErr: Error | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let stopWaitingForBody: (() => void) | undefined
  const onAbort = () => {
    if (ctrl.signal.aborted) return
    ctrl.abort()
    void activeReader?.cancel().catch(() => {})
    stopWaitingForBody?.()
  }
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      timedOut = true
      onAbort()
    }, STREAM_IDLE_TIMEOUT_MS)
  }
  const checkInterruption = (): Error | null => {
    contextDriftErr ??= getAssistantContextDriftError(origin)
    if (contextDriftErr) {
      onAbort()
      return contextDriftErr
    }
    return ctrl.signal.aborted ? new DOMException('请求已中止', 'AbortError') : null
  }
  const assertActive = () => {
    const interruption = checkInterruption()
    if (interruption) throw interruption
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  const unsubCompany = typeof useCompanyStore.subscribe === 'function'
    ? useCompanyStore.subscribe(() => { checkInterruption() })
    : null
  const unsubAuth = typeof useAuthStore.subscribe === 'function'
    ? useAuthStore.subscribe(() => { checkInterruption() })
    : null
  resetIdle()

  try {
    const res = await fetch(streamUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${token}`,
        'X-Company-Id': String(origin.companyId),
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })

    const interruption = checkInterruption()
    if (interruption) {
      void res.body?.cancel().catch(() => {})
      throw interruption
    }

    if (res.status === 401 || res.status === 404) {
      if (res.body) {
        // 先释放旧响应再回退。若释放挂起，用户取消、身份切换和原空闲超时仍能中断等待。
        const stopped = new Promise<void>(resolve => { stopWaitingForBody = resolve })
        await Promise.race([res.body.cancel().catch(() => {}), stopped])
        stopWaitingForBody = undefined
        assertActive()
      }
      const fallbackPath = path.replace(/-stream$/, '').replace(/\/turns\/stream$/, '/turns')
      return assistantJson<T>('POST', fallbackPath, body, undefined, signal, 90000, origin)
    }

    const contentType = String(res.headers.get('content-type') || '').toLowerCase()
    if (!res.ok || !contentType.includes('text/event-stream') || !res.body) {
      let msg = `请求失败（${res.status}）`
      let code: string | undefined
      let data: unknown
      try {
        const parsed = await res.json() as { message?: string; code?: string; data?: unknown }
        if (parsed?.message) msg = parsed.message
        code = parsed?.code
        data = parsed?.data
      } catch { /* ignore */ }
      assertActive()
      throw new AssistantRequestError(msg, res.status, code, data)
    }

    const reader = res.body.getReader()
    activeReader = reader
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let eventName = 'message'
    let dataLines: string[] = []
    let finalData: T | null = null

    const dispatchEvent = (evt: string, rawData: string) => {
      assertActive()
      if (!rawData) return
      let parsed: Record<string, unknown>
      try { parsed = JSON.parse(rawData) as Record<string, unknown> } catch { return }
      assertActive()

      if (evt === 'step_status' || evt === 'status') {
        callbacks.onStepStatus?.(String(parsed.label || ''))
      } else if (evt === 'reasoning_delta') {
        callbacks.onReasoningDelta?.(String(parsed.delta || ''))
      } else if (evt === 'text_delta') {
        callbacks.onTextDelta?.(String(parsed.delta || ''))
      } else if (evt === 'tool_start') {
        callbacks.onToolStart?.({
          toolCallId: String(parsed.toolCallId || ''),
          toolName: String(parsed.toolName || ''),
          label: String(parsed.label || parsed.toolName || ''),
          riskTier: (parsed.riskTier as 'R0' | 'R1' | 'R2') || 'R0',
          status: 'running',
        })
      } else if (evt === 'tool_result') {
        callbacks.onToolResult?.({
          toolCallId: String(parsed.toolCallId || ''),
          toolName: String(parsed.toolName || ''),
          label: String(parsed.label || parsed.toolName || ''),
          status: (parsed.status as AgentToolTrace['status']) || 'ok',
          durationMs: Number(parsed.durationMs || 0),
          cached: Boolean(parsed.cached),
          error: parsed.error ? String(parsed.error) : null,
        })
      } else if (evt === 'ui_block') {
        callbacks.onUiBlock?.(parsed as unknown as AgentUiBlock)
      } else if (evt === 'proposal_created' && parsed.proposal) {
        callbacks.onProposalCreated?.(parsed.proposal as AgentProposal)
      } else if (evt === 'proposal_updated' && parsed.proposal) {
        callbacks.onProposalUpdated?.(parsed.proposal as AgentProposal, parsed.status ? String(parsed.status) : undefined)
      } else if (evt === 'done') {
        if (parsed.success === true && parsed.data !== undefined) {
          finalData = parsed.data as T
        }
      } else if (evt === 'error') {
        // 服务端把 error 标记为终态，不能再等待连接关闭而让超时掩盖原始错误。
        throw new AssistantRequestError(
          String(parsed.message || '小满处理异常，请稍后重试'),
          Number(parsed.status || 500),
          parsed.code ? String(parsed.code) : undefined,
          parsed.data,
        )
      }
    }

    while (true) {
      assertActive()
      const { value, done } = await reader.read()
      assertActive()
      if (done) break
      resetIdle()
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() || ''
      for (const rawLine of lines) {
        if (rawLine === '') {
          if (dataLines.length) {
            dispatchEvent(eventName, dataLines.join('\n'))
            dataLines = []
          }
          eventName = 'message'
          continue
        }
        if (rawLine.startsWith(':')) continue
        if (rawLine.startsWith('event:')) {
          eventName = rawLine.slice(6).trim()
        } else if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice(5).trimStart())
        }
      }
    }
    if (dataLines.length) {
      dispatchEvent(eventName, dataLines.join('\n'))
    }

    assertActive()
    if (finalData === null) {
      throw new AssistantRequestError('流式响应提前中断，请刷新查看对话状态。', 502, 'STREAM_INCOMPLETE')
    }
    return finalData
  } catch (err) {
    if (activeReader) onAbort()
    const drift = contextDriftErr ?? getAssistantContextDriftError(origin)
    if (drift) throw drift
    if (timedOut) {
      throw new AssistantRequestError('等待小满响应超时，请稍后重试或查看原对话状态。', 408, 'STREAM_TIMEOUT')
    }
    throw err
  } finally {
    unsubCompany?.()
    unsubAuth?.()
    if (idleTimer) clearTimeout(idleTimer)
    signal?.removeEventListener('abort', onAbort)
    activeReader?.releaseLock()
  }
}

// ─── 小满 2.0 会话、流式推理与提案接口 ───────────────────────────────────────
export interface AssistantModels {
  defaultId: string | null
  items: { id: string; name: string; version: string }[]
}
export const listAssistantModelsApi = (signal?: AbortSignal) =>
  assistantJson<AssistantModels>('GET', '/models', undefined, undefined, signal, 12000)

export function assistantModelKey() {
  const { baseURL, userId, companyId } = captureAssistantContext()
  return userId ? 'flowcube.xiaoman.model.' + JSON.stringify([baseURL, companyId, userId]) : null
}

export function readAssistantModel(key = assistantModelKey()) {
  try { return key ? localStorage.getItem(key) || '' : '' } catch { return '' }
}

export const getAssistantMeApi = (signal?: AbortSignal) =>
  assistantJson<AgentMeResponse>('GET', '/me', undefined, undefined, signal)

export const getAssistantCapabilitiesApi = (signal?: AbortSignal) =>
  assistantJson<AgentCapabilitiesResponse>('GET', '/capabilities', undefined, undefined, signal)

export const listAssistantSessionsApi = (params?: { keyword?: string; limit?: number; offset?: number }, signal?: AbortSignal) =>
  assistantJson<{ sessions: AgentSession[] }>('GET', '/sessions', undefined, params, signal)

export const createAssistantSessionApi = (body?: { title?: string; activeContext?: Record<string, unknown> | null }) =>
  assistantJson<{ session: AgentSession }>('POST', '/sessions', body || {})

export type SessionPage = {
  firstSeq: number
  afterSeq: number
  prefix: string
  mode: 'append' | 'prepend' | 'replace'
  hasEarlier: boolean
}
export const getAssistantSessionDetailApi = (sessionId: string, signal?: AbortSignal,
  page?: SessionPage, earlier = false) =>
  assistantJson<{ session: AgentSession; messages: AgentMessage[]; proposals: AgentProposal[]; page?: SessionPage }>(
    'GET',
    `/sessions/${encodeURIComponent(sessionId)}`,
    undefined,
    { tail: 80, ...(page && { prefix: page.prefix, afterSeq: page.afterSeq, firstSeq: page.firstSeq,
      ...(earlier && { beforeSeq: page.firstSeq }) }) },
    signal,
  )

export const renameAssistantSessionApi = (sessionId: string, title: string) =>
  assistantJson<{ session: AgentSession }>('PATCH', `/sessions/${encodeURIComponent(sessionId)}/title`, { title })

export const deleteAssistantSessionApi = (sessionId: string) =>
  assistantJson<{ id: string; deleted: boolean }>('DELETE', `/sessions/${encodeURIComponent(sessionId)}`)

export function streamAgentTurn(
  params: {
    sessionId?: string | null
    message: string
    revisionTarget?: { id: string; revision: number }
    activeContext?: Record<string, unknown> | null
  },
  callbacks: AgentStreamCallbacks = {},
  signal?: AbortSignal,
): Promise<AgentTurnResult> {
  const modelId = readAssistantModel()
  const path = params.sessionId
    ? `/sessions/${encodeURIComponent(params.sessionId)}/turns/stream`
    : '/chat-stream'
  return streamAssistantEndpoint<AgentTurnResult>(
    path,
    {
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      message: params.message,
      ...(modelId ? { modelId } : {}),
      pendingMode: 'keep',
      ...(params.revisionTarget ? { revisionTarget: params.revisionTarget } : {}),
      ...(params.activeContext ? { activeContext: params.activeContext } : {}),
    },
    callbacks,
    signal,
  )
}

export interface ProposalActionResult {
  status: string
  proposal: AgentProposal
  error?: { code?: string; message?: string } | null
  continued?: AgentTurnResult | null
  recovered?: boolean
}

export function streamApproveProposal(
  proposalId: string,
  body: { revision?: number; resume?: boolean },
  callbacks: AgentStreamCallbacks = {},
  signal?: AbortSignal,
): Promise<ProposalActionResult> {
  return streamAssistantEndpoint<ProposalActionResult>(
    `/proposals/${encodeURIComponent(proposalId)}/approve-stream`,
    body,
    callbacks,
    signal,
  )
}

export function streamBatchApproveProposals(
  items: { proposalId: string; revision?: number }[],
  callbacks: AgentStreamCallbacks = {},
  signal?: AbortSignal,
): Promise<{ results: ProposalActionResult[]; continued?: AgentTurnResult | null }> {
  return streamAssistantEndpoint<{ results: ProposalActionResult[]; continued?: AgentTurnResult | null }>(
    '/proposals/batch-approve-stream',
    { items, resume: true },
    callbacks,
    signal,
  )
}

export const listAssistantAuditLogsApi = (params?: {
  userId?: number
  sessionId?: string
  toolName?: string
  status?: string
  days?: number
  limit?: number
}) =>
  assistantJson<{ logs: AgentAuditLogItem[]; summary?: AgentAuditSummary | null }>('GET', '/audit-logs', undefined, params)

export function streamRejectProposal(
  proposalId: string,
  body: { reason?: string; resume?: boolean; revision?: number } = {},
  callbacks: AgentStreamCallbacks = {},
  signal?: AbortSignal,
): Promise<ProposalActionResult> {
  return streamAssistantEndpoint<ProposalActionResult>(
    `/proposals/${encodeURIComponent(proposalId)}/reject-stream`,
    body,
    callbacks,
    signal,
  )
}

export const getProposalPurchasePricesApi = (id: string, revision: number, signal: AbortSignal) =>
  assistantJson<Pick<AgentProposal, 'id' | 'revision' | 'preview'>>(
    'GET', `/proposals/${encodeURIComponent(id)}/purchase-prices`, undefined, { revision }, signal,
  )

export const recoverProposalApi = (proposalId: string, signal?: AbortSignal) =>
  assistantJson<ProposalActionResult>('POST', `/proposals/${encodeURIComponent(proposalId)}/recover`, {}, undefined, signal, 60000)

function parseFilenameFromHeader(header: unknown, fallback: string): string {
  const raw = typeof header === 'string' ? header : ''
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(raw)
  if (utf8Match?.[1]) {
    try { return decodeURIComponent(utf8Match[1]) } catch { /* ignore */ }
  }
  const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(raw)
  if (plainMatch?.[1]) return plainMatch[1].trim()
  return fallback
}

export async function downloadProposalDraft(
  proposalId: string,
  format: 'xlsx' | 'pdf',
  signal?: AbortSignal,
  revision?: number,
): Promise<{ blob: Blob; filename: string }> {
  const baseURL = getApiClientBaseURL()
  const generation = useAuthStore.getState().sessionGeneration
  try {
    const response = await client.request<Blob>({
      url: `/assistant/proposals/${encodeURIComponent(proposalId)}/export`,
      method: 'GET',
      params: { format, revision },
      responseType: 'blob',
      baseURL,
      signal,
      timeout: 60000,
      skipGlobalError: true,
      _erpApiFallbackTried: true,
      _authSessionGeneration: generation,
    })
    if (signal?.aborted || generation !== useAuthStore.getState().sessionGeneration || baseURL !== getApiClientBaseURL()) {
      throw new DOMException('连接或登录状态已变化', 'AbortError')
    }
    const blob = response.data instanceof Blob ? response.data : new Blob([response.data])
    const disposition = response.headers?.['content-disposition']
    const filename = parseFilenameFromHeader(disposition, `订单_${proposalId.slice(0, 8)}.${format}`)
    return { blob, filename }
  } catch (cause) {
    if (axios.isCancel(cause)) throw new DOMException('请求已中止', 'AbortError')
    if (cause instanceof ApiClientError) {
      throw new AssistantRequestError(cause.message, cause.status ?? 0, cause.code ?? undefined)
    }
    throw cause
  }
}

export const downloadAssistantDraft = downloadProposalDraft

// ─── 个人记忆、反馈、经验库、往来备注与做单巡检（完整保留）───────────────────────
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
  kind?: 'ordinary' | 'kit'
  unit?: string
  entryUnit?: string
  conversionRate?: number
  productId?: number | null
  productName?: string
  quantity?: number | string | null
  unitPrice?: number | string | null
  warehouseId?: number | null
}

export interface OrderHabitCheckResult {
  inspectionStatus?: 'limited' | 'checked'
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
