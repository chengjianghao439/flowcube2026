const { pool } = require('../../config/db')
const { withTransaction } = require('../../utils/tx')
const AppError = require('../../utils/AppError')

// 每客户常用地址软上限，防止无节制堆积
const MAX_ADDRESSES_PER_CUSTOMER = 30

const fmt = r => ({
  id: r.id,
  customerId: r.customer_id,
  receiverName: r.receiver_name,
  receiverPhone: r.receiver_phone,
  receiverAddress: r.receiver_address,
  isDefault: !!r.is_default,
  createdAt: r.created_at,
})

async function assertCustomerExists(customerId) {
  const [rows] = await pool.query('SELECT id FROM sale_customers WHERE id=? AND deleted_at IS NULL', [customerId])
  if (!rows[0]) throw new AppError('客户不存在', 404)
}

async function findByCustomer(customerId) {
  await assertCustomerExists(customerId)
  const [rows] = await pool.query(
    'SELECT * FROM sale_customer_addresses WHERE customer_id=? AND deleted_at IS NULL ORDER BY is_default DESC, sort_order ASC, created_at DESC',
    [customerId],
  )
  return rows.map(fmt)
}

// 以同一客户行为串行化入口。先锁客户，再锁地址，避免两笔设默认各自持有不同的地址行。
async function lockCustomer(conn, customerId) {
  const [[customer]] = await conn.query('SELECT id FROM sale_customers WHERE id=? AND deleted_at IS NULL FOR UPDATE', [customerId])
  if (!customer) throw new AppError('客户不存在', 404)
}

async function withAddress(id, write) {
  const [[owner]] = await pool.query('SELECT customer_id FROM sale_customer_addresses WHERE id=? AND deleted_at IS NULL', [id])
  if (!owner) throw new AppError('地址不存在', 404)
  const customerId = owner.customer_id
  return withTransaction(async conn => {
    await lockCustomer(conn, customerId)
    const [[current]] = await conn.query(
      'SELECT id FROM sale_customer_addresses WHERE id=? AND customer_id=? AND deleted_at IS NULL FOR UPDATE', [id, customerId],
    )
    if (!current) throw new AppError('地址不存在', 404)
    return write(conn, customerId)
  })
}

function clearDefault(conn, customerId) {
  return conn.query(
    'UPDATE sale_customer_addresses SET is_default=0 WHERE customer_id=? AND is_default=1 AND deleted_at IS NULL', [customerId],
  )
}

async function create({ customerId, receiverName, receiverPhone, receiverAddress, isDefault }) {
  return withTransaction(async conn => {
    await lockCustomer(conn, customerId)
    const [[{ cnt }]] = await conn.query(
      'SELECT COUNT(*) AS cnt FROM sale_customer_addresses WHERE customer_id=? AND deleted_at IS NULL', [customerId],
    )
    if (cnt >= MAX_ADDRESSES_PER_CUSTOMER) throw new AppError('常用地址过多，请先删除部分', 400)
    if (isDefault) await clearDefault(conn, customerId)
    const [r] = await conn.query(
      'INSERT INTO sale_customer_addresses (customer_id, receiver_name, receiver_phone, receiver_address, is_default) VALUES (?,?,?,?,?)',
      [customerId, receiverName || null, receiverPhone || null, receiverAddress, isDefault ? 1 : 0],
    )
    return { id: r.insertId }
  })
}

async function update(id, { receiverName, receiverPhone, receiverAddress, isDefault }) {
  return withAddress(id, async (conn, customerId) => {
    if (isDefault) await clearDefault(conn, customerId)
    await conn.query(
      'UPDATE sale_customer_addresses SET receiver_name=?, receiver_phone=?, receiver_address=?, is_default=? WHERE id=? AND deleted_at IS NULL',
      [receiverName || null, receiverPhone || null, receiverAddress, isDefault ? 1 : 0, id],
    )
  })
}

async function setDefault(id) {
  return withAddress(id, async (conn, customerId) => {
    await clearDefault(conn, customerId)
    await conn.query('UPDATE sale_customer_addresses SET is_default=1 WHERE id=? AND deleted_at IS NULL', [id])
  })
}

async function softDelete(id) {
  return withAddress(id, async conn => {
    await conn.query('UPDATE sale_customer_addresses SET deleted_at=NOW() WHERE id=? AND deleted_at IS NULL', [id])
  })
}

module.exports = { findByCustomer, create, update, setDefault, softDelete }
