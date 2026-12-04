'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const root = path.resolve(__dirname, '..')
const AppError = require('../backend/src/utils/AppError')
const imageUpload = require('../backend/src/utils/imageUpload')

function loadModule(rel, mocks = {}) {
  const filename = path.join(root, rel)
  const localRequire = createRequire(filename)
  const module_ = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: module_,
    exports: module_.exports,
    Buffer,
    console,
    process,
    require(id) {
      if (Object.hasOwn(mocks, id)) return mocks[id]
      if (id.endsWith('/AppError')) return AppError
      if (id.endsWith('/imageUpload')) return imageUpload
      return localRequire(id)
    },
  }, { filename })
  return module_.exports
}

test('imageUpload 校验常见位图魔数并拦截伪造内容与不安全 SVG', () => {
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])
  const validWebp = Buffer.from('RIFF\x12\x00\x00\x00WEBPVP8 ', 'binary')
  const spoofedPng = Buffer.from('<html><script>alert(1)</script></html>')

  assert.equal(imageUpload.hasValidImageMagicBytes(validPng, 'image/png'), true)
  assert.equal(imageUpload.hasValidImageMagicBytes(validJpeg, 'image/jpeg'), true)
  assert.equal(imageUpload.hasValidImageMagicBytes(validWebp, 'image/webp'), true)
  assert.equal(imageUpload.hasValidImageMagicBytes(spoofedPng, 'image/png'), false)
  assert.equal(imageUpload.hasValidImageMagicBytes(Buffer.from([0x89, 0x50]), 'image/png'), false)
  assert.equal(imageUpload.hasValidImageMagicBytes(Buffer.from('<svg></svg>'), 'image/svg+xml'), false)

  assert.equal(imageUpload.hasSafeSvg(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>')), true)
  assert.equal(imageUpload.hasSafeSvg(Buffer.from('<svg><script>alert(1)</script></svg>')), false)
  assert.equal(imageUpload.hasSafeSvg(Buffer.from('<svg onload="alert(1)"></svg>')), false)
  assert.equal(imageUpload.hasSafeSvg(Buffer.from('<svg><a href="javascript:alert(1)">x</a></svg>')), false)
  assert.equal(imageUpload.hasSafeSvg(Buffer.from('<svg><foreignObject>bad</foreignObject></svg>')), false)
})

test('settings.service.getAll 隐藏单据编号与停用业务参数，只暴露公司信息、Logo 元数据与默认仓库/加价比例', async () => {
  const dbRows = [
    { key_name: 'company_name', value: '极序科技', label: '企业名称', type: 'text', remark: null },
    { key_name: 'default_warehouse', value: '3', label: '默认仓库', type: 'warehouse', remark: null },
    { key_name: 'price_rate_a', value: '15', label: 'A级加价率', type: 'number', remark: null },
    { key_name: 'code_prefix_sale', value: 'SL', label: '销售前缀', type: 'text', remark: null },
    { key_name: 'low_stock_threshold', value: '10', label: '低库存阈值', type: 'number', remark: null },
    { key_name: 'inbound_putaway_timeout_hours', value: '48', label: '上架超时', type: 'number', remark: null },
    { key_name: 'purchase_approval_threshold', value: '5000', label: '审批阈值', type: 'number', remark: null },
    { key_name: 'company_logo', value: 'data:image/png;base64,AAA', label: 'Logo', type: 'image', remark: null },
  ]
  const service = loadModule('backend/src/modules/settings/settings.service.js', {
    '../../config/db': {
      pool: {
        async query() {
          return [dbRows]
        },
      },
    },
  })

  const { list, map } = await service.getAll()
  assert.deepEqual(list.map(r => r.key_name), ['company_name', 'default_warehouse', 'price_rate_a', 'company_logo'])
  assert.equal(map.company_name.value, '极序科技')
  assert.equal(map.company_logo.value, '')
  assert.equal(map.code_prefix_sale, undefined)
  assert.equal(map.low_stock_threshold, undefined)
  assert.equal(map.inbound_putaway_timeout_hours, undefined)
  assert.equal(map.purchase_approval_threshold, undefined)
})

