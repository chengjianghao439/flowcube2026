import { describe, expect, test } from 'vitest'
import { validateBatchSplitInput } from './batchSplitInput'

describe('validateBatchSplitInput', () => {
  test('小数箱数、0 箱、超上限箱数均即时拦截，不静默 Math.floor 取整', () => {
    const decimalBox = validateBatchSplitInput('2.9', '1', { allowDecimalPerBox: true })
    expect(decimalBox.valid).toBe(false)
    expect(decimalBox.error).toContain('正整数')

    const zeroBox = validateBatchSplitInput('0', '1', { allowDecimalPerBox: true })
    expect(zeroBox.valid).toBe(false)
    expect(zeroBox.error).toContain('1–100')

    const overMaxDecimal = validateBatchSplitInput('100.9', '1', { allowDecimalPerBox: true })
    expect(overMaxDecimal.valid).toBe(false)
    expect(overMaxDecimal.error).toContain('正整数')

    const overMaxInt = validateBatchSplitInput('101', '1', { allowDecimalPerBox: true })
    expect(overMaxInt.valid).toBe(false)
    expect(overMaxInt.error).toContain('1–100')
  })

  test('正整数箱数与合法两位小数每箱数量正常计算预览总量', () => {
    const res = validateBatchSplitInput('2', '1.25', { allowDecimalPerBox: true })
    expect(res).toEqual({
      valid: true,
      boxCount: 2,
      perBoxQty: 1.25,
      previewTotal: 2.5,
      error: null,
    })
  })

  test('每箱数量超过两位小数或整数商品输入小数时被拦截', () => {
    const threeDecimals = validateBatchSplitInput('2', '1.234', { allowDecimalPerBox: true })
    expect(threeDecimals.valid).toBe(false)
    expect(threeDecimals.error).toContain('两位小数')

    const intOnly = validateBatchSplitInput('2', '1.5', { allowDecimalPerBox: false })
    expect(intOnly.valid).toBe(false)
    expect(intOnly.error).toContain('整数')
  })
})
