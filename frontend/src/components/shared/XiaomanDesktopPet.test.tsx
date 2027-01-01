// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import XiaomanDesktopPet from './XiaomanDesktopPet'
import { useXiaomanPetStore } from '@/store/xiaomanPetStore'
import type { AgentStreamCallbacks } from '@/api/assistant'

const api = vi.hoisted(() => ({
  streamAgentTurn: vi.fn(),
  streamApproveProposal: vi.fn(),
  streamBatchApproveProposals: vi.fn(),
  streamRejectProposal: vi.fn(),
  recoverProposalApi: vi.fn(),
  getAssistantSessionDetailApi: vi.fn(),
  getAssistantCapabilitiesApi: async () => ({ items: [] }),
}))

vi.mock('@/api/assistant', () => api)
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/router/routeDefinitions', () => ({ resolveRouteTitle: () => '模拟工作页' }))
vi.mock('@/router/workspaceRouteMeta', () => ({ buildWorkspaceTabRegistrationFromPath: vi.fn() }))
vi.mock('@/store/workspaceStore', () => ({ useWorkspaceStore: () => vi.fn() }))
vi.mock('@/components/shared/UserAvatar', () => ({ UserAvatar: () => null }))

const original = {
  id: 'card-1', sessionId: 'session-1', toolName: 'sale.create_draft', status: 'pending_confirm', revision: 1,
  preview: { title: '第一张模拟卡', actionLabel: '确认模拟单' },
}
const followUp = { ...original, id: 'card-2', preview: { title: '新确认卡', actionLabel: '确认第二张单' } }
const button = (label: string) => {
  const el = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label || b.textContent === label)
  if (!el) throw new Error('缺少操作按钮 ' + label)
  return el
}

