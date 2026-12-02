// @vitest-environment jsdom
// F07(前端) & F14(前端): 小满流式请求携带 X-Company-Id，且 401/404 回退到已注册的 /sessions/:id/turns
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { requestSpy } = vi.hoisted(() => ({
  requestSpy: vi.fn(),
}))

let activeCompanyId = 2
let activeToken = 'expired-token'

vi.mock('@/store/companyStore', () => ({
  useCompanyStore: { getState: () => ({ companyId: activeCompanyId }) },
}))
vi.mock('@/store/authStore', () => ({
  useAuthStore: { getState: () => ({ token: activeToken, sessionGeneration: 1 }) },
}))
vi.mock('./client', () => ({
  default: { request: requestSpy },
  ApiClientError: class extends Error { status = 0; code = '' },
  getApiClientBaseURL: () => 'http://127.0.0.1:3001/api',
}))

describe('assistant API F07 & F14', () => {
  beforeEach(() => {
    activeCompanyId = 2
    activeToken = 'jwt-token'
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
})
