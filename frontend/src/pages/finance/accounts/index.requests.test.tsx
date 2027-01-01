// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createHash, webcrypto } from 'node:crypto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import client, { setApiClientBaseURL } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import Page from './index'

const originalAdapter = client.defaults.adapter, originalServer = client.defaults.baseURL
const previousLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
const setLocks = (value: object | undefined) => Object.defineProperty(navigator, 'locks', { configurable: true, value })
const server = 'https://fund.fixture.invalid/api'
const accounts = ['甲', '乙'].map((name, i) => ({ id: i + 1, name, currentBalance: 500, openingBalance: 500, type: 2, isActive: true }))
const user = { id: 9, roleId: 1, username: 'fixture', realName: '测试', roleName: '测试', permissions: [] }
const writes: { path: string; key: string; body: Record<string, unknown>; automaticReplay?: false }[] = []
const checks: { path: string; action: string; requestFingerprint: string }[] = []
let host: HTMLElement, root: Root, cache: QueryClient
let check: Record<string, unknown>, reject: number, response: Record<string, unknown> | undefined
let fundRequestVersion: number | undefined
let checkOffline = false
const edits: string[] = []
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
const button = (text: string) => [...(dialog() || host).querySelectorAll('button')].find(el => el.textContent?.trim() === text)!
async function click(text: string, twice = false) {
  expect(button(text), text).toBeTruthy()
  await act(async () => {
    const target = button(text)
    target.click()
    if (twice) target.click()
    await new Promise(resolve => setTimeout(resolve, 10))
  })
}
async function fill(selector: string, value: string) {
  const input = dialog().querySelector<HTMLInputElement>(selector)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function choose(index: number, name: string) {
  const trigger = dialog().querySelectorAll('[role="combobox"]')[index]
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent?.startsWith(name))
  await act(async () => option!.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
async function mount() {
  root = createRoot(host)
  await act(async () => root.render(<QueryClientProvider client={cache}><Page /></QueryClientProvider>))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('crypto', webcrypto)
  setLocks({ request: async (_name: string, _options: LockOptions, run: (lock: object) => unknown) => run({}) })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = vi.fn()
  localStorage.clear()
  writes.length = 0
  checks.length = 0
  edits.length = 0
  fundRequestVersion = 1
  check = { status: 'not_found', fundRequestVersion: 1 }
  checkOffline = false
  response = undefined
  reject = 503
  setApiClientBaseURL(server)
  useAuthStore.getState().login('fixture', null, user)
  client.defaults.adapter = async config => {
    const path = config.url!
    let data: unknown
    if (config.method === 'get' && path === '/finance/accounts') data = { list: accounts, fundRequestVersion }
    else if (config.method === 'put' && path.startsWith('/finance/accounts/')) {
      edits.push(path)
      data = { id: 1 }
    }
    else if (config.method === 'get' && path.startsWith('/system/request-status/')) {
      checks.push({ path, ...config.params })
      if (checkOffline) throw Object.assign(new Error('核对失败'), { config })
      data = check
    } else if (config.method === 'post') {
      writes.push({ path, body: JSON.parse(config.data), key: config.headers.get('X-Request-Key') as string, automaticReplay: config.automaticReplay })
      if (reject) throw Object.assign(new Error('未收到结果'), {
        config, response: { status: reject, data: { success: false, message: '未收到结果', ...response } },
      })
      data = response
    } else throw Error('未预期的请求')
    return { config, headers: {}, status: 200, statusText: 'OK', data: { success: true, data } }
  }
  cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  host = document.body.appendChild(document.createElement('div'))
  await mount()
})
afterEach(async () => {
  await act(async () => root.unmount())
  cache.clear()
  host.remove()
  client.defaults.adapter = originalAdapter
  setApiClientBaseURL(originalServer)
  useAuthStore.getState().logout()
  localStorage.clear()
  if (previousLocks) Object.defineProperty(navigator, 'locks', previousLocks)
  else Reflect.deleteProperty(navigator, 'locks')
  vi.unstubAllGlobals()
})

const amount = 'input[type="number"]'
function payloadOf(write: typeof writes[number]) {
  // 同一地址可能从新版列表切到旧版写服务，外层绝不能满足旧表单的必填字段。
  expect(write.body).toEqual({ fundRequestVersion: 1, payload: expect.any(Object) })
  return write.body.payload as Record<string, unknown>
}
async function account() {
  await click('新建账户')
  await fill('input[id$="-name"]', '合成银行一')
  await fill('input[id$="-account-no"]', '仅测试使用的账号')
  await fill(amount, '500')
}
test('开户超时后快速双击、关窗、刷新、换账号及换地址均不会误发，原键核对后可开新户', async () => {
  await account()
  await click('保存', true)
  expect(writes).toHaveLength(1)
  const { key } = writes[0], body = payloadOf(writes[0])
  expect(body).toMatchObject({ name: '合成银行一', openingBalance: 500 })
  expect(key).toBeTruthy()
  expect(writes[0].automaticReplay).toBe(false)
  expect(JSON.stringify(localStorage)).not.toMatch(/合成银行一|仅测试使用的账号/)
  await click('取消')
  await click('新建账户')
  await click('核对结果')
  const requestFingerprint = createHash('sha256').update(JSON.stringify(body, Object.keys(body).sort())).digest('hex')
  expect(checks[0]).toMatchObject({ path: '/system/request-status/' + key, action: 'finance.account.create', requestFingerprint })
  await act(async () => root.unmount())
  await mount()
  await act(async () => useAuthStore.getState().login('other', null, { ...user, id: 10 }))
  await click('新建账户')
  expect(button('核对结果')).toBeUndefined()
  await act(async () => { useAuthStore.getState().login('fixture', null, user); setApiClientBaseURL(server + '-other') })
  await click('新建账户')
  expect(button('核对结果')).toBeUndefined()
  await act(async () => setApiClientBaseURL(server))
  await click('新建账户')
  check = { status: 'success', resourceType: 'finance_account', resourceId: 12, data: { id: 12, code: 'ACC-12', requestFingerprint: '0'.repeat(64) } }
  await click('核对结果')
  expect(dialog()).toBeTruthy()
  check.data = { id: 12, code: 'ACC-12', requestFingerprint }
  await click('核对结果')
  expect(dialog()).toBeNull()
  expect(writes).toHaveLength(1)
  await account()
  await click('保存')
  expect(writes[1].key).not.toBe(key)
})

test.each([
  ['内部互转', ['转出账户', '转入账户', '互转金额', '发生日期', '备注']],
  ['其他收支', ['资金账户', '收支方向', '收支分类', '金额', '发生日期', '对方单位/说明', '备注']],
] as const)('%s 现有字段标签都指向当前弹窗内的表单控件', async (open, fields) => {
  await click(open)
  const labels = [...dialog().querySelectorAll('label')]
  for (const name of fields) {
    const label = labels.find(item => item.textContent?.replace(/\s*\*$/, '') === name)
    expect(label?.control, name).toBeTruthy()
    expect(dialog().contains(label!.control), name).toBe(true)
  }
})

test.each([
  ['内部互转', '确认互转', 'finance.transfer.create', '/finance/transfers'],
  ['其他收支', '确认登记', 'finance.other.create', '/finance/other-transactions'],
])('%s 响应丢失后修改金额、旧端查无记录及撤权不另发，原值可同键重试', async (open, submit, action, path) => {
  await click(open)
  await choose(0, '甲')
  if (open === '内部互转') await choose(1, '乙')
  else {
    const input = 'input[placeholder*="税务局"]'
    expect(dialog().querySelector<HTMLInputElement>(input)!.maxLength).toBe(100)
    await fill(input, '合成单位')
  }
  await fill(amount, '100')
  await click(submit, true)
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({ path, automaticReplay: false, key: expect.any(String) })
  const body = payloadOf(writes[0])
  if (open === '其他收支') expect(body).toMatchObject({ accountId: 1, amount: 100, partyName: '合成单位' })
  else expect(body).toMatchObject({ fromAccountId: 1, toAccountId: 2, amount: 100 })
  await click('取消')
  await click(open)
  await fill(amount, '101')
  await click('按原内容重试')
  expect(writes).toHaveLength(1)
  await fill(amount, '100')
  check = { status: 'not_found' }
  await click('按原内容重试')
  expect(writes).toHaveLength(1)
  check = { status: 'not_found', fundRequestVersion: 1 }
  reject = 403
  await click('按原内容重试')
  expect(writes[1]).toEqual(writes[0])
  expect(checks.at(-1)).toMatchObject({ action, path: '/system/request-status/' + writes[0].key })
  check = { status: 'pending' }
  await click('按原内容重试')
  expect(writes).toHaveLength(2)
  check = { status: 'failed', fundRequestVersion: 1, message: '原操作未执行' }
  await click('核对结果')
  await click(submit)
  expect(writes[2].key).not.toBe(writes[0].key)
})

test('新版列表加载后切到旧服务，旧服务不能开户，切回新版重试沿用原键', async () => {
  await account()
  fundRequestVersion = undefined
  await click('保存')
  expect(writes).toHaveLength(1)
  const received = writes[0].body
  expect('name' in received || 'type' in received).toBe(false)
  fundRequestVersion = 1
  await click('按原内容重试')
  expect(writes[1]).toEqual(writes[0])
  expect(payloadOf(writes[1]).openingBalance).toBe(500)
})

async function confirmedElsewhere() {
  const key = Object.keys(localStorage).find(k => k.startsWith('flowcube-fund-v1:'))!
  const oldValue = localStorage.getItem(key)
  expect(oldValue).toBeTruthy()
  await act(async () => {
    localStorage.removeItem(key)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: null }))
  })
}

