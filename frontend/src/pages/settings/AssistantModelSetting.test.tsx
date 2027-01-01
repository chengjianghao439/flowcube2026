// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import AssistantModelSetting from './AssistantModelSetting'
import { assistantModelKey, listAssistantModelsApi } from '@/api/assistant'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'

vi.mock('@/api/assistant', async () => ({
  ...await vi.importActual<typeof import('@/api/assistant')>('@/api/assistant'), listAssistantModelsApi:vi.fn(),
}))
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT:true})
const api = vi.mocked(listAssistantModelsApi)
const catalog = (name:string) => ({defaultId:'test-a',items:[{id:'test-a',name,version:'1214'},{id:'test-b',name:'Pro',version:''}]})
let host: HTMLDivElement
let root: Root
const before = useAuthStore.getState()
const company = useCompanyStore.getState()
beforeEach(()=>{
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  api.mockReset()
  useAuthStore.setState({user:{...before.user,id:10} as NonNullable<typeof before.user>})
  window.localStorage.clear()
})
afterEach(()=>{
  act(()=>root.unmount())
  host.remove()
  useAuthStore.setState(before)
  useCompanyStore.setState(company)
  window.localStorage.clear()
})
const render = async (active:boolean) => act(async()=>{
  root.render(<SectionVisibilityContext.Provider value={active}><AssistantModelSetting/></SectionVisibilityContext.Provider>)
})
it('每次重新进入设置刷新名称和版本，普通重绘不重复获取，旧请求迟到不改新名称',async()=>{
  let late!: (value: ReturnType<typeof catalog>)=>void
  api.mockReturnValueOnce(new Promise(resolve=>{late=resolve})).mockResolvedValueOnce(catalog('新名称'))
  await render(false)
  expect(api).not.toHaveBeenCalled()
  await render(true)
  await render(false)
  expect(api.mock.calls[0][0]?.aborted).toBe(true)
  await render(true)
  await render(true)
  await act(async()=>late(catalog('旧名称')))
  expect(api).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain('新名称 · 1214')
  expect(host.textContent).not.toContain('旧名称')
})
it('刷新失败保留原选择，可手动重试，模型下架提示重选，不偷偷换到第一项',async()=>{
  const key = assistantModelKey()!
  localStorage.setItem(key,'test-b')
  api.mockResolvedValueOnce(catalog('A')).mockRejectedValueOnce(new Error('模拟断线'))
    .mockResolvedValueOnce({...catalog('B'),items:catalog('B').items.slice(0,1)})
  await render(true)
  expect(host.textContent).toContain('Pro')
  await render(false)
  await render(true)
  expect(host.textContent).toContain('已保留原选择')
  await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-label="刷新模型列表"]')!.click())
  expect(host.textContent).toContain('原模型已不可用')
  expect(localStorage.getItem(key)).toBe('test-b')
})
it('换账套隔离个人选择，当前账号改动不写入其他账套',async()=>{
  api.mockResolvedValue(catalog('Flash'))
  localStorage.setItem(assistantModelKey()!,'test-b')
  await render(true)
  expect(host.textContent).toContain('Pro')
  await act(async()=>useCompanyStore.setState({companyId:99}))
  expect(host.textContent).toContain('Flash')
  expect(localStorage.getItem(assistantModelKey()!)).toBeNull()
})
