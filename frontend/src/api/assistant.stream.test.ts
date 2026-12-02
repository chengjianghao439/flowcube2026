// @vitest-environment jsdom
// F07(前端) & F14(前端): 小满流式请求携带 X-Company-Id，且 401/404 回退到已注册的 /sessions/:id/turns
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { requestSpy } = vi.hoisted(() => ({
  requestSpy: vi.fn(),
}))

let activeCompanyId = 2
let activeToken = 'expired-token'
let activeSessionGeneration = 1
let activeUserId: number | null = 10
let activeBaseURL = 'http://127.0.0.1:3001/api'
const companyListeners = new Set<() => void>()
const authListeners = new Set<() => void>()

function setActiveCompany(id: number) {
  activeCompanyId = id
  for (const fn of companyListeners) fn()
}

function setActiveAuth(patch: { token?: string; sessionGeneration?: number; userId?: number | null }) {
  if (patch.token !== undefined) activeToken = patch.token
  if (patch.sessionGeneration !== undefined) activeSessionGeneration = patch.sessionGeneration
  if (patch.userId !== undefined) activeUserId = patch.userId
  for (const fn of authListeners) fn()
}

vi.mock('@/store/companyStore', () => ({
  useCompanyStore: {
    getState: () => ({ companyId: activeCompanyId }),
    subscribe: (fn: () => void) => {
      companyListeners.add(fn)
      return () => companyListeners.delete(fn)
    },
  },
}))
vi.mock('@/store/authStore', () => ({
  useAuthStore: {
    getState: () => ({
      token: activeToken,
      sessionGeneration: activeSessionGeneration,
      user: activeUserId != null ? { id: activeUserId } : null,
    }),
    subscribe: (fn: () => void) => {
      authListeners.add(fn)
      return () => authListeners.delete(fn)
    },
  },
}))
vi.mock('./client', () => ({
  default: { request: requestSpy },
  ApiClientError: class extends Error { status = 0; code = '' },
  getApiClientBaseURL: () => activeBaseURL,
}))

