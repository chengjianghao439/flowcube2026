import { afterEach, expect, test, vi } from 'vitest'
import { bindLocal } from './bindLocal'

const post = vi.hoisted(() => vi.fn())
vi.mock('@/api/client', () => ({ payloadClient: { post } }))
vi.mock('@/config/api', () => ({ getEffectiveApiOrigin: () => 'https://synthetic.invalid' }))
afterEach(() => { post.mockReset(); vi.unstubAllGlobals() })

test.each(['取消', '确认', '撤权', '文件占用'] as const)('已有本机打印信息无法解密，管理员主动绑定时%s', async action => {
  let active = true
  const info = { clientId: 'test-id', hostname: '示例电脑' }
  const reset = vi.fn(async () => ({ ...info, clientId: 'new-id' }))
  const confirm = vi.fn(async () => {
    if (action === '撤权') active = false
    return { response: action === '取消' ? 1 : 0 }
  })
  vi.stubGlobal('window', { flowcubeDesktop: {
    getClientInfo: async () => info,
    getPrintClientCredential: async () => {
      if (action === '文件占用') throw Error('暂时无法读取本机打印信息')
      return { unreadable: true }
    },
    showMessageBox: confirm, resetPrintClientIdentity: reset, setPrintClientCredential: vi.fn(),
  } })
  post.mockRejectedValueOnce({ code: 'PRINT_CLIENT_ALREADY_REGISTERED' }).mockResolvedValueOnce({ credential: 'a'.repeat(64) }).mockResolvedValueOnce({})
  const save = bindLocal({ name: '测试机', type: 1, warehouseId: 1, uses: [] }, () => active)
  if (action === '确认') {
    await save
    expect(reset).toHaveBeenCalledTimes(1)
    expect(post.mock.calls.map(c => c[0])).toEqual(['/printers/clients/register', '/printers/clients/register', '/printers/bind-local'])
  } else {
    await expect(save).rejects.toThrow()
    expect(reset).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  }
  expect(confirm).toHaveBeenCalledTimes(action === '文件占用' ? 0 : 1)
})