test('settings.service.updateMany 忽略停用项、校验邮箱/加价率/默认仓库并拒绝覆盖 Logo 或未知键', async () => {
  const knownRows = [
    { key_name: 'company_name', type: 'text' },
    { key_name: 'company_email', type: 'text' },
    { key_name: 'default_warehouse', type: 'warehouse' },
    { key_name: 'price_rate_a', type: 'number' },
    { key_name: 'code_prefix_sale', type: 'text' },
    { key_name: 'low_stock_threshold', type: 'number' },
    { key_name: 'company_logo', type: 'image' },
  ]
  const writes = []
  const query = async (sql, params) => {
    if (sql.includes('SELECT key_name, type FROM sys_settings')) return [knownRows]
    if (sql.includes('FROM inventory_warehouses')) return params[0] === 5 ? [[{ id: 5 }]] : [[]]
    if (/^\s*UPDATE sys_settings/.test(sql)) {
      writes.push(params)
      return [{ affectedRows: 1 }]
    }
    throw new Error(`Unexpected query: ${sql}`)
  }
  const conn = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    query,
  }
  const service = loadModule('backend/src/modules/settings/settings.service.js', {
    '../../config/db': { pool: { query, getConnection: async () => conn } },
  })

  await service.updateMany({
    company_name: '极序供应链',
    company_email: 'ops@flowcube.cn',
    default_warehouse: '5',
    price_rate_a: '20',
    code_prefix_sale: 'HACK',
    low_stock_threshold: '999',
  })
  assert.deepEqual(writes.map(w => w[1]), ['company_name', 'company_email', 'default_warehouse', 'price_rate_a'])

  await assert.rejects(
    () => service.updateMany({ company_email: 'not-an-email' }),
    err => err.code === 'SETTINGS_EMAIL_INVALID',
  )
  await assert.rejects(
    () => service.updateMany({ price_rate_a: '1500' }),
    err => err.code === 'SETTINGS_PRICE_RATE_INVALID',
  )
  await assert.rejects(
    () => service.updateMany({ default_warehouse: '999' }),
    err => err.code === 'SETTINGS_WAREHOUSE_INVALID',
  )
  await assert.rejects(
    () => service.updateMany({ company_logo: 'data:image/png;base64,xxx' }),
    err => err.code === 'SETTINGS_KEY_SPECIAL',
  )
  await assert.rejects(
    () => service.updateMany({ unknown_evil_key: '1' }),
    err => err.code === 'SETTINGS_KEY_NOT_ALLOWED',
  )
})

test('users.routes PUT /me 严格拒绝提权字段并放行合法个人资料', () => {
  const noop = () => {}
  const routes = loadModule('backend/src/modules/users/users.routes.js', {
    './users.controller': new Proxy({}, { get: () => noop }),
    '../../middleware/auth': { authMiddleware: noop, requirePermission: () => noop },
  })
  const mePutLayer = routes.stack.find(layer => layer.route?.path === '/me' && layer.route.methods.put)
  assert.ok(mePutLayer, '应注册 PUT /me 路由')
  const validateMw = mePutLayer.route.stack[0].handle

  for (const forbidden of [
    { realName: '张三', roleId: 1 },
    { realName: '张三', isActive: 1 },
    { realName: '张三', allowSelfApprove: 1 },
    { realName: '张三', username: 'admin' },
    { realName: '张三', departmentId: 2 },
  ]) {
    let statusCode = null
    let nextCalled = false
    const res = {
      status(code) { statusCode = code; return this },
      json() { return this },
    }
    validateMw({ body: forbidden }, res, () => { nextCalled = true })
    assert.equal(statusCode, 400, `应拒绝包含提权字段的请求: ${JSON.stringify(forbidden)}`)
    assert.equal(nextCalled, false)
  }

  let nextCalled = false
  const res = { status() { return this }, json() { return this } }
  validateMw(
    { body: { realName: '张三', phone: '13800138000', email: 'zs@example.com', jobTitle: '销售经理', bio: '专注华南业务' } },
    res,
    () => { nextCalled = true },
  )
  assert.equal(nextCalled, true)
})

test('users.controller.uploadMyAvatar 拒绝 SVG 与伪造魔数，并按 req.user.userId 绑定本人', async () => {
  const calls = []
  const controller = loadModule('backend/src/modules/users/users.controller.js', {
    './users.service': {
      updateMyAvatar: async (id, dataUrl) => {
        calls.push({ id, dataUrl })
        return { hasAvatar: true, avatarUpdatedAt: '2026-12-04 02:00:00' }
      },
    },
    '../../utils/response': {
      successResponse: (res, data, message) => ({ res, data, message }),
    },
  })

  const runUpload = (file) => new Promise((resolve) => {
    const req = { user: { userId: 42 }, file }
    const res = {}
    controller.uploadMyAvatar(req, res, (err) => resolve({ err }))
      .then((out) => resolve({ out }))
      .catch((err) => resolve({ err }))
  })

  const svgRes = await runUpload({
    mimetype: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
  })
  assert.equal(svgRes.err?.code, 'AVATAR_MAGIC_BYTES_MISMATCH')

  const fakePngRes = await runUpload({
    mimetype: 'image/png',
    buffer: Buffer.from('not-a-real-png-buffer'),
  })
  assert.equal(fakePngRes.err?.code, 'AVATAR_MAGIC_BYTES_MISMATCH')

  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const okRes = await runUpload({ mimetype: 'image/png', buffer: validPng })
  assert.equal(okRes.err, undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 42)
  assert.match(calls[0].dataUrl, /^data:image\/png;base64,/)
})