describe('assistant API F07 & F14', () => {
  beforeEach(() => {
    activeCompanyId = 2
    activeToken = 'jwt-token'
    activeSessionGeneration = 1
    activeUserId = 10
    activeBaseURL = 'http://127.0.0.1:3001/api'
    companyListeners.clear()
    authListeners.clear()
    requestSpy.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('流式续聊携带当前 X-Company-Id，且 401 时回退至 /assistant/sessions/:id/turns（经 client 自动续期）', async () => {
    vi.stubEnv('MODE', 'production')
    const fetchMock = vi.fn().mockResolvedValue({
      status: 401,
      ok: false,
      headers: new Headers(),
    })
    vi.stubGlobal('fetch', fetchMock)
    requestSpy.mockResolvedValue({
      data: { success: true, data: { session: { id: 'sess-1' }, message: { content: '续聊回复' } } },
    })

    const { streamAgentTurn } = await import('./assistant')
    const res = await streamAgentTurn({ sessionId: 'sess-1', message: '第二轮追问' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://127.0.0.1:3001/api/assistant/sessions/sess-1/turns/stream')
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer jwt-token',
      'X-Company-Id': '2',
    })

    // 401 回退到经 Axios client 的 JSON 续聊入口（自动走令牌续期 + X-Company-Id）
    expect(requestSpy).toHaveBeenCalledTimes(1)
    expect(requestSpy.mock.calls[0][0]).toMatchObject({
      url: '/assistant/sessions/sess-1/turns',
      method: 'POST',
      data: { message: '第二轮追问' },
      _companyScopeId: 2,
    })
    expect(res.session.id).toBe('sess-1')
  })

  it('R8: 流式请求发出后账套从 2 切换到 3，收到 404 时中止并提示重问，绝不按新账套 3 静默回退', async () => {
    vi.stubEnv('MODE', 'production')
    const fetchMock = vi.fn().mockImplementation(async () => {
      activeCompanyId = 3
      return { status: 404, ok: false, headers: new Headers() }
    })
    vi.stubGlobal('fetch', fetchMock)

    const { AssistantRequestError, streamAgentTurn } = await import('./assistant')
    await expect(streamAgentTurn({ sessionId: 'sess-r8', message: '查科目余额表' })).rejects.toSatisfy((err: unknown) => {
      return err instanceof AssistantRequestError
        && err.code === 'COMPANY_SCOPE_CHANGED'
        && err.status === 409
        && err.message.includes('当前账套已切换')
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(requestSpy).not.toHaveBeenCalled()
  })

  it('R8: 流式请求发出后账套从 2 切换到 3，收到 401 时同样中止且不按新账套静默回退', async () => {
    vi.stubEnv('MODE', 'production')
    const fetchMock = vi.fn().mockImplementation(async () => {
      activeCompanyId = 3
      return { status: 401, ok: false, headers: new Headers() }
    })
    vi.stubGlobal('fetch', fetchMock)

    const { AssistantRequestError, streamAgentTurn } = await import('./assistant')
    await expect(streamAgentTurn({ sessionId: 'sess-r8-401', message: '查利润表' })).rejects.toSatisfy((err: unknown) => {
      return err instanceof AssistantRequestError
        && err.code === 'COMPANY_SCOPE_CHANGED'
        && err.status === 409
    })
    expect(requestSpy).not.toHaveBeenCalled()
  })

  it('P1-3: 账套相同但登录会话/账号已切换，401/404 回退前立即中止，绝不向新账号发送旧提问', async () => {
    vi.stubEnv('MODE', 'production')
    for (const status of [401, 404]) {
      activeCompanyId = 2
      activeSessionGeneration = 1
      activeUserId = 10
      requestSpy.mockReset()
      const fetchMock = vi.fn().mockImplementation(async () => {
        setActiveAuth({ sessionGeneration: 2, userId: 20, token: 'other-user-token' })
        return { status, ok: false, headers: new Headers() }
      })
      vi.stubGlobal('fetch', fetchMock)

      const { streamAgentTurn } = await import('./assistant')
      await expect(streamAgentTurn({ sessionId: 'sess-p13-auth', message: '旧账号问题' })).rejects.toSatisfy(
        (err: unknown) => (err as Error)?.name === 'AbortError',
      )
      expect(requestSpy).not.toHaveBeenCalled()
    }
  })

  it('P1-3: 账套相同但服务器地址已切换，401/404 回退前立即中止，绝不发往新服务器', async () => {
    vi.stubEnv('MODE', 'production')
    for (const status of [401, 404]) {
      activeBaseURL = 'http://127.0.0.1:3001/api'
      requestSpy.mockReset()
      const fetchMock = vi.fn().mockImplementation(async () => {
        activeBaseURL = 'http://127.0.0.1:3002/api'
        return { status, ok: false, headers: new Headers() }
      })
      vi.stubGlobal('fetch', fetchMock)

      const { streamAgentTurn } = await import('./assistant')
      await expect(streamAgentTurn({ sessionId: 'sess-p13-srv', message: '旧服务器问题' })).rejects.toSatisfy(
        (err: unknown) => (err as Error)?.name === 'AbortError',
      )
      expect(requestSpy).not.toHaveBeenCalled()
    }
  })

  it('P2-1: 200 正常流式响应在首个事件前切账套，绝不触发文本/表格/确认卡回调且不返回旧账套结果', async () => {
    vi.stubEnv('MODE', 'production')
    const encoder = new TextEncoder()
    const ssePayload = [
      'event: text_delta\ndata: {"delta":"账套2机密报表"}\n\n',
      'event: ui_block\ndata: {"type":"entity_links","items":[{"label":"账套2凭证","route":"/accounting/vouchers"}]}\n\n',
      'event: proposal_created\ndata: {"proposal":{"id":"p-c2","status":"pending_confirm"}}\n\n',
      'event: done\ndata: {"success":true,"data":{"session":{"id":"sess-p21"}}}\n\n',
    ].join('')
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload))
        controller.close()
      },
    })
    const fetchMock = vi.fn().mockImplementation(async () => {
      setActiveCompany(3)
      return {
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: stream,
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    const onTextDelta = vi.fn()
    const onUiBlock = vi.fn()
    const onProposalCreated = vi.fn()
    const { AssistantRequestError, streamAgentTurn } = await import('./assistant')
    await expect(
      streamAgentTurn({ sessionId: 'sess-p21', message: '查账套2报表' }, { onTextDelta, onUiBlock, onProposalCreated }),
    ).rejects.toSatisfy((err: unknown) => err instanceof AssistantRequestError && err.code === 'COMPANY_SCOPE_CHANGED' && err.status === 409)

    expect(onTextDelta).not.toHaveBeenCalled()
    expect(onUiBlock).not.toHaveBeenCalled()
    expect(onProposalCreated).not.toHaveBeenCalled()
  })

  it('P2-1: 200 正常流式响应输出中途切账套，后续文本、表格、确认卡与完成结果均不进入新账套界面', async () => {
    vi.stubEnv('MODE', 'production')
    const encoder = new TextEncoder()
    let releaseSecondChunk!: () => void
    const secondChunkGate = new Promise<void>(resolve => { releaseSecondChunk = resolve })
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode('event: text_delta\ndata: {"delta":"第一段"}\n\n'))
        await secondChunkGate
        controller.enqueue(encoder.encode([
          'event: text_delta\ndata: {"delta":"切账套后绝不可展示的旧文本"}\n\n',
          'event: ui_block\ndata: {"type":"table","rows":[1]}\n\n',
          'event: proposal_created\ndata: {"proposal":{"id":"p-stale","status":"pending_confirm"}}\n\n',
          'event: done\ndata: {"success":true,"data":{"session":{"id":"sess-p21-mid"}}}\n\n',
        ].join('')))
        controller.close()
      },
    })
    const fetchMock = vi.fn().mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: stream,
    })
    vi.stubGlobal('fetch', fetchMock)

    const deltas: string[] = []
    const onUiBlock = vi.fn()
    const onProposalCreated = vi.fn()
    const { AssistantRequestError, streamAgentTurn } = await import('./assistant')
    await expect(
      streamAgentTurn(
        { sessionId: 'sess-p21-mid', message: '查账套2利润' },
        {
          onTextDelta: d => {
            deltas.push(d)
            // 第一段流出后用户中途切换账套 2 -> 3，再放出第二段旧账套数据
            if (d === '第一段') {
              setActiveCompany(3)
              releaseSecondChunk()
            }
          },
          onUiBlock,
          onProposalCreated,
        },
      ),
    ).rejects.toSatisfy((err: unknown) => err instanceof AssistantRequestError && err.code === 'COMPANY_SCOPE_CHANGED' && err.status === 409)

    expect(deltas).toEqual(['第一段'])
    expect(onUiBlock).not.toHaveBeenCalled()
    expect(onProposalCreated).not.toHaveBeenCalled()
  })
})
