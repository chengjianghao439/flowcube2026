'use strict'

process.env.NODE_ENV ||= 'test'
process.env.JWT_SECRET ||= 'ship-photo-closure-unit-test-secret-key-32chars'

const test = require('node:test')
const assert = require('node:assert/strict')
const { mock } = require('node:test')

const db = require('../backend/src/config/db')
const helpers = require('../backend/src/modules/warehouse-tasks/warehouse-tasks.helpers')
const shipPhotos = require('../backend/src/modules/warehouse-tasks/warehouse-tasks.ship-photos')

const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const FAKE_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')

test('assertTaskShipPhotoClosure：无照片时抛 409 SHIP_PHOTO_REQUIRED，有照片时放行', async () => {
  const zeroConn = {
    query: async () => [[{ cnt: 0 }]],
  }
  await assert.rejects(
    () => helpers.assertTaskShipPhotoClosure(zeroConn, 1001),
    (err) => err && err.statusCode === 409 && err.code === 'SHIP_PHOTO_REQUIRED',
  )

  const okConn = {
    query: async () => [[{ cnt: 2 }]],
  }
  await assert.doesNotReject(() => helpers.assertTaskShipPhotoClosure(okConn, 1001))
})

test('uploadShipPhoto：拒绝 SVG / 伪造 MIME、拒绝超 5MB 文件', async () => {
  await assert.rejects(
    () => shipPhotos.uploadShipPhoto(10, { mimetype: 'image/svg+xml', buffer: FAKE_SVG }),
    (err) => err && err.statusCode === 400 && err.code === 'SHIP_PHOTO_INVALID_FORMAT',
  )

  await assert.rejects(
    () => shipPhotos.uploadShipPhoto(10, { mimetype: 'image/jpeg', buffer: FAKE_SVG }),
    (err) => err && err.statusCode === 400 && err.code === 'SHIP_PHOTO_INVALID_FORMAT',
  )

  const oversized = Buffer.concat([VALID_JPEG, Buffer.alloc(shipPhotos.MAX_PHOTO_BYTES + 1)])
  await assert.rejects(
    () => shipPhotos.uploadShipPhoto(10, { mimetype: 'image/jpeg', buffer: oversized }),
    (err) => err && err.statusCode === 400 && err.code === 'SHIP_PHOTO_TOO_LARGE',
  )
})

test('uploadShipPhoto：超 6 张上限拒绝、同图 sha256 幂等返回、已出库任务拒绝上传', async () => {
  const mkConn = (queryImpl) => ({
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    query: queryImpl,
  })

  // 1) 超 6 张拒绝
  let stub = mock.method(db.pool, 'getConnection', async () => mkConn(async (sql) => {
    if (sql.includes('FROM warehouse_tasks')) return [[{ id: 10, status: 6, sale_order_id: 20, warehouse_id: 1 }]]
    if (sql.includes('WHERE task_id = ? AND sha256 = ?')) return [[]]
    if (sql.includes('COUNT(*) AS cnt')) return [[{ cnt: 6 }]]
    throw new Error(`unexpected sql: ${sql}`)
  }))
  try {
    await assert.rejects(
      () => shipPhotos.uploadShipPhoto(10, { mimetype: 'image/jpeg', buffer: VALID_JPEG }, { scopeWarehouseIds: [1] }),
      (err) => err && err.statusCode === 400 && err.code === 'SHIP_PHOTO_LIMIT_EXCEEDED',
    )
  } finally {
    stub.mock.restore()
  }

  // 2) 已出库任务禁止再上传
  stub = mock.method(db.pool, 'getConnection', async () => mkConn(async (sql) => {
    if (sql.includes('FROM warehouse_tasks')) return [[{ id: 10, status: 7, sale_order_id: 20, warehouse_id: 1 }]]
    throw new Error(`unexpected sql: ${sql}`)
  }))
  try {
    await assert.rejects(
      () => shipPhotos.uploadShipPhoto(10, { mimetype: 'image/jpeg', buffer: VALID_JPEG }, { scopeWarehouseIds: [1] }),
      (err) => err && err.statusCode === 409 && err.code === 'SHIP_PHOTO_TASK_CLOSED',
    )
  } finally {
    stub.mock.restore()
  }

  // 3) 跨仓 403 拦截
  stub = mock.method(db.pool, 'getConnection', async () => mkConn(async (sql) => {
    if (sql.includes('FROM warehouse_tasks')) return [[{ id: 10, status: 6, sale_order_id: 20, warehouse_id: 2 }]]
    throw new Error(`unexpected sql: ${sql}`)
  }))
  try {
    await assert.rejects(
      () => shipPhotos.uploadShipPhoto(10, { mimetype: 'image/jpeg', buffer: VALID_JPEG }, { scopeWarehouseIds: [1] }),
      (err) => err && err.statusCode === 403,
    )
  } finally {
    stub.mock.restore()
  }

  // 4) 同图 sha256 幂等直接返回已有记录（不重复插入）
  let insertCalled = false
  stub = mock.method(db.pool, 'getConnection', async () => mkConn(async (sql) => {
    if (sql.includes('FROM warehouse_tasks')) return [[{ id: 10, status: 6, sale_order_id: 20, warehouse_id: 1 }]]
    if (sql.includes('WHERE task_id = ? AND sha256 = ?')) {
      return [[{
        id: 88, task_id: 10, sale_order_id: 20, warehouse_id: 1,
        mime_type: 'image/jpeg', byte_size: VALID_JPEG.length, sha256: 'abc',
        remark: null, uploaded_by: 1, uploaded_by_name: '操作员', created_at: '2026-12-09',
      }]]
    }
    if (sql.includes('INSERT INTO')) {
      insertCalled = true
    }
    throw new Error(`unexpected sql: ${sql}`)
  }))
  try {
    const res = await shipPhotos.uploadShipPhoto(10, { mimetype: 'image/jpeg', buffer: VALID_JPEG }, { scopeWarehouseIds: [1] })
    assert.equal(res.id, 88)
    assert.equal(insertCalled, false)
  } finally {
    stub.mock.restore()
  }
})

test('deleteShipPhoto：出库完成（status >= 7）后永久锁定，返回 409 SHIP_PHOTO_LOCKED_AFTER_SHIP', async () => {
  const stub = mock.method(db.pool, 'getConnection', async () => ({
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    query: async (sql) => {
      if (sql.includes('FROM warehouse_tasks')) return [[{ id: 10, status: 7, warehouse_id: 1 }]]
      throw new Error(`unexpected sql: ${sql}`)
    },
  }))
  try {
    await assert.rejects(
      () => shipPhotos.deleteShipPhoto(10, 88, { scopeWarehouseIds: [1] }),
      (err) => err && err.statusCode === 409 && err.code === 'SHIP_PHOTO_LOCKED_AFTER_SHIP',
    )
  } finally {
    stub.mock.restore()
  }
})
