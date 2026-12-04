import type { AxiosError } from 'axios'
import { describe, expect, it, vi } from 'vitest'
import { matchServiceMaintenanceError, probeServiceRecovery } from './maintenance'
import { DEFAULT_MAINTENANCE_MESSAGE } from '@/store/maintenanceStore'

function makeAxiosError(status: number, data: unknown, headers: Record<string, string> = {}): AxiosError<unknown> {
  return {
    isAxiosError: true,
    name: 'AxiosError',
    message: `Request failed with status code ${status}`,
    config: {} as AxiosError['config'],
    toJSON: () => ({}),
    response: {
      status,
      statusText: '',
      headers,
      config: {} as NonNullable<AxiosError['response']>['config'],
      data,
    },
  }
}

describe('maintenance 检测与恢复探针', () => {
  it('识别 Caddy 返回的 503 SERVICE_MAINTENANCE JSON 与 Retry-After', () => {
    const matched = matchServiceMaintenanceError(
      makeAxiosError(
        503,
        { success: false, code: 'SERVICE_MAINTENANCE', message: '系统正在升级维护，预计数分钟内恢复' },
        { 'retry-after': '30' },
      ),
    )
    expect(matched).toEqual({
      message: '系统正在升级维护，预计数分钟内恢复',
      retryAfterSeconds: 30,
    })
  })

  it('识别 502 中文维护页 HTML 响应', () => {
    const matched = matchServiceMaintenanceError(
      makeAxiosError(502, '<html><title>系统升级维护中</title><body>系统正在升级维护</body></html>', { 'Retry-After': '15' }),
    )
    expect(matched).toEqual({
      message: DEFAULT_MAINTENANCE_MESSAGE,
      retryAfterSeconds: 15,
    })
  })

  it('普通业务错误（400/500/非维护 503）不误判为维护窗口', () => {
    expect(matchServiceMaintenanceError(makeAxiosError(500, { code: 'INTERNAL_ERROR', message: '服务器异常' }))).toBeNull()
    expect(matchServiceMaintenanceError(makeAxiosError(503, { code: 'DB_LOCK_TIMEOUT', message: '系统繁忙' }))).toBeNull()
    expect(matchServiceMaintenanceError(makeAxiosError(400, { code: 'SERVICE_MAINTENANCE', message: '忽略' }))).toBeNull()
  })

  it('probeServiceRecovery 对 /ready 返回 200 判恢复，503 或异常判未恢复', async () => {
    const okFetch = vi.fn(async () => ({ ok: true }) as Response)
    expect(await probeServiceRecovery('https://jixuflow.com/api/', okFetch)).toBe(true)
    expect(okFetch).toHaveBeenCalledWith(
      'https://jixuflow.com/api/ready',
      expect.objectContaining({ method: 'GET', cache: 'no-store' }),
    )

    const downFetch = vi.fn(async () => ({ ok: false, status: 503 }) as Response)
    expect(await probeServiceRecovery('/api', downFetch)).toBe(false)

    const throwFetch = vi.fn(async () => { throw new Error('network down') })
    expect(await probeServiceRecovery('/api', throwFetch)).toBe(false)
  })
})
