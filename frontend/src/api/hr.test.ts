// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { apiClient } from './clientBase'
import { getHrEmployeesApi, getHrPayrollsApi } from './hr'
import { useCompanyStore } from '@/store/companyStore'

describe('工资与员工列表的分批读取', () => {
  const adapter = apiClient.defaults.adapter
  const companyId = useCompanyStore.getState().companyId

  afterEach(() => {
    apiClient.defaults.adapter = adapter
    useCompanyStore.getState().setCompany(companyId)
  })

  function batches(total: number, change?: 'growth' | 'switch') {
    const requests: Array<Record<string, unknown>> = []
    apiClient.defaults.adapter = async config => {
      const { page, pageSize } = config.params
      requests.push(config.params)
      expect(config.headers.get('X-Company-Id')).toBe(String(companyId))
      expect(config._companyScopeId).toBe(companyId)
      const offset = (page - 1) * pageSize
      const list = Array.from({ length: Math.min(total - offset, pageSize) }, (_, i) => ({ id: offset + i + 1 }))
      const pagination = { page, pageSize, total: change === 'growth' && page === 2 ? total + 1 : total }
      if (change === 'switch' && page === 2) useCompanyStore.getState().setCompany(companyId + 1)
      return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data: { list, pagination } } }
    }
    return requests
  }

  it.each([['员工', 101], ['工资单', 51], ['员工', 401], ['工资单', 501], ['员工', 5001], ['工资单', 5001]] as const)(
    '%s 共 %i 条时按上限分批取齐并保留真实总数和查询条件', async (kind, total) => {
      const requests = batches(total)
      const result = kind === '员工'
        ? await getHrEmployeesApi({ page: 1, pageSize: 100, keyword: '合成' })
        : await getHrPayrollsApi({ page: 1, pageSize: 50, period: '202611' })
      const count = Math.min(total, 5000)
      expect(result.pagination.total).toBe(total)
      expect(result.list).toHaveLength(count)
      expect(result.list.at(-1)?.id).toBe(count)
      expect(result.truncated).toBe(total > count)
      expect(requests).toHaveLength(Math.ceil(count / 200))
      for (const [i, params] of requests.entries()) {
        expect(params).toMatchObject({ page: i + 1, pageSize: 200, ...(kind === '员工' ? { keyword: '合成' } : { period: '202611' }) })
      }
    },
  )

  it('后续批次新增记录或切账套时不拼接旧数据', async () => {
    batches(401, 'growth')
    await expect(getHrEmployeesApi({ page: 1, pageSize: 100 })).rejects.toThrow('列表数据已变化')
    batches(401, 'switch')
    await expect(getHrPayrollsApi({ page: 1, pageSize: 50 })).rejects.toThrow('账套已切换')
  })
})
