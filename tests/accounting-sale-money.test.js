'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { normalizeSaleLegs, saleBalance, decimalUnits, halfUp, centsText } = require('../backend/src/modules/accounting/voucher-sale-money')

test('销售normalize与balance保持最大合法金额字符串，并拒绝总额超界', () => {
  const legs = normalizeSaleLegs([
    { code: '1122', direction: 1, amount: '99999999999999.99' },
    { code: '6001', direction: 2, amount: '99999999999999.9900' },
  ])
  assert.equal(legs[1].amount, '99999999999999.99')
  assert.deepEqual(saleBalance(legs), { debit: '99999999999999.99', credit: '99999999999999.99' })
  assert.throws(
    () => saleBalance([...legs, { code: '1122', direction: 1, amount: '0.01' }, { code: '6001', direction: 2, amount: '0.01' }]),
    e => e.code === 'ACCT_SALE_AMOUNT_OUT_OF_RANGE',
  )
  assert.throws(() => normalizeSaleLegs([{ direction: 1, amount: '1.001' }]), e => e.code === 'ACCT_SALE_DECIMAL_INVALID')
})

test('十进制精确运算原语（decimalUnits / halfUp / centsText）保留任意位精度并正确半入', () => {
  assert.equal(decimalUnits('1.0050', 4), 10050n)
  assert.equal(halfUp(1005n, 10n), 101n)
  assert.equal(halfUp(1004n, 10n), 100n)
  assert.equal(centsText(302n), '3.02')
  assert.equal(centsText(0n), '0.00')
})
