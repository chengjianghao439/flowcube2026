import { describe, expect, it, vi, beforeEach } from 'vitest'
import client from './client'
import { useAuthStore } from '@/store/authStore'
import {
  AssistantRequestError,
  getAssistantCapabilitiesApi,
  listAssistantSessionsApi,
  requestAssistant,
} from './assistant'

describe('assistant API v2', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    useAuthStore.setState({ sessionGeneration: 1 } as never)
  })

  it('calls /assistant endpoints with session generation protection', async () => {
    const reqSpy = vi.spyOn(client, 'request').mockResolvedValue({
      data: { success: true, data: { sessions: [] } },
    } as never)

    const res = await listAssistantSessionsApi({ keyword: '客户' })
    expect(res.sessions).toEqual([])
    expect(reqSpy).toHaveBeenCalledWith(expect.objectContaining({
      url: '/assistant/sessions',
      method: 'GET',
      params: { keyword: '客户' },
    }))
  })

  it('aborts stale responses if auth sessionGeneration changed mid-flight', async () => {
    vi.spyOn(client, 'request').mockImplementation((async () => {
      useAuthStore.setState({ sessionGeneration: 2 } as never)
      return { data: { success: true, data: { allowedCount: 1 } } }
    }) as never)

    await expect(getAssistantCapabilitiesApi()).rejects.toThrow(/连接或登录状态已变化/)
  })

  it('throws AssistantRequestError on non-success envelope', async () => {
    vi.spyOn(client, 'request').mockResolvedValue({
      data: { success: false, message: '参数无效' },
    } as never)

    await expect(requestAssistant('/chat', { message: 'hi' })).rejects.toBeInstanceOf(AssistantRequestError)
  })
})
