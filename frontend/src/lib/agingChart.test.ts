import { expect, test } from 'vitest'
import { agingChartRows } from './agingChart'

test('收付按账龄编码对齐，90 天和 91 天分开，不能用相同下标猜对应金额', () => {
  const bucket = (key: string, amount: number) => ({ key, label: key, amount, count: 1 })
  expect(agingChartRows([bucket('d61_90', 0.1), bucket('d90p', 0.2)], [bucket('d90p', 0.3), bucket('d61_90', 0.4)]))
    .toEqual([{ label: '61–90', 应收: 0.1, 应付: 0.4 }, { label: '91天起', 应收: 0.2, 应付: 0.3 }])
})
