import { expect, test } from 'vitest'
import * as format from './format'
import { amount, money, qty } from './format'

/**
 * 2026-09-19 收敛前，全仓有 20 处各自定义的 money()/fmtMoney()：11 处不带千分位、
 * 两处连 ¥ 都没有、一处 4 位小数、空值有的显示 ¥0.00 有的显示 —。
 * 这组用例把统一后的规则钉住，避免又冒出第 21 种写法。
 */

test('money：千分位 + 固定 2 位小数 + ¥ 前缀', () => {
  expect(money(1234567.891)).toBe('¥1,234,567.89')
  expect(money(90)).toBe('¥90.00')
  expect(money(0)).toBe('¥0.00')
  expect(money(-20)).toBe('¥-20.00')
})

test('amount：同一套数字规则，但不带货币符号（会计凭证借贷方按标准格式列示）', () => {
  expect(amount(1234567.891)).toBe('1,234,567.89')
  expect(amount(-20)).toBe('-20.00')
  expect(amount(0)).toBe('0.00')
})

test('空值与非有限数显示「—」，不伪装成 0', () => {
  for (const value of [null, undefined, NaN, Infinity, -Infinity]) {
    expect(money(value)).toBe('—')
    expect(amount(value)).toBe('—')
  }
})

test('qty：整数不补零、小数保留有效位、最多 2 位', () => {
  expect(qty(3)).toBe('3')
  expect(qty(1.2)).toBe('1.2')
  expect(qty(1.25)).toBe('1.25')
  expect(qty(0.0001)).toBe('0')
  expect(qty(12345)).toBe('12,345')
  // 显示口径与 DECIMAL(*,2) 同步；输入校验单独拒绝超精度。
  expect(qty(1.234567)).toBe('1.23')
})

test('qty 的空值口径与金额一致', () => {
  for (const value of [null, undefined, NaN, Infinity, -Infinity]) {
    expect(qty(value)).toBe('—')
  }
})

test('unit prices keep four business decimals, while amounts remain two', () => {
  expect(format).toHaveProperty('unitPrice')
  const price = format.unitPrice
  expect(price(23.1234)).toBe('¥23.1234')
  expect(price(1234.5)).toBe('¥1,234.50')
  expect(price(0)).toBe('¥0.00')
  expect(price(1.23456789, 8)).toBe('¥1.23456789')
  for (const value of [null, undefined, NaN, Infinity]) expect(price(value)).toBe('—')
  expect(money(23.1234)).toBe('¥23.12')
})

test('unit conversion display keeps eight decimals without changing quantity precision', () => {
  expect(format).toHaveProperty('unitConversionRate')
  const rate = format.unitConversionRate
  expect(rate(1.23456789)).toBe('1.23456789')
  expect(rate(0.00000001)).toBe('0.00000001')
  expect(rate(12345.5)).toBe('12,345.5')
  for (const value of [null, undefined, NaN, Infinity, 0, -1]) expect(rate(value)).toBe('—')
  expect(qty(1.23456789)).toBe('1.23')
})

test('授信及审批待办可见万分之一，普通资金显示仍为分', async () => {
  const { pendingApprovalAmount } = await import('./approvalBusiness')
  expect(pendingApprovalAmount({ bizType: 'sale_credit_override', amount: 0.0001 })).toBe('¥0.0001')
  expect(pendingApprovalAmount({ bizType: 'sale_credit_override', amount: 1200.25 })).toBe('¥1,200.25')
  expect(pendingApprovalAmount({ bizType: 'product_price', amount: 1.2345 })).toBe('¥1.2345')
  expect(pendingApprovalAmount({ bizType: 'expense_claim', amount: 1.2345 })).toBe('¥1.23')
  expect(pendingApprovalAmount({ bizType: 'supplier_refund', amount: 3.5 })).toBe('¥3.5000')
})