describe('小满随行窗口操作状态', () => {
  let container: HTMLDivElement
  let root: Root
  beforeEach(async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    vi.resetAllMocks()
    useXiaomanPetStore.setState({ panelOpen: true, petEnabled: true })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => { root.render(<MemoryRouter><XiaomanDesktopPet /></MemoryRouter>) })
  })
  afterEach(async () => {
    await act(async () => { root.unmount() })
    container.remove()
    useXiaomanPetStore.setState({ panelOpen: false, inspection: null, alerts: [], activeSourceKey: null, partyId: null, orderType: null, dismissedBySource: {} })
  })

  it('14 未保存单据只引用选中行，切换单据清空选择', async () => {
    const lines = [1,2].map(id => ({line:id, productId:id, productName:'合成' + id, quantity:2, unit:'件'}))
    const show = (id: number) => useXiaomanPetStore.getState().setSourceAlerts({
      sourceKey:'demo' + id, orderType:'sale', partyId:id, alerts:[],
      inspection:{ status:'checked', warehouseId:id, lines, retry:vi.fn() },
    })
    await act(async () => show(3))
    await act(async () => { document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1].click() })
    expect(document.body.textContent).toContain('已选 1/2 行')
    api.streamAgentTurn.mockResolvedValueOnce({session:{id:'test'}, proposals:[]})
    await act(async () => { button('看看今天有哪些待办和异常').click() })
    const context = api.streamAgentTurn.mock.calls[0][0].activeContext
    expect(context.unsavedLines).toEqual([lines[1]])
    expect(context.warehouseId).toBe(3)
    await act(async () => show(4))
    expect(document.body.textContent).toContain('已选 0/2 行')
  })

  it('巡检只提醒，备注输入不失焦，主动打开仍能查看和忽略提醒', async () => {
    const memo = document.createElement('input')
    container.after(memo)
    const { setPanelOpen, setSourceAlerts } = useXiaomanPetStore.getState()
    const alert = { code: 'WAREHOUSE', severity: 'info' as const, title: '核对仓库', detail: '合成仓库与常用仓不同' }
    const notify = (sourceKey: string) => setSourceAlerts({ sourceKey, orderType: 'purchase', partyId: 11, alerts: [alert] })
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const chat = () => document.querySelector('input[aria-label="向小满输入消息"]')
    try {
      await act(async () => { setPanelOpen(false) })
      memo.value = 'A'
      memo.focus()
      await act(async () => { notify('first') })
      await frame()
      expect(document.activeElement).toBe(memo)
      expect(chat()).toBeNull()
      const orb = button('唤出小满随行助手')
      expect(orb.textContent).toBe('1')
      expect(document.getElementById(orb.getAttribute('aria-describedby')!)?.textContent).toContain('1 条做单提醒')
      await act(async () => { orb.click() })
      await frame()
      expect(document.activeElement).toBe(chat())
      expect(document.body.textContent).toContain(alert.detail)
      await act(async () => { button('全部忽略').click() })
      await act(async () => { notify('first') })
      expect(document.body.textContent).not.toContain(alert.detail)
      await act(async () => { notify('second') })
      expect(document.body.textContent).toContain(alert.detail)
      expect(document.activeElement).toBe(chat())
    } finally {
      memo.remove()
    }
  })

  it.each(['ctrlKey', 'metaKey'])('%s + J 主动打开后聚焦，收起后新巡检不再自动打开', async key => {
    const store = useXiaomanPetStore.getState()
    const toggle = () => act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', [key]: true }))
    })
    await act(async () => { store.setPanelOpen(false) })
    await toggle()
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    expect(document.activeElement?.getAttribute('aria-label')).toBe('向小满输入消息')
    await toggle()
    await act(async () => {
      store.setSourceAlerts({ sourceKey: key, orderType: 'sale', partyId: 5, alerts: [
        { code: 'QUANTITY', severity: 'warning', title: '核对数量', detail: '合成数量偏高' },
      ] })
    })
    expect(document.querySelector('[aria-label="小满随行伙伴"]')).toBeNull()
    expect(button('唤出小满随行助手').textContent).toBe('1')
  })

  it('清空对话会取消旧流，后到信息不能恢复旧会话', async () => {
    let release!: (value: unknown) => void
    api.streamAgentTurn.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    await act(async () => { button('看看今天有哪些待办和异常').click() })
    const [, callbacks, signal] = api.streamAgentTurn.mock.calls[0] as [unknown, AgentStreamCallbacks, AbortSignal]
    await act(async () => { button('清空当前对话').click() })
    await act(async () => {
      callbacks.onTextDelta?.('过期增量')
      release({ session: { id: 'session-1' }, message: { content: '旧会话结果' }, proposals: [original] })
    })
    expect(signal.aborted).toBe(true)
    expect(document.body.textContent).not.toMatch(/旧会话结果|过期增量|第一张模拟卡/)
  })


  it.each(['SESSION_BUSY', 'MODEL_UNAVAILABLE', 'MODEL_CATALOG_UNAVAILABLE'].flatMap(code =>
    ['', '继续输入的新文案'].map(next => ({ code, next }))))('明确未受理 $code 时删除临时气泡并保留输入，期间新输入为 $next', async ({code, next}) => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="向小满输入消息"]')!
    const enter = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    let reject!: (error: Error) => void
    api.streamAgentTurn.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    const originalText = '  请取消甲仓下发  '
    await enter(originalText)
    await act(async () => { button('发送消息').click() })
    expect(document.body.textContent).toContain(originalText.trim())
    if (next) await enter(next)
    await act(async () => { reject(Object.assign(new Error('上一轮仍在处理'), { code, status: 409 })) })
    expect(document.body.textContent).not.toContain(originalText.trim())
    expect(input.value).toBe(next || originalText)
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('上一轮仍在处理')
    expect(api.streamAgentTurn).toHaveBeenCalledTimes(1)
  })

  it('清空会话后到达的忙碌拒绝不恢复原输入或错误', async () => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="向小满输入消息"]')!
    let reject!: (error: Error) => void
    api.streamAgentTurn.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '旧会话输入')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { button('发送消息').click() })
    await act(async () => { button('清空当前对话').click() })
    await act(async () => { reject(Object.assign(new Error('仍在处理'), { code: 'SESSION_BUSY', status: 409 })) })
    expect(document.body.textContent).not.toContain('旧会话输入')
    expect(input.value).toBe('')
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('流式响应中断不推定服务未接收，不自动重发', async () => {
    api.streamAgentTurn.mockRejectedValueOnce(Object.assign(new Error('已断开'), { code: 'STREAM_INCOMPLETE' }))
    await act(async () => { button('看看今天有哪些待办和异常').click() })
    expect(document.body.textContent).toContain('看看今天有哪些待办和异常')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('已断开')
    expect(api.streamAgentTurn).toHaveBeenCalledTimes(1)
  })

  it('确认后接续请求生成新卡，窗口同时保留原单核验结果', async () => {
    api.streamAgentTurn.mockResolvedValueOnce({ session: { id: 'session-1' }, proposals: [original] })
    api.streamApproveProposal.mockResolvedValueOnce({
      proposal: { ...original, status: 'succeeded', verification: { verified: true } },
      continued: { message: { content: '继续办理' }, proposals: [followUp] },
    })
    await act(async () => { button('看看今天有哪些待办和异常').click() })
    await act(async () => { button('确认模拟单').click() })
    expect(document.body.textContent).toContain('已保存核验')
    expect(document.body.textContent).toContain('新确认卡')
  })

  it('同轮两张相同操作清楚提醒，明确确认后保留两项', async () => {
    const next = { ...followUp, preview: { ...followUp.preview, similarInBatch: true } }
    api.streamAgentTurn.mockResolvedValueOnce({ session: { id: 'session-1' }, proposals: [original, next] })
    api.streamBatchApproveProposals.mockResolvedValueOnce({ results: [] })
    await act(async () => { button('看看今天有哪些待办和异常').click() })
    expect(document.body.textContent).toContain('相同')
    expect(button('分别确认 2 项').disabled).toBe(true)
    await act(async () => { document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click() })
    await act(async () => { button('分别确认 2 项').click() })
    expect(api.streamBatchApproveProposals.mock.calls[0][0]).toEqual([
      { proposalId: 'card-1', revision: 1 }, { proposalId: 'card-2', revision: 1, acknowledgeRepeat: true },
    ])
  })

  it('批量中断后仅刷新状态，已撤权卡不入批，结果未知只允许回查', async () => {
    const issue = { ...followUp, toolName: 'stockcheck.create_draft', preview: { ...followUp.preview, issueToPda: true } }
    api.streamAgentTurn.mockResolvedValueOnce({
      session: { id: 'session-1' }, proposals: [original, { ...followUp, id: "sale-2" }, issue, { ...original, id: 'card-3', redacted: true }],
    })
    api.streamBatchApproveProposals.mockRejectedValueOnce(new Error('模拟断线'))
    api.getAssistantSessionDetailApi.mockResolvedValueOnce({
      session: { id: 'session-1' }, proposals: [{ ...original, status: 'result_unknown' }, issue],
    })
    await act(async () => { button('看看今天有哪些待办和异常').click() })
    expect(document.body.textContent).not.toContain('含 1 项盘点下发')
    await act(async () => { button('批量确认（2 项）').click() })
    expect(api.streamBatchApproveProposals.mock.calls[0][0].map((item: { proposalId: string }) => item.proposalId)).toEqual(['card-1', 'sale-2'])
    expect(api.streamBatchApproveProposals.mock.calls[0][0]).toHaveLength(2)
    expect(api.getAssistantSessionDetailApi).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('核对原执行结果')
    expect(document.body.textContent).not.toContain('确认模拟单')
    expect(api.streamApproveProposal).not.toHaveBeenCalled()
  })
})