test.each([
  ['新建账户', '保存'], ['内部互转', '确认互转'], ['其他收支', '确认登记'],
])('%s 在另一窗口确认后失效原表单，新操作不能沿用上笔金额', async (open, submit) => {
  if (open === '新建账户') await account()
  else {
    await click(open)
    await choose(0, '甲')
    if (open === '内部互转') await choose(1, '乙')
    await fill(amount, '500')
  }
  await click(submit)
  expect(button('按原内容重试')).toBeTruthy()
  await confirmedElsewhere()
  expect(dialog()).toBeNull()
  await click(open)
  expect(dialog().querySelector<HTMLInputElement>(amount)!.value).not.toBe('500')
  expect(button(submit).disabled).toBe(true)
  expect(writes).toHaveLength(1)
})

async function receiveExternalRequestAfterOpening() {
  // 从首个窗口取得真实的请求标识和摘要，在第二个窗口开窗后才投递。
  await account()
  await click('保存')
  const key = Object.keys(localStorage).find(k => k.startsWith('flowcube-fund-v1:'))!
  const newValue = localStorage.getItem(key)!
  await act(async () => root.unmount())
  localStorage.removeItem(key)
  await mount()
  await account()
  expect(button('保存').disabled).toBe(false)
  await act(async () => {
    localStorage.setItem(key, newValue)
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
  })
}

