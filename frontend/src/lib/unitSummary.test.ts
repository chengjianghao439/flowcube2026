import { describe, expect, test } from 'vitest'
import {
  aggregateUnitTotals,
  formatQtyWithUnit,
  formatUnitTotalsCompact,
  formatUnitTotalsSummary,
} from './unitSummary'

describe('unitSummary', () => {
  test('单品数量沿用原单位，无单位时不硬拼“件”', () => {
    expect(formatQtyWithUnit(12.5, '米')).toBe('12.5 米')
    expect(formatQtyWithUnit(3, '件')).toBe('3 件')
    expect(formatQtyWithUnit(8, '')).toBe('8')
    expect(formatQtyWithUnit(8, null)).toBe('8')
  })

  test('多行同单位合并汇总，混合单位分组展示不混淆相加', () => {
    const sameUnit = aggregateUnitTotals([
      { qty: 10, unit: '米' },
      { qty: 2.5, unit: '米' },
    ])
    expect(sameUnit).toEqual([{ unit: '米', qty: 12.5 }])
    expect(formatUnitTotalsSummary(sameUnit)).toBe('共 12.5 米')
    expect(formatUnitTotalsCompact(sameUnit)).toBe('12.5 米')

    const mixed = aggregateUnitTotals([
      { qty: 12.5, unit: '米' },
      { qty: 3, unit: '千克' },
      { qty: 2, unit: '件' },
    ])
    expect(mixed).toEqual([
      { unit: '米', qty: 12.5 },
      { unit: '千克', qty: 3 },
      { unit: '件', qty: 2 },
    ])
    expect(formatUnitTotalsSummary(mixed)).toBe('12.5 米 + 3 千克 + 2 件')
    expect(formatUnitTotalsSummary(mixed, undefined, 2)).toBe('12.5 米 + 3 千克 等 3 种单位')
  })

  test('无单位汇总只显示数量而不伪造“件”', () => {
    expect(formatUnitTotalsSummary([], 12.5)).toBe('共 12.5')
    expect(formatUnitTotalsCompact([], 12.5)).toBe('12.5')
  })
})
