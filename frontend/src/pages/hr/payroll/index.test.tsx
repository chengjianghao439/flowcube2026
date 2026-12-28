// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import HrPayrollPage from './index'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { todayYmd } from '@/lib/dateTime'
import { PERMISSIONS } from '@/lib/permission-codes'
import * as hrApi from '@/api/hr'
import { getActiveAccountsApi, type FinanceAccount } from '@/api/finance'
import { money } from '@/lib/format'

vi.mock('@/api/finance', () => ({
  getActiveAccountsApi: vi.fn(async () => [{ id: 91, name: '合成发薪户', currentBalance: 90000 }]),
}))

vi.mock('@/api/hr', () => ({
  getHrEmployeesApi: vi.fn(),
  createHrEmployeeApi: vi.fn(),
  updateHrEmployeeApi: vi.fn(),
  getHrSocialRatesApi: vi.fn(),
  upsertHrSocialRateApi: vi.fn(),
  getHrPayrollsApi: vi.fn(),
  createHrPayrollApi: vi.fn(),
  getHrPayrollDetailApi: vi.fn(),
  updateHrPayrollLineApi: vi.fn(),
  batchUpdateHrPayrollLinesApi: vi.fn(),
  calculateHrPayrollApi: vi.fn(),
  accrueHrPayrollApi: vi.fn(),
  payHrPayrollApi: vi.fn(),
}))

