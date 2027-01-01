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

  it('模型偏好按服务器、账套和用户隔离，发起和续聊取当前选择', async () => {
    const { assistantModelKey, streamAgentTurn } = await import('./assistant')
    const data = new Map<string,string>()
    vi.stubGlobal('localStorage', { getItem: (key:string) => data.get(key) ?? null })
    data.set(assistantModelKey()!, 'test-flash')
    requestSpy.mockResolvedValue({ data: { success:true, data:{ session:{id:'example'} } } })
    const run = async (sessionId?:string) => {
      await streamAgentTurn({message:'测试',sessionId})
      return requestSpy.mock.calls.at(-1)?.[0].data.modelId
    }
    expect(await run()).toBe('test-flash')
    expect(await run('example')).toBe('test-flash')
    activeUserId = 11
    expect(await run()).toBeUndefined()
    activeUserId = 10
    activeCompanyId = 4
    expect(await run()).toBeUndefined()
    activeCompanyId = 2
    activeBaseURL = 'https://other.example.test/api'
    expect(await run()).toBeUndefined()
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

describe('小满流式请求中止与资源回收', () => {
  const text = 'event: text_delta\ndata: {"delta":"片段"}\n\n'
  const proposal = 'event: proposal_created\ndata: {"proposal":{"id":"simulated"}}\n\n'
  const done = 'event: done\ndata: {"success":true,"data":{"status":"ok"}}\n\n'
  const response = (body: ReadableStream<Uint8Array>, status = 200) => ({
    body, status, ok: status === 200, headers: new Headers({ 'Content-Type': 'text/event-stream' }),
  })
  const stream = (payload: string, close = false, cancel = vi.fn()) => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        if (payload) c.enqueue(new TextEncoder().encode(payload))
        if (close) c.close()
      },
      cancel,
    })
    const fetchMock = vi.fn().mockResolvedValue(response(body))
    vi.stubGlobal('fetch', fetchMock)
    return { body, cancel, fetchMock }
  }

  beforeEach(() => {
    activeCompanyId = 2
    activeToken = 'fixture'
    activeSessionGeneration = 1
    activeUserId = 10
    activeBaseURL = 'https://fixture.invalid/api'
    requestSpy.mockReset()
    vi.stubEnv('MODE', 'production')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    expect(companyListeners.size).toBe(0)
    expect(authListeners.size).toBe(0)
  })

  it.each(['production', 'test'])('调用前已取消，%s 入口均不发请求', async mode => {
    vi.stubEnv('MODE', mode)
    const api = await import('./assistant')
    const { fetchMock } = stream(done, true)
    const ctrl = new AbortController()
    ctrl.abort()
    const calls = [
      api.streamAgentTurn({ message: '首聊' }, {}, ctrl.signal),
      api.streamAgentTurn({ message: '续聊', sessionId: 's1' }, {}, ctrl.signal),
      api.streamApproveProposal('p1', { revision: 1 }, {}, ctrl.signal),
      api.streamRejectProposal('p1', {}, {}, ctrl.signal),
      api.streamBatchApproveProposals([{ proposalId: 'p1', revision: 1 }], {}, ctrl.signal),
    ]
    const outcomes = await Promise.allSettled(calls)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(requestSpy).not.toHaveBeenCalled()
    for (const result of outcomes) expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
  })

  it('同一分块首个回调取消，忽略余下文本、提案和终态，未知结果不补发', async () => {
    const { streamApproveProposal } = await import('./assistant')
    const { body, fetchMock } = stream(text + text + proposal + done, true)
    const ctrl = new AbortController()
    const onTextDelta = vi.fn(() => ctrl.abort())
    const onProposalCreated = vi.fn()
    await expect(streamApproveProposal('p1', { revision: 2 }, { onTextDelta, onProposalCreated }, ctrl.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(onTextDelta).toHaveBeenCalledExactlyOnceWith('片段')
    expect(onProposalCreated).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(requestSpy).not.toHaveBeenCalled()
    expect(body.locked).toBe(false)
  })

  it('回调抛错时即使底层取消失败也保留原错误并解锁', async () => {
    const { streamAgentTurn } = await import('./assistant')
    const { body, cancel } = stream(text, false, vi.fn().mockRejectedValue(Error('清理失败')))
    const fail = Error('回调原错')
    await expect(streamAgentTurn({ message: '合成' }, { onTextDelta() { throw fail } })).rejects.toBe(fail)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
    expect(requestSpy).not.toHaveBeenCalled()
  })

  it.each([401, 404])('%i 兼容回退前先完成旧响应体释放，保持原请求与账套', async status => {
    const { streamAgentTurn } = await import('./assistant')
    const events: string[] = []
    const body = new ReadableStream<Uint8Array>({ async cancel() {
      events.push('cancel')
      await Promise.resolve()
      events.push('released')
    } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(body, status)))
    requestSpy.mockImplementation(async () => {
      events.push('json')
      return { data: { success: true, data: { status: 'ok' } } }
    })
    await expect(streamAgentTurn({ message: '续聊', sessionId: 's2' })).resolves.toMatchObject({ status: 'ok' })
    expect(events).toEqual(['cancel', 'released', 'json'])
    expect(requestSpy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      url: '/assistant/sessions/s2/turns', _companyScopeId: 2, _authSessionGeneration: 1,
    }))
  })

  it.each(['user', 'company'])('401 回退清理中发生 %s 变化，不能转成 JSON 重新提交', async source => {
    const { streamBatchApproveProposals } = await import('./assistant')
    const ctrl = new AbortController()
    const body = new ReadableStream<Uint8Array>({ async cancel() {
      await Promise.resolve()
      if (source === 'user') ctrl.abort()
      else setActiveCompany(3)
    } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(body, 401)))
    const pending = streamBatchApproveProposals([{ proposalId: 'p1', revision: 1 }], {}, ctrl.signal)
    await expect(pending).rejects.toMatchObject(source === 'user' ? { name: 'AbortError' } : { code: 'COMPANY_SCOPE_CHANGED' })
    expect(requestSpy).not.toHaveBeenCalled()
  })

  it.each(['user', 'timeout'])('404 旧响应体释放卡住时仍可因 %s 中止', async source => {
    vi.useFakeTimers()
    const { streamRejectProposal } = await import('./assistant')
    const ctrl = new AbortController()
    let release!: () => void
    const stalled = new Promise<void>(resolve => { release = resolve })
    const cancel = vi.fn(() => stalled)
    const body = new ReadableStream<Uint8Array>({ cancel })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(body, 404)))
    const settled = vi.fn()
    const result = streamRejectProposal('p1', {}, {}, ctrl.signal).catch(e => e).finally(settled)
    try {
      await vi.advanceTimersByTimeAsync(94_999)
      expect(cancel).toHaveBeenCalledOnce()
      expect(settled).not.toHaveBeenCalled()
      if (source === 'user') ctrl.abort()
      await vi.advanceTimersByTimeAsync(source === 'user' ? 0 : 1)
      expect(settled).toHaveBeenCalledOnce()
      expect(await result).toMatchObject(source === 'user' ? { name: 'AbortError' } : { status: 408, code: 'STREAM_TIMEOUT' })
      expect(requestSpy).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      release()
      await result
    }
  })

  it('请求已取消后收到 401 时丢弃旧响应体，不回退', async () => {
    const { streamApproveProposal } = await import('./assistant')
    const ctrl = new AbortController()
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ cancel })
    vi.stubGlobal('fetch', vi.fn(async () => {
      ctrl.abort()
      return response(body, 401)
    }))
    await expect(streamApproveProposal('p1', { revision: 1 }, {}, ctrl.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(requestSpy).not.toHaveBeenCalled()
  })

  it.each(['user', 'timeout'])('读取期间 %s 中止，取消未完成读流并解除锁，不误报正常完成', async source => {
    vi.useFakeTimers()
    const { streamAgentTurn } = await import('./assistant')
    const ctrl = new AbortController()
    let close!: () => void
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ start(c) { close = () => c.close() }, cancel })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(body)))
    const outcome = streamAgentTurn({ message: '读取中' }, {}, ctrl.signal).catch(e => e)
    await vi.advanceTimersByTimeAsync(94_999)
    expect(body.locked).toBe(true)
    expect(cancel).not.toHaveBeenCalled()
    if (source === 'user') ctrl.abort()
    else await vi.advanceTimersByTimeAsync(1)
    if (!cancel.mock.calls.length) close()
    expect(await outcome).toMatchObject(source === 'user' ? { name: 'AbortError' } : { status: 408, code: 'STREAM_TIMEOUT' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(requestSpy).not.toHaveBeenCalled()
  })

  it.each([401, 409])('收到 SSE 错误终态 %i 后无须再等连接关闭，不补发已提交的操作', async status => {
    vi.useFakeTimers()
    const { streamApproveProposal } = await import('./assistant')
    const failure = { status, code: 'FIXTURE', message: '原始结果', data: { action: 'check' } }
    const { body, fetchMock, cancel } = stream('event: error\ndata: ' + JSON.stringify(failure) + '\n\n')
    const settled = vi.fn()
    const result = streamApproveProposal('p1', { revision: 1 }).catch(e => e).finally(settled)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toHaveBeenCalledOnce()
      expect(await result).toMatchObject(failure)
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(requestSpy).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledOnce()
      expect(body.locked).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await vi.advanceTimersByTimeAsync(95_000)
      await result
    }
  })

  it('心跳重置原 95 秒空闲期，正常结束清除定时器', async () => {
    vi.useFakeTimers()
    const { streamAgentTurn } = await import('./assistant')
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c }, cancel })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(body)))
    const result = streamAgentTurn({ message: '等待' }).catch(e => e)
    await vi.advanceTimersByTimeAsync(94_999)
    controller.enqueue(new TextEncoder().encode(': ping\n\n'))
    await vi.advanceTimersByTimeAsync(94_999)
    expect(cancel).not.toHaveBeenCalled()
    controller.enqueue(new TextEncoder().encode(done))
    controller.close()
    await expect(result).resolves.toMatchObject({ status: 'ok' })
    expect(body.locked).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([true, false])('流已关闭，完整=%s 时返回相应结果且释放 reader', async complete => {
    const { streamAgentTurn } = await import('./assistant')
    const { body, fetchMock, cancel } = stream(complete ? text + done : text, true)
    const pending = streamAgentTurn({ message: '读取' })
    if (complete) await expect(pending).resolves.toMatchObject({ status: 'ok' })
    else await expect(pending).rejects.toMatchObject({ status: 502, code: 'STREAM_INCOMPLETE' })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(cancel).not.toHaveBeenCalled()
    expect(requestSpy).not.toHaveBeenCalled()
    expect(body.locked).toBe(false)
  })
})
