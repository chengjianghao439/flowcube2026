// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import HrPayrollPage from './index'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { todayYmd } from '@/lib/dateTime'
import { PERMISSIONS } from '@/lib/permission-codes'
import * as hrApi from '@/api/hr'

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
  const rates = {
    year: todayYmd().slice(0, 4), socialCompanyRate: 0.235, socialPersonalRate: 0.04,
    fundCompanyRate: 0.036, fundPersonalRate: 0.031, baseMin: 3200, baseMax: 28500,
  }

  it('按适用年度回填已保存的费率和基数，切换年份只提交目标年度', async () => {
    const next = { ...rates, year: String(Number(rates.year) + 1), socialPersonalRate: 0.0625 }
    vi.mocked(hrApi.getHrSocialRatesApi).mockImplementation(async year => year === next.year ? next : rates)
    vi.mocked(hrApi.upsertHrSocialRateApi).mockResolvedValue(next)
    await mount()
    await click(findButton('社保比例'))
    const field = (label: string) => [...document.body.querySelectorAll('label')].find(el => el.textContent?.includes(label))!.querySelector('input')!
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
    expect(hrApi.upsertHrSocialRateApi).toHaveBeenCalledWith(next)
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