describe('HrPayrollPage', () => {
  let host: HTMLDivElement
  let root: Root
  let qc: QueryClient

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    vi.clearAllMocks()
    vi.mocked(hrApi.getHrPayrollDetailApi).mockReset()
    vi.mocked(hrApi.getHrSocialRatesApi).mockReset()
    vi.mocked(hrApi.upsertHrSocialRateApi).mockReset()
    vi.mocked(hrApi.batchUpdateHrPayrollLinesApi).mockReset()
    useAuthStore.getState().login('test', null, {
      id: 1,
      username: 'finance',
      realName: '财务',
      roleId: 5,
      roleName: '财务',
      permissions: [PERMISSIONS.HR_PAYROLL_VIEW, PERMISSIONS.HR_PAYROLL_MANAGE],
    })
    vi.mocked(hrApi.getHrEmployeesApi).mockResolvedValue({
      list: [{ id: 1, empNo: 'E001', name: '张三', idCardNo: null, departmentId: 1, departmentName: '仓储部', status: 1, isActive: true, hireDate: '2026-01-01' }],
      pagination: { page: 1, pageSize: 100, total: 1 },
    })
    vi.mocked(hrApi.getHrPayrollsApi).mockResolvedValue({
      list: [{ id: 10, payrollNo: 'PAY-202611', period: '202611', status: 1, empCount: 1, totalGross: 8000, totalSocialCompany: 1200, totalTax: 200, totalNet: 7200, createdAt: '2026-11-01' }],
      pagination: { page: 1, pageSize: 50, total: 1 },
    })
    vi.mocked(hrApi.getHrPayrollDetailApi).mockResolvedValue({
      id: 10,
      payrollNo: 'PAY-202611',
      period: '202611',
      status: 1,
      empCount: 1,
      totalGross: 8000,
      totalSocialCompany: 1200,
      totalTax: 200,
      totalNet: 7200,
      createdAt: '2026-11-01',
      lines: [{ id: 101, employeeId: 1, empNo: 'E001', employeeName: '张三', grossEntered: true, gross: 8000, socialCompany: 1200, socialPersonal: 600, tax: 200, net: 7200 }],
    })
    vi.mocked(hrApi.calculateHrPayrollApi).mockResolvedValue({ id: 10 })
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    qc.clear()
    host.remove()
    useAuthStore.getState().logout()
  })

  const mount = async () => {
    await act(async () => root.render(<QueryClientProvider client={qc}><HrPayrollPage /></QueryClientProvider>))
    await settle()
  }
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  const findButton = (text: string) => [...document.body.querySelectorAll('button')].find(b => b.textContent?.trim() === text)
  async function click(button?: HTMLButtonElement) {
    expect(button).toBeTruthy()
    await act(async () => button!.click())
    await settle()
  }
  const openPayroll = async () => {
    await mount()
    await click([...host.querySelectorAll('button')].find(b => b.textContent?.includes('PAY-202611')))
  }
  async function fill(input: HTMLInputElement, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const grossInput = () => host.querySelector<HTMLInputElement>('input[aria-label="张三应发工资"]')!
  const payrollPermissions = [PERMISSIONS.HR_PAYROLL_VIEW, PERMISSIONS.HR_PAYROLL_MANAGE]
  const setAccountAccess = (allowed: boolean) => useAuthStore.getState().updateUser({
    permissions: allowed ? [...payrollPermissions, PERMISSIONS.FINANCE_ACCOUNT_VIEW] : payrollPermissions,
  })
  const account = (currentBalance: number): FinanceAccount => ({
    id: 91, name: '合成发薪户', currentBalance, code: 'A91', type: 1, typeName: '现金',
    openingBalance: 950, isActive: true, sortOrder: 1, createdAt: '2026-01-01',
  })
  const payButton = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent?.trim() === '确认发放')
  const selectPayAccount = async (balance: number) => {
    const trigger = document.querySelector('#hr-payroll-pay-acct')!
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    const option = document.querySelector<HTMLElement>('[role="option"]')
    expect(option?.textContent).toContain(money(balance))
    await act(async () => option!.click())
    await settle()
  }
  const field = (label: string) => [...document.body.querySelectorAll('label')].find(el => el.textContent?.includes(label))!.querySelector('input')!
  const rateValues = {
    year: todayYmd().slice(0, 4), socialCompanyRate: 0.235, socialPersonalRate: 0.04,
    fundCompanyRate: 0.036, fundPersonalRate: 0.031, baseMin: 3200, baseMax: 28500,
  }
  const rates = { ...rateValues, companyId: 1, revision: 'a'.repeat(64) }

  it('按适用年度回填已保存的费率和基数，切换年份只提交目标年度', async () => {
    const values = { ...rateValues, year: String(Number(rates.year) + 1), socialPersonalRate: 0.0625 }
    const next = { ...values, companyId: 1, revision: 'b'.repeat(64) }
    vi.mocked(hrApi.getHrSocialRatesApi).mockImplementation(async year => year === next.year ? next : rates)
    vi.mocked(hrApi.upsertHrSocialRateApi).mockResolvedValue(next)
    await mount()
    await click(findButton('社保比例'))
    expect(hrApi.getHrSocialRatesApi).toHaveBeenCalledWith(rates.year)
    expect(field('个人社保总比例').value).toBe('0.04')
    expect(field('基数下限').value).toBe('3200')
    await fill(field('适用年度'), next.year)
    await settle()
    expect(hrApi.getHrSocialRatesApi).toHaveBeenCalledWith(next.year)
    expect(field('个人社保总比例').value).toBe('0.0625')
    await fill(field('单位社保总比例'), '')
    expect(findButton('保存比例')?.disabled).toBe(true)
    await fill(field('单位社保总比例'), '0.235')
    await click(findButton('保存比例'))
    expect(hrApi.upsertHrSocialRateApi).toHaveBeenCalledWith({ values, expectedRevision: next.revision })
  })

  it('已在编辑时后台重取保留全部原值和输入，主动重新读取后才用最新版本', async () => {
    const fresh = { ...rates, baseMin: 5500, revision: 'c'.repeat(64) }
    vi.mocked(hrApi.getHrSocialRatesApi).mockResolvedValueOnce(rates).mockResolvedValue(fresh)
    vi.mocked(hrApi.upsertHrSocialRateApi).mockResolvedValue({ ...fresh, baseMax: 30000, revision: 'd'.repeat(64) })
    await mount()
    await click(findButton('社保比例'))
    await fill(field('基数上限'), '29999')
    await act(async () => { await qc.invalidateQueries({ queryKey: ['hr-social-rates'] }) })
    await settle()
    expect(field('基数下限').value).toBe('3200')
    expect(field('基数上限').value).toBe('29999')
    expect(findButton('保存比例')?.disabled).toBe(true)
    expect(document.body.textContent).toContain('重新读取会放弃本次输入')
    expect(hrApi.upsertHrSocialRateApi).not.toHaveBeenCalled()
    await click(findButton('重新读取'))
    expect(field('基数下限').value).toBe('5500')
    expect(field('基数上限').value).toBe('28500')
    await fill(field('基数上限'), '30000')
    await click(findButton('保存比例'))
    expect(hrApi.upsertHrSocialRateApi).toHaveBeenCalledWith({
      values: { ...rateValues, baseMin: 5500, baseMax: 30000 }, expectedRevision: fresh.revision,
    })
  })

  it('保存时发现版本冲突，保留输入，重读成功前禁止重发', async () => {
    vi.mocked(hrApi.getHrSocialRatesApi).mockResolvedValueOnce(rates).mockRejectedValueOnce(new Error('合成读回异常'))
      .mockResolvedValue({ ...rates, baseMin: 5500, revision: 'f'.repeat(64) })
    vi.mocked(hrApi.upsertHrSocialRateApi).mockRejectedValueOnce(
      Object.assign(new Error('请重新读取后核对'), { status: 409, code: 'HR_RATE_REVISION_CONFLICT' }))
    await mount()
    await click(findButton('社保比例'))
    await fill(field('个人社保总比例'), '0.05')
    await click(findButton('保存比例'))
    expect(field('个人社保总比例').value).toBe('0.05')
    expect(findButton('保存比例')?.disabled).toBe(true)
    await click(findButton('重新读取'))
    expect(field('个人社保总比例').value).toBe('0.05')
    expect(findButton('保存比例')?.disabled).toBe(true)
    expect(hrApi.upsertHrSocialRateApi).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('未能读取最新配置，已保留本次输入')
    await click(findButton('重新读取'))
    expect(field('个人社保总比例').value).toBe('0.04')
    expect(field('基数下限').value).toBe('5500')
    expect(findButton('保存比例')?.disabled).toBe(false)
  })

  it.each([
    [{ ...rates, revision: undefined }, '请更新'],
    [{ ...rates, companyId: 2 }, '账套不符'],
    [{ ...rates, year: '2020' }, '年度'],
  ] as const)('费率响应缺少版本或不属于本次查询时阻止提交 %#', async (response, message) => {
    vi.mocked(hrApi.getHrSocialRatesApi).mockResolvedValue(response)
    await mount()
    await click(findButton('社保比例'))
    expect(findButton('保存比例')?.disabled).toBe(true)
    expect(document.body.textContent).toContain(message)
    expect(hrApi.upsertHrSocialRateApi).not.toHaveBeenCalled()
  })

  it('大额基数从库内十进制原文回填，仅修改比例时不能让其他字段相差一分', async () => {
    const baseMinText = '70368744177664.01'
    const baseMaxText = '99999999999999.99'
    const original = { ...rates, baseMinText, baseMaxText, baseMin: Number(baseMinText), baseMax: Number(baseMaxText) }
    vi.mocked(hrApi.getHrSocialRatesApi).mockResolvedValue(original)
    vi.mocked(hrApi.upsertHrSocialRateApi).mockResolvedValue({ ...original, socialCompanyRate: 0.2312, revision: 'e'.repeat(64) })
    await mount()
    await click(findButton('社保比例'))
    expect(field('基数下限').value).toBe(baseMinText)
    expect(field('基数上限').value).toBe(baseMaxText)
    await fill(field('单位社保总比例'), '0.2312')
    await click(findButton('保存比例'))
    expect(hrApi.upsertHrSocialRateApi).toHaveBeenCalledWith({
      values: { ...rateValues, socialCompanyRate: 0.2312, baseMin: baseMinText, baseMax: baseMaxText }, expectedRevision: rates.revision,
    })
  })

  it('基数按十进制校验到分，允许合法科学计数和前后零，禁止静默截位', async () => {
    vi.mocked(hrApi.getHrSocialRatesApi).mockResolvedValue(rates)
    vi.mocked(hrApi.upsertHrSocialRateApi).mockResolvedValue(rates)
    await mount()
    await click(findButton('社保比例'))
    for (const value of ['0.001', '1.000000001', '1e-9', '100000000000000', '99999999999999.991', '-0.01']) {
      await fill(field('基数上限'), value)
      expect(findButton('保存比例')?.disabled, value).toBe(true)
    }
    for (const value of ['1073741824.09', '1e-2', '1e2', '003200.000', '.5']) {
      await fill(field('基数上限'), value)
      expect(findButton('保存比例')?.disabled, value).toBe(false)
    }
    await fill(field('基数下限'), '1073741824.09')
    await fill(field('基数上限'), '90071992547409.91')
    await click(findButton('保存比例'))
    expect(hrApi.upsertHrSocialRateApi).toHaveBeenCalledWith({
      values: { ...rateValues, baseMin: 1073741824.09, baseMax: '90071992547409.91' }, expectedRevision: rates.revision,
    })
  })

  it('断网时保留编辑内容并暂停费率保存，恢复后先核对当前年度', async () => {
    const online = onlineManager.isOnline()
    vi.mocked(hrApi.getHrSocialRatesApi).mockResolvedValueOnce(rates)
      .mockResolvedValue({ ...rates, baseMin: 4800, revision: 'e'.repeat(64) })
    try {
      await mount()
      await click(findButton('社保比例'))
      await fill(field('基数上限'), '29999')
      await act(async () => onlineManager.setOnline(false))
      expect(findButton('保存比例')?.disabled).toBe(true)
      expect(document.body.textContent).toContain('恢复连接')
      await act(async () => onlineManager.setOnline(true))
      await settle()
      expect(field('基数下限').value).toBe('3200')
      expect(field('基数上限').value).toBe('29999')
      expect(findButton('保存比例')?.disabled).toBe(true)
      expect(findButton('重新读取')).toBeTruthy()
      expect(hrApi.upsertHrSocialRateApi).not.toHaveBeenCalled()
    } finally {
      await act(async () => onlineManager.setOnline(online))
    }
  })

  it('费率加载失败不能用默认值覆盖原配置，切账套关闭原弹窗', async () => {
    vi.mocked(hrApi.getHrSocialRatesApi).mockRejectedValueOnce(new Error('合成查询异常'))
    await mount()
    await click(findButton('社保比例'))
    expect(findButton('保存比例')?.disabled).toBe(true)
    expect(document.body.textContent).toContain('比例加载失败')
    const initial = useCompanyStore.getState().companyId
    try {
      await act(async () => useCompanyStore.setState({ companyId: initial + 1 }))
      await settle()
      expect(findButton('保存比例')).toBeUndefined()
      expect(hrApi.upsertHrSocialRateApi).not.toHaveBeenCalled()
    } finally {
      await act(async () => useCompanyStore.setState({ companyId: initial }))
    }
  })

  it('已录入未保存时不锁定旧应发，核算成功后刷新本账套详情与发放入口', async () => {
    const get = vi.mocked(hrApi.getHrPayrollDetailApi)
    const current = await get(10)
    get.mockClear().mockResolvedValueOnce(current).mockResolvedValueOnce({
      ...current, lines: [{ ...current.lines[0], gross: 9600 }],
    }).mockResolvedValue({ ...current, status: 2 })
    vi.mocked(hrApi.batchUpdateHrPayrollLinesApi).mockResolvedValue({ payrollId: 10, updated: 1 })
    await openPayroll()
    await fill(grossInput(), '9600')
    await click(findButton('核算个税'))
    expect(findButton('确认核算')).toBeUndefined()
    expect(hrApi.calculateHrPayrollApi).not.toHaveBeenCalled()
    await click(findButton('批量保存'))
    expect(hrApi.batchUpdateHrPayrollLinesApi).toHaveBeenCalledWith(10, [{ lineId: 101, gross: 9600 }])
    expect(get).toHaveBeenCalledTimes(2)
    expect(grossInput().value).toBe('9600')
    await click(findButton('核算个税'))
    await click(findButton('确认核算'))
    expect(get).toHaveBeenCalledTimes(3)
    expect(findButton('确认发放')).toBeTruthy()
    expect(findButton('核算个税')).toBeUndefined()
  })

  it('部分成功回执和失败都保留草稿，单行显式零保存成功才清除', async () => {
    vi.mocked(hrApi.batchUpdateHrPayrollLinesApi)
      .mockResolvedValueOnce({ payrollId: 10, updated: 0 })
      .mockRejectedValueOnce(new Error('合成保存失败'))
    await openPayroll()
    await fill(grossInput(), '0')
    for (let i = 0; i < 2; i++) {
      await click(findButton('批量保存'))
      expect(grossInput().value).toBe('0')
      expect(findButton('核算个税')?.disabled).toBe(true)
      expect(findButton('批量保存')).toBeTruthy()
    }
    vi.mocked(hrApi.updateHrPayrollLineApi).mockResolvedValue({ payrollId: 10, id: 101, gross: 0 })
    await click(findButton('保存'))
    expect(hrApi.updateHrPayrollLineApi).toHaveBeenCalledWith(10, 101, 0, expect.any(String))
    expect(findButton('批量保存')).toBeUndefined()
  })

  it('重选正在编辑的工资单不会丢失草稿，空值不自动转成零', async () => {
    await openPayroll()
    await fill(grossInput(), '')
    await click([...host.querySelectorAll('button')].find(b => b.textContent?.includes('PAY-202611')))
    expect(grossInput().value).toBe('')
    expect(findButton('批量保存')?.disabled).toBe(true)
    expect(findButton('核算个税')?.disabled).toBe(true)
    expect(hrApi.batchUpdateHrPayrollLinesApi).not.toHaveBeenCalled()
  })

  it('编辑员工时原工号只读，新增员工仍可录入工号', async () => {
    await mount()
    await click(findButton('编辑'))
    const number = () => document.querySelector<HTMLInputElement>('#hr-emp-no')!
    expect(number().value).toBe('E001')
    expect(number().readOnly).toBe(true)
    await click(findButton('取消'))
    await click(findButton('新增员工'))
    expect(number().readOnly).toBe(false)
  })

  it('保存进行中锁定编辑和核算，回执失败后保留本单输入', async () => {
    let rejectSave!: (reason: Error) => void
    vi.mocked(hrApi.batchUpdateHrPayrollLinesApi).mockImplementationOnce(() => new Promise((_, reject) => { rejectSave = reject }))
    await openPayroll()
    await fill(grossInput(), '3250.36')
    await click(findButton('批量保存'))
    expect(grossInput().disabled).toBe(true)
    expect(findButton('核算个税')?.disabled).toBe(true)
    await act(async () => rejectSave(new Error('合成写入失败')))
    await settle()
    expect(grossInput().disabled).toBe(false)
    expect(grossInput().value).toBe('3250.36')
  })

  it('发放响应丢失后按原单刷新，服务端已发放不保留再次提交入口', async () => {
    setAccountAccess(true)
    const get = vi.mocked(hrApi.getHrPayrollDetailApi)
    const current = await get(10)
    get.mockClear().mockResolvedValueOnce({ ...current, status: 2 }).mockResolvedValue({ ...current, status: 3 })
    vi.mocked(hrApi.payHrPayrollApi).mockRejectedValueOnce(Object.assign(new Error('合成断线'), { code: 'NETWORK_ERROR' }))
    const previous = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    try {
      await openPayroll()
      await click(findButton('确认发放'))
      const trigger = document.querySelector('#hr-payroll-pay-acct')!
      await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
      const option = document.querySelector<HTMLElement>('[role="option"]')
      expect(option?.textContent).toContain('合成发薪户')
      await act(async () => option!.click())
      await settle()
      const submit = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent?.trim() === '确认发放')
      await click(submit)
      expect(hrApi.payHrPayrollApi).toHaveBeenCalledOnce()
      expect(hrApi.payHrPayrollApi).toHaveBeenCalledWith(10, { accountId: 91, paidDate: todayYmd() }, expect.any(String))
      expect(get).toHaveBeenCalledTimes(2)
      expect(findButton('确认发放')).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
      Element.prototype.scrollIntoView = previous
    }
  })

  it.each(['成功', '回包丢失'])('发薪%s后下次发放看到扣款后的余额，后台更新失败或账户停用都不能提交', async outcome => {
    setAccountAccess(true)
    qc.setDefaultOptions({ queries: { retry: false, staleTime: 300_000 } })
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    const details = vi.mocked(hrApi.getHrPayrollDetailApi)
    const initial = await details(10)
    const next = { ...initial, id: 11, payrollNo: 'PAY-202612', period: '202612', status: 2 }
    let paid = false
    vi.mocked(hrApi.getHrPayrollsApi).mockResolvedValue({
      list: [{ ...initial, status: 2 }, next], pagination: { page: 1, pageSize: 50, total: 2 },
    })
    details.mockImplementation(async id => id === next.id ? next : { ...initial, totalNet: 100, status: paid ? 3 : 2 })
    vi.mocked(getActiveAccountsApi).mockImplementation(async () => [account(paid ? 850 : 950)])
    vi.mocked(hrApi.payHrPayrollApi).mockImplementationOnce(async () => {
      paid = true
      if (outcome === '回包丢失') throw Object.assign(new Error('合成断线'), { code: 'NETWORK_ERROR' })
      return { id: 10 }
    })
    const previous = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    try {
      await openPayroll()
      await click(findButton('确认发放'))
      await selectPayAccount(950)
      await click(payButton())
      expect(hrApi.payHrPayrollApi).toHaveBeenCalledOnce()
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['finance-accounts-active'] })
      expect(findButton('确认发放')).toBeUndefined()
      await click([...host.querySelectorAll('button')].find(b => b.textContent?.includes(next.payrollNo)))
      await click(findButton('确认发放'))
      await selectPayAccount(850)
      expect(payButton()?.disabled).toBe(false)

      vi.mocked(getActiveAccountsApi).mockRejectedValueOnce(new Error('合成余额查询失败')).mockResolvedValueOnce([])
      await act(async () => { await qc.invalidateQueries({ queryKey: ['finance-accounts-active'] }) })
      await settle()
      expect(document.body.textContent).toContain('发薪账户加载失败')
      expect(document.body.textContent).not.toContain(money(850))
      expect(payButton()?.disabled).toBe(true)
      await click(findButton('重试'))
      expect(document.body.textContent).toContain('暂无可用的发薪账户')
      expect(payButton()?.disabled).toBe(true)
      vi.mocked(getActiveAccountsApi).mockResolvedValueOnce([{ ...account(1000), id: 92 }])
      await act(async () => { await qc.invalidateQueries({ queryKey: ['finance-accounts-active'] }) })
      await settle()
      expect(document.querySelector('#hr-payroll-pay-acct')?.textContent).toContain('请选择发薪账户')
      expect(payButton()?.disabled).toBe(true)
      expect(hrApi.payHrPayrollApi).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
      Element.prototype.scrollIntoView = previous
      vi.mocked(getActiveAccountsApi).mockResolvedValue([account(90000)])
    }
  })

  it('重新打开发薪弹窗先核对最新账户，加载中不能用新鲜期内的旧余额发薪', async () => {
    setAccountAccess(true)
    qc.setDefaultOptions({ queries: { retry: false, staleTime: 300_000 } })
    qc.setQueryData(['finance-accounts-active'], [account(950)])
    qc.setQueryData(['finance-accounts-active', 'hr-payroll', 0], [account(950)])
    const get = vi.mocked(hrApi.getHrPayrollDetailApi)
    get.mockResolvedValue({ ...await get(10), status: 2 })
    let resolve!: (items: FinanceAccount[]) => void
    vi.mocked(getActiveAccountsApi).mockImplementationOnce(() => new Promise(done => { resolve = done }))
    await openPayroll()
    await click(findButton('确认发放'))
    expect(getActiveAccountsApi).toHaveBeenCalledOnce()
    expect(document.querySelector('#hr-payroll-pay-acct')).toBeNull()
    expect(payButton()?.disabled).toBe(true)
    await act(async () => resolve([]))
    await settle()
    expect(document.body.textContent).toContain('暂无可用的发薪账户')
    expect(payButton()?.disabled).toBe(true)
  })

  it('断网时提示暂停核对并隐藏缓存账户，连接恢复后才能选择账户', async () => {
    setAccountAccess(true)
    qc.setQueryData(['finance-accounts-active'], [account(950)])
    qc.setQueryData(['finance-accounts-active', 'hr-payroll', 0], [account(950)])
    const get = vi.mocked(hrApi.getHrPayrollDetailApi)
    get.mockResolvedValue({ ...await get(10), status: 2 })
    await openPayroll()
    const online = onlineManager.isOnline()
    try {
      await act(async () => onlineManager.setOnline(false))
      await click(findButton('确认发放'))
      expect(document.body.textContent).toContain('网络已暂停，请恢复连接后核对发薪账户')
      expect(document.querySelector('#hr-payroll-pay-acct')).toBeNull()
      expect(payButton()?.disabled).toBe(true)
      await act(async () => onlineManager.setOnline(true))
      await settle()
      expect(document.querySelector('#hr-payroll-pay-acct')).toBeTruthy()
      expect(getActiveAccountsApi).toHaveBeenCalled()
      expect(hrApi.payHrPayrollApi).not.toHaveBeenCalled()
    } finally {
      await act(async () => onlineManager.setOnline(online))
    }
  })

  it('有工资管理但无账户查看权限时不读账户，不用缓存余额发薪，仍可核算和计提', async () => {
    qc.setQueryData(['finance-accounts-active'], [account(950)])
    qc.setQueryData(['finance-accounts-active', 'hr-payroll', 0], [account(950)])
    const get = vi.mocked(hrApi.getHrPayrollDetailApi)
    get.mockResolvedValue({ ...await get(10), status: 2 })
    await openPayroll()
    expect(findButton('确认发放')?.disabled).toBe(true)
    expect(host.textContent).toContain('请先获取资金账户查看权限')
    expect(findButton('重新核算')?.disabled).toBe(false)
    expect(findButton('月末计提')?.disabled).toBe(false)
    await click(findButton('确认发放'))
    expect(getActiveAccountsApi).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('合成发薪户')
    expect(hrApi.payHrPayrollApi).not.toHaveBeenCalled()
  })

  it.each(['撤回', '撤回后立即恢复', '确认时撤回'])('账户查看权限%s后不再显示余额或使用旧选择，重新授权后需重选', async mode => {
    setAccountAccess(true)
    const get = vi.mocked(hrApi.getHrPayrollDetailApi)
    get.mockResolvedValue({ ...await get(10), status: 2 })
    vi.mocked(getActiveAccountsApi).mockResolvedValueOnce([account(950)]).mockResolvedValueOnce([account(850)])
    const previous = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    try {
      await openPayroll()
      await click(findButton('确认发放'))
      await selectPayAccount(950)
      expect(payButton()?.disabled).toBe(false)
      await act(async () => {
        if (mode === '确认时撤回') payButton()!.click()
        setAccountAccess(false)
        if (mode === '撤回后立即恢复') setAccountAccess(true)
      })
      await settle()
      expect(payButton()).toBeUndefined()
      expect(document.body.textContent).not.toContain('合成发薪户')
      expect(document.body.textContent).not.toContain(money(950))
      expect(hrApi.payHrPayrollApi).not.toHaveBeenCalled()
      if (mode !== '撤回后立即恢复') await act(async () => setAccountAccess(true))
      expect(payButton()).toBeUndefined()
      await click(findButton('确认发放'))
      expect(payButton()?.disabled).toBe(true)
      await selectPayAccount(850)
      expect(payButton()?.disabled).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      Element.prototype.scrollIntoView = previous
      vi.mocked(getActiveAccountsApi).mockReset().mockResolvedValue([account(90000)])
    }
  })

  it('撤权前尚未返回的账户不能在重新授权后替代新查询', async () => {
    setAccountAccess(true)
    const get = vi.mocked(hrApi.getHrPayrollDetailApi)
    get.mockResolvedValue({ ...await get(10), status: 2 })
    let resolve!: (accounts: FinanceAccount[]) => void
    vi.mocked(getActiveAccountsApi).mockImplementationOnce(() => new Promise(done => { resolve = done }))
      .mockResolvedValueOnce([account(850)])
    const previous = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    try {
      await openPayroll()
      await click(findButton('确认发放'))
      expect(getActiveAccountsApi).toHaveBeenCalledOnce()
      await act(async () => { setAccountAccess(false); setAccountAccess(true) })
      await settle()
      expect(payButton()).toBeUndefined()
      await click(findButton('确认发放'))
      await act(async () => resolve([account(950)]))
      await settle()
      expect(getActiveAccountsApi).toHaveBeenCalledTimes(2)
      await selectPayAccount(850)
      expect(hrApi.payHrPayrollApi).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      Element.prototype.scrollIntoView = previous
      vi.mocked(getActiveAccountsApi).mockReset().mockResolvedValue([account(90000)])
    }
  })

  it('仅撤回资金账户查看权限不会清空本次工资草稿', async () => {
    setAccountAccess(true)
    await openPayroll()
    await fill(grossInput(), '6521.08')
    await act(async () => setAccountAccess(false))
    await settle()
    expect(grossInput().value).toBe('6521.08')
    expect(findButton('批量保存')?.disabled).toBe(false)
    expect(hrApi.batchUpdateHrPayrollLinesApi).not.toHaveBeenCalled()
  })

  it('工资单达到上限时展示总数，合法期间提交后才查，清空后保留原工资草稿', async () => {
    const get = vi.mocked(hrApi.getHrPayrollsApi)
    const { list } = await get()
    get.mockClear().mockImplementation(async params => params?.period ? {
      list: [], pagination: { page: 1, pageSize: 50, total: 0 },
    } : { list, pagination: { page: 1, pageSize: 50, total: 5001 }, truncated: true })
    await openPayroll()
    expect(host.textContent).toContain('月度工资单（5001）')
    expect(host.textContent).toContain('仅显示前 1 张')
    await fill(grossInput(), '6666.88')
    const period = host.querySelector<HTMLInputElement>('input[aria-label="筛选工资期间"]')!
    await fill(period, '202613')
    expect(findButton('查询工资单')?.disabled).toBe(true)
    await fill(period, '202610')
    expect(get).toHaveBeenCalledOnce()
    await click(findButton('查询工资单'))
    expect(get).toHaveBeenLastCalledWith({ page: 1, pageSize: 50, period: '202610' })
    expect(host.textContent).toContain('未找到该期间的工资单')
    expect(findButton('核算个税')).toBeUndefined()
    expect(grossInput()).toBeNull()
    expect(host.textContent).not.toContain('仅显示前')
    await click(host.querySelector<HTMLButtonElement>('button[aria-label="清空工资期间"]')!)
    expect(host.textContent).toContain('月度工资单（5001）')
    expect(grossInput().value).toBe('6666.88')
    expect(hrApi.batchUpdateHrPayrollLinesApi).not.toHaveBeenCalled()
  })

  it('员工截断后可按工号或姓名查询，切账套不沿用原筛选', async () => {
    const get = vi.mocked(hrApi.getHrEmployeesApi)
    const { list } = await get()
    get.mockClear().mockImplementation(async params => params?.keyword ? {
      list: [{ ...list[0], empNo: 'E5002', id: 5002, name: '合成尾页员工' }], pagination: { page: 1, pageSize: 100, total: 1 },
    } : { list, pagination: { page: 1, pageSize: 100, total: 5002 }, truncated: true })
    await mount()
    expect(host.textContent).toContain('员工档案（5002）')
    expect(host.textContent).toContain('仅显示前 1 名')
    const keyword = () => host.querySelector<HTMLInputElement>('input[aria-label="筛选员工姓名或工号"]')!
    await fill(keyword(), ' E5002 ')
    expect(get).toHaveBeenCalledOnce()
    await click(findButton('查询员工'))
    expect(get).toHaveBeenLastCalledWith({ page: 1, pageSize: 100, keyword: 'E5002' })
    expect(host.textContent).toContain('合成尾页员工')
    expect(host.textContent).toContain('员工档案（1）')
    expect(host.textContent).not.toContain('仅显示前')
    const initial = useCompanyStore.getState().companyId
    try {
      await act(async () => useCompanyStore.setState({ companyId: initial + 1 }))
      await settle()
      expect(keyword().value).toBe('')
      expect(host.textContent).not.toContain('合成尾页员工')
      expect(get).toHaveBeenLastCalledWith({ page: 1, pageSize: 100 })
    } finally {
      await act(async () => useCompanyStore.setState({ companyId: initial }))
    }
  })

  it('管理权限在员工编辑过程中撤回，关闭编辑且不提交资料', async () => {
    await mount()
    await click(findButton('编辑'))
    expect(document.querySelector('#hr-emp-no')).toBeTruthy()
    await act(async () => useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.HR_PAYROLL_VIEW] }))
    await settle()
    expect(document.querySelector('#hr-emp-no')).toBeNull()
    expect(findButton('新增员工')).toBeUndefined()
    expect(hrApi.updateHrEmployeeApi).not.toHaveBeenCalled()
  })

  it('展示员工档案与月度工资单，点击工资单加载明细并支持触发核算个税', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <HrPayrollPage />
        </QueryClientProvider>,
      )
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

    expect(host.textContent).toContain('工资管理')
    expect(host.querySelector('input[aria-label="筛选工资期间"]')).toBeNull()
    expect(host.querySelector('input[aria-label="筛选员工姓名或工号"]')).toBeNull()
    expect(host.textContent).toContain('张三')
    expect(host.textContent).toContain('PAY-202611')

    const payrollBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('PAY-202611'))
    expect(payrollBtn).toBeTruthy()
    await act(async () => payrollBtn!.click())
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

    expect(hrApi.getHrPayrollDetailApi).toHaveBeenCalledWith(10)
    expect(host.textContent).toContain('工资明细 · 202611')

    const calcBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('核算个税'))
    expect(calcBtn).toBeTruthy()
    await act(async () => calcBtn!.click())
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

    const confirmBtn = [...document.body.querySelectorAll('button')].find(b => b.textContent?.trim() === '确认核算')
    expect(confirmBtn).toBeTruthy()
    await act(async () => confirmBtn!.click())
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

    expect(hrApi.calculateHrPayrollApi).toHaveBeenCalledWith(10)
  })
})
