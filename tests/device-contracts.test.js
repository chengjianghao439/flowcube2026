'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { z } = require('../backend/node_modules/zod')
const { loader } = require('./helpers/offlineModuleLoader')
const { offlineRouteAccess } = require('./helpers/offlineRouteAccess')

const source = name => require.resolve('../backend/src/' + name)
const generated = path.resolve(__dirname, '../frontend/src/generated/device-contracts.ts')
const version1 = { schemaVersion: 1, sharedPdaWarehouse: false, disabledPdaDelete: false, printerAreas: false }

// 让真实认证、路由、仓库范围和设备更新跑到 SQL 边界。合成账号仅限仓 8。
function devices(permissions = ['pda.device.manage']) {
  const { auth, headers } = offlineRouteAccess(permissions)
  const row = { id: 5, device_name: '原名', warehouse_id: 8 }
  const writes = []
  const conn = {
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async query(sql, params) {
      if (/FROM pda_devices .*FOR UPDATE/.test(sql)) return [[{ ...row }]]
      if (/FROM inventory_warehouses/.test(sql)) return [[{ id: 8 }]]
      assert.match(sql, /^UPDATE pda_devices SET device_name/)
      writes.push(params)
      ;[row.device_name, row.warehouse_id] = params
      return [{ affectedRows: 1 }]
    },
  }
  const pool = {
    async getConnection() { return conn },
    async query(sql) {
      assert.match(sql, /FROM pda_devices d/)
      return [[{ ...row }]]
    },
  }
  const load = loader(new Map([
    [source('middleware/auth'), auth], [source('config/db'), { pool }],
    [source('utils/AppError'), require('../backend/src/utils/AppError')],
    [source('utils/operationRequest'), {}], [source('config/env'), { env: {} }],
    [source('utils/errorTracking'), { initializeErrorTracking() {} }], [source('utils/logger'), { warn() {} }],
  ]))
  const router = load(source('modules/pda-devices/pda-devices.routes'))
  const errorHandler = load(source('middleware/errorHandler'))
  const send = (method, body) => new Promise((resolve, reject) => {
    // 审计日志由外层处理，此处只验证设备的写入契约。
    const req = { url: method === 'POST' ? '/' : '/5', method, headers, body, operationLogStarted: true }
    const res = {
      status(status) { this.statusCode = status; return this },
      json(payload) { resolve({ status: this.statusCode, ...payload }) },
    }
    router.handle(req, res, err => {
      if (err?.isOperational || err?.name === 'ZodError') errorHandler(err, req, res, reject)
      else reject(err ?? new Error('设备路由未命中'))
    })
  })
  return { send, writes, load, router }
}

test('设备路由直接复用生成传输类型的定义，名称裁剪后校验长度', () => {
  const { load, router } = devices()
  const { createSchema, updateSchema } = load(source('modules/pda-devices/pda-devices.schema'))
  for (const [method, routePath, schema] of [['post', '/', createSchema], ['put', '/:id', updateSchema]]) {
    const route = router.stack.find(layer => layer.route?.path === routePath && layer.route.methods[method]).route
    assert.ok(route.stack.some(layer => layer.handle.__zodSchema === schema))
    const name = '甲'.repeat(128)
    assert.deepEqual(schema.parse({ deviceName: ' ' + name + ' ', warehouseId: null }), { deviceName: name, warehouseId: null })
    assert.deepEqual(schema.parse({ deviceName: ' 甲 ', warehouseId: 8 }), { deviceName: '甲', warehouseId: 8 })
    for (const [deviceName, message] of [['  ', '设备名称不能为空'], [name + '乙', '设备名称过长']]) {
      const result = schema.safeParse({ deviceName, warehouseId: 8 })
      assert.equal(result.error?.issues[0].message, message)
    }
  }
  assert.deepEqual(updateSchema.parse({}), {})
  assert.deepEqual(updateSchema.parse({ warehouseId: null }), { warehouseId: null })
})

test('创建缺少仓库及两条路由的非法仓库都返回原 400，不能隐式登记共用设备', async () => {
  const { send, writes } = devices()
  assert.deepEqual(await send('POST', { deviceName: '甲' }), {
    status: 400, success: false, code: 'VALIDATION_ERROR', data: null, message: '请选择所属仓库或不限仓作业',
  })
  for (const method of ['POST', 'PUT']) {
    for (const warehouseId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '', '8', false, {}]) {
      const result = await send(method, { deviceName: '甲', warehouseId })
      assert.equal(result.status, 400)
      assert.equal(result.code, 'VALIDATION_ERROR')
    }
  }
  assert.deepEqual(writes, [])
})

