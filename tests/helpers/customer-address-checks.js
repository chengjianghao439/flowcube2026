'use strict'

const assert = require('node:assert/strict')
const service = require('../../backend/src/modules/customer-addresses/customer-addresses.service')

// 只控制借连接时序，业务读写、事务和行锁都使用套件自己的 MySQL。
async function checkLimit(t, pool, customerId) {
  await pool.query('INSERT INTO sale_customer_addresses (customer_id,receiver_address) VALUES ?',
    [Array.from({ length: 29 }, (_, i) => [customerId, '合成目的地' + i])])
  const ready = Promise.withResolvers()
  const borrow = pool.getConnection.bind(pool)
  let arrived = 0
  const limit = setTimeout(() => ready.reject(new Error('第二笔新增地址没有进入事务')), 5000)
  const gate = t.mock.method(pool, 'getConnection', async () => {
    if (++arrived === 2) ready.resolve()
    await ready.promise
    return borrow()
  })
  let writes
  try {
    writes = await Promise.allSettled(['甲','乙'].map(suffix =>
      service.create({ customerId, receiverAddress: '合成地址' + suffix, isDefault: true })))
  } finally {
    clearTimeout(limit)
    gate.mock.restore()
  }
  const rows = await service.findByCustomer(customerId)
  assert.equal(rows.length, 30)
  assert.equal(rows.filter(r => r.isDefault).length, 1)
  assert.equal(writes.filter(r => r.status === 'fulfilled').length, 1)
  const rejected = writes.find(r => r.status === 'rejected')
  assert.equal(rejected.reason.statusCode, 400)
  assert.match(rejected.reason.message, /常用地址过多/)
}

async function checkConcurrentDeletion(t, pool, customerId) {
  await pool.query('INSERT INTO sale_customer_addresses (customer_id,receiver_address) VALUES ?',
    [[1, 2, 3].map(i => [customerId, '合成目的地' + i])])
  const rows = await service.findByCustomer(customerId)
  const [keep, target, other] = rows
  await service.setDefault(keep.id)
  for (const [row, save] of [
    [target, () => service.setDefault(target.id)],
    [other, () => service.update(other.id, { receiverAddress: '合成修改', isDefault: true })],
  ]) {
    const query = pool.query.bind(pool)
    let removed = false
    const gate = t.mock.method(pool, 'query', async (sql, params) => {
      const result = await query(sql, params)
      if (!removed && /FROM sale_customer_addresses WHERE id\s*=/.test(sql) && params[0] === row.id) {
        // 明确在读到可用地址之后、申请写入锁之前插入另一笔已提交的删除。
        assert.equal(result[0].length, 1)
        const [record] = await query('UPDATE sale_customer_addresses SET deleted_at=NOW() WHERE id=?', [row.id])
        removed = record.affectedRows === 1
      }
      return result
    })
    try { await assert.rejects(save, { statusCode: 404 }) } finally { gate.mock.restore() }
    assert.equal(removed, true)
    const actual = await service.findByCustomer(customerId)
    assert.deepEqual(actual.filter(r => r.isDefault).map(r => r.id), [keep.id])
    assert.ok(!actual.some(r => r.id === row.id))
  }
  await service.softDelete(keep.id)
  await assert.rejects(() => service.softDelete(keep.id), { statusCode: 404 })
}

module.exports = { checkLimit, checkConcurrentDeletion }
