// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiClientError } from '@/api/client'
import { toast } from '@/lib/toast'
import BaseCrudPage from './BaseCrudPage'

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let queryClient: QueryClient

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  vi.mocked(toast.error).mockClear()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  queryClient.clear()
})

test('提交中取消和关闭不能丢弃原表单或打开另一个草稿', async () => {
  let resolve!: () => void
  const saved = new Promise<void>(r => { resolve = r })
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}>
      <BaseCrudPage description="核对资料并维护记录。" title="供应商管理" columns={[]} queryKey={['pending-draft']} listQuery={async () => []}
        deleteApi={async () => null} deleteMessage="删除供应商" renderForm={() => <input aria-label="供应商名称" defaultValue="保留原输入" />}
        submitForm={() => saved} />
    </QueryClientProvider>,
  ))
  const button = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent === name)!
  await act(async () => button('新增供应商').click())
  await act(async () => button('保存').click())
  await act(async () => { await new Promise(r => setTimeout(r, 25)) })
  expect(button('取消').disabled).toBe(true)
  await act(async () => button('关闭').click())
  expect(document.querySelector('input[aria-label="供应商名称"]')).not.toBeNull()
  expect((document.querySelector('input[aria-label="供应商名称"]') as HTMLInputElement).value).toBe('保留原输入')
  await act(async () => resolve())
  expect(document.querySelector('input[aria-label="供应商名称"]')).toBeNull()
})

test('读取失败时不把记录总数显示为零', async () => {
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}>
      <BaseCrudPage description="核对资料并维护记录。" title="供应商管理" columns={[]} queryKey={['failed-count']} listQuery={async () => { throw Error('网络不可用') }}
        deleteApi={async () => null} deleteMessage="删除供应商" renderForm={() => null} submitForm={async () => null} />
    </QueryClientProvider>,
  ))
  await act(async () => { await new Promise(r => setTimeout(r, 25)) })
  expect(document.body.textContent).toContain('供应商管理加载失败')
  expect(document.body.textContent).not.toContain('共 0')
})

test.each([
  { message: '供应商名称已存在，请勿重复', error: new ApiClientError({ message: '供应商名称已存在，请勿重复', status: 400, response: { success: false, message: '供应商名称已存在，请勿重复' } }) },
  { message: '请输入正确的手机号', error: { response: { data: { message: '请输入正确的手机号' } } } },
])('保存失败只提示一次明确原因：$message', async ({ message, error }) => {
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}>
      <BaseCrudPage description="核对资料并维护记录。"
        title="供应商管理"
        columns={[]}
        queryKey={['supplier-feedback-test']}
        listQuery={async () => ({ list: [] })}
        deleteApi={async () => null}
        deleteMessage="删除供应商"
        renderForm={() => <div>测试表单</div>}
        submitForm={async () => { throw error }}
      />
    </QueryClientProvider>,
  ))
  await act(async () => {
    [...document.querySelectorAll('button')].find(button => button.textContent?.includes('新增供应商'))!.click()
  })
  await act(async () => {
    [...document.querySelectorAll('button')].find(button => button.textContent === '保存')!.click()
  })
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(message)
})


test.each([
  { error: new ApiClientError({ status: 409, message: '供应商已被应付账款引用，禁止删除，请改为停用' }), expected: '供应商已被应付账款引用，禁止删除，请改为停用' },
  { error: { response: { data: { message: '已被其他单据引用' } } }, expected: '已被其他单据引用' },
  { error: {}, expected: '删除失败' },
])('删除未成功保留原确认框并显示具体原因 $expected', async ({ error, expected }) => {
  const remove = vi.fn<(id: number) => Promise<never>>().mockRejectedValue(error)
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}>
      <BaseCrudPage title="供应商管理" description="维护供应商。" canEdit={false}
        columns={[]} queryKey={['delete-feedback']} listQuery={async () => [{ id: 7, code: 'SUP07', name: '合成往来' }]}
        deleteApi={remove} deleteMessage="删除供应商" renderForm={() => null} submitForm={async () => null} />
    </QueryClientProvider>,
  ))
  const find = (name: string) => [...document.querySelectorAll('button')].find(button => button.textContent === name)
  for (let i = 0; i < 50 && !find('删除'); i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  }
  await act(async () => { find('删除')!.click() })
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('SUP07 · 合成往来')
  await act(async () => { find('确认删除')!.click() })
  expect(remove).toHaveBeenCalledExactlyOnceWith(7)
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(expected)
  expect(find('取消')).toBeDefined()
})

test('仅有条码的档案删除前核对原条码，取消不发删除请求', async () => {
  const remove = vi.fn()
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}>
      <BaseCrudPage title="散件盒管理" description="维护散件盒。" canEdit={false} columns={[]}
        queryKey={['box-delete']} listQuery={async () => [{ id: 1, barcode: 'B001234' }]}
        deleteApi={remove} deleteMessage="确认删除该散件盒？" renderForm={() => null} submitForm={async () => null} />
    </QueryClientProvider>,
  ))
  const find = (name: string) => [...document.querySelectorAll('button')].find(button => button.textContent === name)
  for (let i = 0; i < 50 && !find('删除'); i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  }
  await act(async () => { find('删除')!.click() })
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('B001234')
  await act(async () => { find('取消')!.click() })
  expect(remove).not.toHaveBeenCalled()
})

test('页头只有一处小字，有业务提示时替代用途说明，无提示时使用用途说明', async () => {
  const render = (notice?: string) => <QueryClientProvider client={queryClient}>
    <BaseCrudPage title="货架管理" description="维护货架资料与位置。" notice={notice}
      columns={[]} queryKey={['single-caption']} listQuery={async () => []}
      deleteApi={async () => null} deleteMessage="删除货架" renderForm={() => null} submitForm={async () => null} />
  </QueryClientProvider>
  await act(async () => root.render(render('货架唯一条码（H）与标签打印')))
  expect(host.querySelectorAll('.desktop-page-description')).toHaveLength(1)
  expect(host.querySelector('.desktop-page-description')?.textContent).toBe('货架唯一条码（H）与标签打印。')
  expect(host.textContent).not.toContain('维护货架资料与位置。')
  expect(host.querySelector('.desktop-page-business-notice')).toBeNull()
  await act(async () => root.render(render()))
  expect(host.querySelector('.desktop-page-description')?.textContent).toBe('维护货架资料与位置。')
  expect(host.textContent).not.toContain('货架唯一条码')
})