test.each(['核对结果', '按原内容重试'])('开窗后收到的原请求仍被另一窗口占用，点击%s后外部确认会关闭旧表单', async action => {
  await receiveExternalRequestAfterOpening()
  setLocks({ request: async (_name: string, _options: LockOptions, run: (lock: null) => unknown) => run(null) })
  await click(action)
  expect(dialog().textContent).toContain('另一窗口正在处理')
  expect(checks).toHaveLength(0)
  expect(writes).toHaveLength(1)
  await confirmedElsewhere()
  expect(dialog()).toBeNull()
  await click('新建账户')
  expect(button('保存').disabled).toBe(true)
})

test.each(['仅核对', '重试前核对', '重试写入'])('先开窗再收到外部请求键，%s时失联，外部核对后旧表单失效', async phase => {
  await receiveExternalRequestAfterOpening()
  checkOffline = phase !== '重试写入'
  await click(phase === '仅核对' ? '核对结果' : '按原内容重试')
  expect(checks[0].path).toBe('/system/request-status/' + writes[0].key)
  if (checkOffline) expect(writes).toHaveLength(1)
  else expect(writes[1]).toEqual(writes[0])
  expect(button('按原内容重试')).toBeTruthy()
  await confirmedElsewhere()
  expect(dialog()).toBeNull()
  await click('新建账户')
  expect(button('保存').disabled).toBe(true)
})

test('另一窗口确认开户不会清除本窗口的账户编辑', async () => {
  await account()
  await click('保存')
  await click('取消')
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="更多操作 甲"]')!.click())
  const edit = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === '编辑')!
  await act(async () => edit.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await fill('input[id$="-name"]', '资料修改中')
  await confirmedElsewhere()
  expect(dialog().querySelector<HTMLInputElement>('input[id$="-name"]')!.value).toBe('资料修改中')
  await click('保存修改')
  expect(edits).toEqual(['/finance/accounts/1'])
})

test('缺少跨窗口锁时不发送开户、互转、收支，也不创建待确认记录', async () => {
  setLocks(undefined)
  await account()
  await click('保存')
  expect(dialog().textContent).toContain('不能安全协调多个窗口')
  await click('取消')
  for (const [open, submit] of [['内部互转', '确认互转'], ['其他收支', '确认登记']]) {
    await click(open)
    await choose(0, '甲')
    if (open === '内部互转') await choose(1, '乙')
    await fill(amount, '100')
    await click(submit)
    expect(dialog().textContent).toContain('不能安全协调多个窗口')
    await click('取消')
  }
  expect(writes).toHaveLength(0)
  expect(Object.keys(localStorage).some(k => k.startsWith('flowcube-fund-v1:'))).toBe(false)
})