test('只改名沿用原仓，显式 null 必须先有管理权且不受限仓约束', async () => {
  const { send, writes } = devices()
  const renamed = await send('PUT', { deviceName: ' 乙 ' })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.data.warehouseId, 8)
  const viewer = devices(['pda.device.view'])
  for (const method of ['POST', 'PUT']) {
    const body = { deviceName: '乙', warehouseId: null }
    const denied = await send(method, body)
    assert.equal(denied.status, 403)
    assert.equal(denied.code, 'WAREHOUSE_SCOPE_DENIED')
    const forbidden = await viewer.send(method, body)
    assert.equal(forbidden.status, 403)
    assert.equal(forbidden.code, 'PERMISSION_DENIED')
  }
  assert.deepEqual(writes, [['乙', 8, 5]])
  assert.deepEqual(viewer.writes, [])
})

test('服务端能力只接受完整的协议 1 和布尔字段，拒绝未知字段', () => {
  const { clientCapabilitiesSchema } = require('../backend/src/modules/system/client-capabilities.schema')
  assert.deepEqual(clientCapabilitiesSchema.parse(version1), version1)
  for (const invalid of [{ schemaVersion: 1 }, { ...version1, schemaVersion: 2 }, { ...version1, schemaVersion: '1' },
    { ...version1, sharedPdaWarehouse: 'true' }, { ...version1, disabledPdaDelete: 1 }, { ...version1, printerAreas: null },
    { ...version1, extra: true }]) {
    assert.equal(clientCapabilitiesSchema.safeParse(invalid).success, false)
  }
})

test('服务端缓存前校验能力，校验失败沿用 503 且可重试', async () => {
  const schemaPath = source('modules/system/client-capabilities.schema')
  const schema = require(schemaPath)
  let invalid = true
  const load = loader(new Map([
    [source('config/db'), { pool: { async query() { return [[]] } } }],
    [schemaPath, {
      ...schema,
      clientCapabilitiesSchema: { parse(data) {
        return schema.clientCapabilitiesSchema.parse(invalid ? { ...data, extra: true } : data)
      } },
    }],
  ]))
  const { getClientCapabilities } = load(source('modules/system/client-capabilities'))
  await assert.rejects(getClientCapabilities(), { statusCode: 503, code: 'CLIENT_CAPABILITIES_UNAVAILABLE' })
  invalid = false
  assert.deepEqual(await getClientCapabilities(), version1)
})

test('生成文件逐字校验，任一端删除可空类型或仅改换行都必须失败', () => {
  const generator = require.resolve('../scripts/generate-device-contracts.cjs')
  const { checkDeviceContracts } = require(generator)
  const text = fs.readFileSync(generated, 'utf8')
  assert.doesNotMatch(text, /secret/i)
  const drift = text.replace('warehouseId: number | null', 'warehouseId: number')
  assert.notEqual(text, drift)
  assert.doesNotThrow(() => checkDeviceContracts(text))
  assert.throws(() => checkDeviceContracts(drift), /device-contracts\.ts/)
  assert.throws(() => checkDeviceContracts(text + '\n'), /device-contracts\.ts/)

  // 反向替换后端定义，证明生成器实时读取 schema，不依赖写死的类型文本。
  const schemaPath = source('modules/pda-devices/pda-devices.schema')
  const { createSchema, updateSchema } = require(schemaPath)
  const load = loader(new Map([[schemaPath, {
    createSchema: createSchema.extend({ warehouseId: createSchema.shape.warehouseId.unwrap() }),
    updateSchema,
  }]]))
  const changed = load(generator)
  assert.throws(() => changed.checkDeviceContracts(text), /device-contracts\.ts/)
  assert.doesNotThrow(() => changed.checkDeviceContracts(drift))
})

test('生成器遇到没有准确映射的字段时拒绝生成，不放宽类型', () => {
  const { renderType } = require('../scripts/generate-device-contracts.cjs')
  for (const unsupported of [z.array(z.string()), z.enum(['a', 'b']), z.unknown(), z.object({}), z.any()]) {
    assert.throws(() => renderType('Example', z.object({ field: unsupported }), 'input'), /Example\.field/)
  }
})
