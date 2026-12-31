// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import TaskProgress from './TaskProgress'
import type { AgentProposal } from './types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })
const finance = { roleLabel: '财务核对', title: '往来账款', status: 'checked', scope: { partyType: 'customer' },
  checkedAt: '2026-01-04T16:02:25.000Z', sources: [{ metric: '未结余额', asOf: '2026-01-03T16:02:00Z',
    operation: 'sum_cents', inputCount: 2, precision: 2 }] }
const state = (...items: unknown[]) => ({ version: 1, goalSeq: 2, items })
const render = (data: unknown, proposals: AgentProposal[] = []) =>
  act(() => root.render(<TaskProgress state={data} proposals={proposals} />))
const button = () => host.querySelector('button')!

it('按业务状态展示，单击可查依据、北京时间和计算覆盖的输入项，不显示原始内部编号', () => {
  render(state(finance, { roleLabel: '库存履约', title: '分仓库存', status: 'review', next: '请核对仓库' }))
  expect(host.textContent).toContain('已核实 1 项')
  expect(host.textContent).toContain('待核对 1 项')
  expect(host.textContent).toContain('请核对仓库')
  expect(button().getAttribute('aria-expanded')).toBe('false')
  act(() => button().click())
  expect(button().getAttribute('aria-expanded')).toBe('true')
  expect(host.textContent).toMatch(/财务核对.*客户应收/)
  expect(host.textContent).toContain('2026-01-04 00:02')
  expect(host.textContent).toContain('按分合计')
  expect(host.textContent).toContain('2 项输入')
  expect(host.textContent).not.toContain('sum_cents')
  act(() => button().click())
  expect(host.textContent).not.toContain('按分合计')
})

it('办理状态以当前确认卡为准，未核验不能宣布成功，撤权和失效卡片不回显', () => {
  const data = state({ roleLabel: '主调度', title: '销售草稿', status: 'pending', proposalId: 'p1' })
  const card = (status: AgentProposal['status'], verified: boolean, redacted = false) =>
    ({ id: 'p1', status, verification: { verified }, redacted }) as AgentProposal
  render(data, [card('pending_confirm',false)])
  expect(host.textContent).toContain('待确认')
  render(data, [card('result_unknown',false)])
  expect(host.textContent).toContain('待核对')
  render(data, [card('succeeded',false)])
  expect(host.textContent).not.toContain('已办理')
  render(data, [card('succeeded',true)])
  expect(host.textContent).toContain('已办理')
  render(data, [card('succeeded',true,true)])
  expect(host.textContent).toBe('')
  render(data, [])
  expect(host.textContent).toBe('')
})

it('兼容旧记录，未知格式不破坏对话，异常条目不会变为已核实', () => {
  for (const data of [null, {}, state(null, 3), state({ ...finance, status: 'other' }), { version: 9, items: [finance] }]) {
    render(data)
    expect(host.textContent).toBe('')
  }
  render(state({ ...finance, status: 'available' }))
  expect(host.textContent).toContain('已查到')
  expect(host.textContent).not.toContain('已核实')
})


it('未完整核实时显示缺口，收起后仍有文字提示，长任务显示剩余项数', () => {
  render({ ...state(finance), incomplete: true, more: 4 })
  expect(host.textContent).toContain('部分结果')
  expect(host.textContent).toContain('另有 4 项')
  const labelId = button().getAttribute('aria-describedby')
  expect(labelId && document.getElementById(labelId)?.textContent).toContain('部分结果')
  act(() => button().click())
  expect(host.textContent).toContain('4 项')
})