test('待确认时缺锁不能重试写入，仍可核对成功回执', async () => {
  await account()
  await click('保存')
  const slot = Object.keys(localStorage).find(k => k.startsWith('flowcube-fund-v1:'))!
  const { fingerprint } = JSON.parse(localStorage.getItem(slot)!)
  setLocks(undefined)
  await click('按原内容重试')
  expect(writes).toHaveLength(1)
  check = { status: 'success', resourceType: 'finance_account', resourceId: 22, data: { id: 22, code: 'ACC-22', requestFingerprint: fingerprint } }
  await click('核对结果')
  expect(dialog()).toBeNull()
  expect(localStorage.getItem(slot)).toBeNull()
})

test('另一个窗口持锁时不排队补发，也不替换原操作', async () => {
  await account()
  const request = vi.fn(async (_name: string, _options: LockOptions, run: (lock: null) => unknown) => run(null))
  setLocks({ request })
  await click('保存')
  expect(request).toHaveBeenCalledWith(expect.stringContaining('finance.account.create'), { ifAvailable: true }, expect.any(Function))
  expect(dialog().textContent).toContain('另一窗口正在处理')
  expect(writes).toHaveLength(0)
  expect(Object.keys(localStorage).some(k => k.startsWith('flowcube-fund-v1:'))).toBe(false)
})

test('超过分位或金额范围不发送，明确输入拒绝允许改正', async () => {
  await account()
  for (const value of ['1000000000000', '-1000000000000', '1.001']) {
    await fill(amount, value)
    await click('保存')
  }
  expect(writes).toHaveLength(0)
  reject = 400
  response = { code: 'VALIDATION_ERROR' }
  await fill(amount, '0.01')
  await click('保存')
  await fill(amount, '1.01')
  await click('保存')
  expect(writes[0].key).not.toBe(writes[1].key)
})

test('刷新后恢复原输入可原键重试，到期后只能核对，缺失原键的记录不能当作新申请', async () => {
  await account()
  await click('保存')
  await act(async () => root.unmount())
  await mount()
  await account()
  await click('按原内容重试')
  expect(writes).toHaveLength(2)
  expect(writes[1]).toEqual(writes[0])
  const slot = Object.keys(localStorage).find(k => k.startsWith('flowcube-fund-v1:'))!
  const record = JSON.parse(localStorage.getItem(slot)!)
  await act(async () => {
    localStorage.setItem(slot, JSON.stringify({ ...record, createdAt: Date.now() - 7 * 86400000 }))
    window.dispatchEvent(new StorageEvent('storage', { key: slot }))
  })
  await click('按原内容重试')
  expect(writes).toHaveLength(2)
  expect(dialog().textContent).toContain('安全重试时限')
  await act(async () => {
    localStorage.setItem(slot, JSON.stringify({ ...record, requestKey: undefined }))
    window.dispatchEvent(new StorageEvent('storage', { key: slot }))
  })
  expect(dialog().textContent).toContain('无法读取原操作')
  expect(button('保存').disabled).toBe(true)
})

test('手输无效日期不会按上一次业务日入账', async () => {
  await click('其他收支')
  await choose(0, '甲')
  await fill(amount, '10.01')
  await fill('input[placeholder="yyyy-mm-dd"]', '2026-11-31')
  await click('确认登记')
  expect(writes).toHaveLength(0)
  expect(dialog().textContent).toContain('请输入有效日期')
})

test('未声明支持回执的旧服务只允许浏览与编辑，升级后首次提交仍可用', async () => {
  fundRequestVersion = undefined
  cache.setDefaultOptions({ queries: { staleTime: Infinity } })
  await act(async () => setApiClientBaseURL(server + '-legacy'))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  await account()
  expect(button('保存').disabled).toBe(true)
  expect(dialog().textContent).toContain('请刷新账户列表或升级系统后再试')
  await click('取消')
  for (const [open, submit] of [['内部互转', '确认互转'], ['其他收支', '确认登记']]) {
    await click(open)
    await choose(0, '甲')
    if (open === '内部互转') await choose(1, '乙')
    await fill(amount, '100')
    expect(button(submit).disabled).toBe(true)
    await click('取消')
  }
  expect(writes).toHaveLength(0)
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="更多操作 甲"]')!.click())
  const edit = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === '编辑')!
  await act(async () => edit.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await click('保存修改')
  expect(edits).toEqual(['/finance/accounts/1'])
  fundRequestVersion = 1
  await act(async () => { await cache.invalidateQueries({ queryKey: ['finance-accounts'] }) })
  await account()
  await click('保存')
  expect(writes).toHaveLength(1)
  expect(writes[0].key).toBeTruthy()
})
