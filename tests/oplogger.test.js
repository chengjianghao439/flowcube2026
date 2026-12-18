#!/usr/bin/env node
'use strict'

/**
 * opLogger 敏感字段清理纯函数测试（无需 DB）。
 *   node tests/oplogger.test.js
 *
 * 重点锁住三类漏网：snake_case 变体（device_secret）、camelCase（deviceSecret）、
 * 幂等键（idempotency-key）——它们此前会让 PDA 设备密钥明文落库。
 */

const path = require('path')

// 纯函数夹具只安装禁止调用的数据库边界，不执行真实配置。
const offlineDbPath = require.resolve('../backend/src/config/db')
let unexpectedDbCalls = 0
function unexpectedDbCall() {
  unexpectedDbCalls++
  throw new Error('Pure fixture must not call the database')
}
require.cache[offlineDbPath] = { id: offlineDbPath, filename: offlineDbPath, loaded: true, exports: {
  pool: { query: unexpectedDbCall, execute: unexpectedDbCall, getConnection: unexpectedDbCall },
} }
require('node:test').after(() => assert.equal(unexpectedDbCalls, 0, 'No swallowed DB calls in pure fixture'))
const assert = require('assert')


const {
  sanitizeBody,
  isSensitiveKey,
  SENSITIVE_FIELDS,
  shouldRecordOperation,
} = require(path.resolve(__dirname, '../backend/src/middleware/opLogger'))

const results = []
let failures = 0
function check(desc, fn) {
  try { fn(); results.push(`  ✓ ${desc}`) }
  catch (e) { failures += 1; results.push(`  ✗ ${desc}\n      ${e.message}`) }
}

check('成功心跳和空领取不记成操作，失败与实际领取仍记录', () => {
  assert.strictEqual(shouldRecordOperation('POST', '/api/printers/client-heartbeat', 200, { success: true }), false)
  assert.strictEqual(shouldRecordOperation('POST', '/api/printers/client-heartbeat', 403, { success: false }), true)
  assert.strictEqual(shouldRecordOperation('POST', '/api/print-jobs/claim-client', 200, { success: true, data: [] }), false)
  assert.strictEqual(shouldRecordOperation('POST', '/api/print-jobs/claim-client', 200, { success: true, data: [{ id: 12 }] }), true)
  assert.strictEqual(shouldRecordOperation('POST', '/api/print-jobs/claim-client', 500, { success: false }), true)
  assert.strictEqual(shouldRecordOperation('POST', '/api/print-jobs', 201, { success: true, data: { id: 12 } }), true)
})

// ── snake_case / camelCase 双命名统一清洗 ─────────────────────────────────────
check('PDA 设备密钥 snake_case 与 camelCase 均被清洗', () => {
  const out = sanitizeBody({ device_secret: 'x', deviceSecret: 'y' })
  assert.strictEqual(out.device_secret, '***')
  assert.strictEqual(out.deviceSecret, '***')
})
check('会话令牌 snake_case 与 camelCase 均被清洗', () => {
  const out = sanitizeBody({ session_token: 'a', sessionToken: 'b' })
  assert.strictEqual(out.session_token, '***')
  assert.strictEqual(out.sessionToken, '***')
})
check('幂等键（含连字符形式）被清洗', () => {
  const out = sanitizeBody({ 'idempotency-key': 'k' })
  assert.strictEqual(out['idempotency-key'], '***')
})
check('原始密码族字段继续被清洗', () => {
  const out = sanitizeBody({ password: 'p', oldPassword: 'o', newPassword: 'n' })
  assert.strictEqual(out.password, '***')
  assert.strictEqual(out.oldPassword, '***')
  assert.strictEqual(out.newPassword, '***')
})

// ── 误伤防护：普通业务字段不得被清洗 ──────────────────────────────────────────
check('普通字段原样保留', () => {
  const out = sanitizeBody({ deviceCode: 'DEV001', warehouseId: 3, qty: 12 })
  assert.strictEqual(out.deviceCode, 'DEV001')
  assert.strictEqual(out.warehouseId, 3)
  assert.strictEqual(out.qty, 12)
})
check('含 "secret" 子串的业务字段不受影响（精确键匹配，不做子串匹配）', () => {
  const out = sanitizeBody({ barcode_prefix: 'SECRET-CODE' })
  assert.strictEqual(out.barcode_prefix, 'SECRET-CODE')
})

// ── 结构递归 ──────────────────────────────────────────────────────────────────
check('嵌套对象内敏感键被递归清洗', () => {
  const out = sanitizeBody({ device: { device_secret: 's' }, note: 'hi' })
  assert.strictEqual(out.device.device_secret, '***')
  assert.strictEqual(out.note, 'hi')
})
check('数组元素被递归清洗', () => {
  const out = sanitizeBody([{ password: 'p' }, { session_token: 't' }])
  assert.strictEqual(out[0].password, '***')
  assert.strictEqual(out[1].session_token, '***')
})

// ── 空值防护 ──────────────────────────────────────────────────────────────────
check('null / undefined / 非对象原样返回', () => {
  assert.strictEqual(sanitizeBody(null), null)
  assert.strictEqual(sanitizeBody(undefined), undefined)
  assert.strictEqual(sanitizeBody('plain'), 'plain')
  assert.strictEqual(sanitizeBody(42), 42)
})

// ── isSensitiveKey 直接断言 ───────────────────────────────────────────────────
check('SENSITIVE_FIELDS 集包含全部目标键', () => {
  for (const k of ['password', 'deviceSecret', 'sessionToken', 'idempotencyKey', 'secret', 'token']) {
    assert.ok(SENSITIVE_FIELDS.has(k), `缺少 ${k}`)
  }
})
check('snake_case 归一化判定正确', () => {
  assert.strictEqual(isSensitiveKey('device_secret'), true)
  assert.strictEqual(isSensitiveKey('session_token'), true)
  assert.strictEqual(isSensitiveKey('idempotency_key'), true)
  assert.strictEqual(isSensitiveKey('device_code'), false)
})

console.log('opLogger 敏感字段测试：')
console.log(results.join('\n'))
if (failures > 0) { console.error(`\n${failures} 个断言失败`); process.exit(1) }
console.log(`\n全部通过（${results.length} 项）`)

const { test } = require('node:test')
const { EventEmitter } = require('node:events')
const { loader } = require('./helpers/offlineModuleLoader')
const source = name => require.resolve('../backend/src/' + name)

function auditFixture({ updateFails = false } = {}) {
  const inserts = [], updates = [], errors = []
  let released = 0
  const load = loader(new Map([
    [source('modules/assistant/assistant.service'), {}],
    [source('modules/assistant/draft-export'), {}],
    [source('utils/logger'), { error: (...args) => errors.push(args) }],
    [source('config/db'), { pool: {
      async query(sql, args) {
        assert.match(sql, /INSERT INTO operation_logs/)
        inserts.push(args)
        return [{ insertId: inserts.length }]
      },
      async getConnection() {
        return {
          async query(sql, args) {
            assert.match(sql, /UPDATE operation_logs/)
            updates.push(args)
            if (updateFails) throw Error('synthetic-log-failure')
            return [{ affectedRows: 1 }]
          },
          release() { released++ },
        }
      },
    } }],
  ]))
  const opLogger = load(source('middleware/opLogger'))
  const { createAssistantController } = load(source('modules/assistant/assistant.controller'))
  const { lifecycle } = load(source('utils/runtimeLifecycle'))
  async function start(originalUrl, baseUrl, body) {
    const req = { originalUrl, baseUrl, body, method: 'POST', user: { userId: 7, username: '合成' }, params: { id: 'fixture' } }
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200, chunks: [], setHeader() {},
      write(value) { this.chunks.push(value) },
      json(body) { this.end(); return body },
      end() { this.writableEnded = true },
    })
    await new Promise((resolve, reject) => opLogger(req, res, err => err ? reject(err) : resolve()))
    return { req, res }
  }
  async function stream(dispatch) {
    const { req, res } = await start('/api/assistant/sessions/fixture/turns/stream', '/api/assistant')
    await createAssistantController({ dispatch: (...args) => dispatch(res, ...args) }).turnStream(req, res)
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(res.listenerCount('close'), 0)
    assert.strictEqual(released, updates.length)
    assert.strictEqual(inserts[0][7], null)
    return res.chunks.join('')
  }
  return { start, stream, inserts, updates, errors, lifecycle }
}

test('操作日志按应用注册的完整模块段分类，不将 PDA 设备或供应商退款记作其他业务', async () => {
  const fs = require('node:fs')
  const app = fs.readFileSync(source('app'), 'utf8')
  const mounts = new Set(Array.from(app.matchAll(/app\.use\('(\/api\/[\w-]+)',\s+require\('\.\/modules\//g), match => match[1]))
  assert.ok(mounts.has('/api/pda-devices') && mounts.has('/api/supplier-refunds'))
  const f = auditFixture()
  for (const base of mounts) {
    const { res } = await f.start(base + '/example?keyword=test', base)
    assert.strictEqual(f.inserts.at(-1)[5], base === '/api/disposals' ? 'disposal' : base.slice(5))
    res.json({ success: false })
  }
  for (const [path, mount, expected] of [
    ['/api/pda-devices/3/reset-secret', undefined, 'pda-devices'],
    ['/API/PDA-DEVICES', '/API/PDA-DEVICES', 'pda-devices'],
    ['/api/pda-extra', undefined, 'system'],
    ['/api/pda/device', '/api/pda', 'pda'],
    ['/api/alias/3', '/api/sale', 'sale'],
  ]) {
    const { res } = await f.start(path, mount)
    assert.strictEqual(f.inserts.at(-1)[5], expected)
    res.json({ success: false })
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.strictEqual(f.updates.length, f.inserts.length)
  assert.strictEqual(f.errors.length, 0)
})

test('小满流式完成、失败与排空只补记一次，保留业务卡片状态与原事件', async () => {
  for (const outcome of ['done', 'implicit', 'error', 'drain', 'mixed']) {
    const f = auditFixture()
    const events = await f.stream(async (res, req, { emit, signal }) => {
      if (outcome === 'done') emit('done', { success: true, data: {} })
      if (outcome === 'error') throw Object.assign(Error('合成拒绝'), { statusCode: 403 })
      if (outcome === 'drain') {
        f.lifecycle.beginDrain()
        assert.ok(signal.aborted)
      }
      if (outcome === 'mixed') return { results: [{ status: 'succeeded' }, { status: 'failed' }] }
      return {}
    })
    const code = outcome === 'error' ? 403 : outcome === 'drain' ? 503 : 200
    assert.strictEqual((events.match(/event: (done|error)\n/g) || []).length, 1)
    assert.match(events, code === 200 ? /event: done/ : /event: error/)
    if (outcome === 'mixed') assert.match(events, /"status":"failed"/)
    assert.deepStrictEqual(f.updates, [[7, '合成', code, null, 1]])
    assert.strictEqual(f.errors.length, 0)
  }
})

test('小满断线未返回终态时保留待确认，日志补写失败不伪造第二个错误事件', async () => {
  const lost = auditFixture()
  const interrupted = await lost.stream(async (res, req, { signal }) => {
    res.destroyed = true
    res.emit('close')
    assert.ok(signal.aborted)
    return { status: 'result_unknown' }
  })
  assert.doesNotMatch(interrupted, /event: (done|error)/)
  assert.deepStrictEqual(lost.updates, [])
  const unavailable = auditFixture({ updateFails: true })
  const completed = await unavailable.stream(async () => ({}))
  assert.match(completed, /event: done/)
  assert.doesNotMatch(completed, /event: error/)
  assert.strictEqual(unavailable.updates.length, 1)
  assert.strictEqual(unavailable.errors.length, 1)
})

test('小满已发送错误事件后不再发送隐式成功，也不重复补写状态', async () => {
  const f = auditFixture()
  const text = await f.stream(async (res, req, { emit }) => {
    emit('error', { status: 409, message: '合成冲突' })
    return {}
  })
  assert.match(text, /event: error/)
  assert.doesNotMatch(text, /event: done/)
  assert.deepStrictEqual(f.updates, [[7, '合成', 409, null, 1]])
})

test('两条打印轮询按 Express 等价路径免记成功心跳和空领取，其他操作保留原路径与身份', async () => {
  const heartbeat = '/api/printers/client-heartbeat'
  const claim = '/api/print-jobs/claim-client'
  const empty = { success: true, data: [] }
  const cases = [
    [heartbeat + '/?state=1', 200, { success: true }, false],
    [heartbeat.toUpperCase(), 200, { success: true }, false],
    [claim + '/', 200, empty, false],
    [claim.toUpperCase() + '/?state=1', 200, empty, false],
    [claim.toUpperCase() + '/', 200, { success: true, data: [{ id: 12 }] }, true],
    [claim + '/', 200, { success: true, data: null }, true],
    [claim + '/', 200, { success: false, data: [] }, true],
    [heartbeat + '/', 403, { success: false }, true],
    [claim + '//', 404, empty, true],
    [claim + '/other', 200, empty, true],
    [claim + '%2F', 200, empty, true],
  ]
  for (const [url, status, body, logged] of cases) {
    const f = auditFixture()
    const { res } = await f.start(url)
    res.statusCode = status
    res.json(body)
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(res.writableEnded, url)
    assert.equal(f.inserts.length, Number(logged), url)
    if (logged) {
      const [row] = f.inserts
      assert.equal(row[0], 7)
      assert.equal(row[4], url.split('?')[0])
      assert.equal(row[7] ?? f.updates[0][2], status)
    } else assert.equal(f.updates.length, 0)
  }
  for (const url of [heartbeat, claim + '/', claim + '//', claim + '%2F']) {
    assert.equal(shouldRecordOperation('PUT', url, 200, empty), true)
  }
  assert.equal(shouldRecordOperation('POST', claim + '//', 200, empty), true)
})

test('错误上报不复制正文到操作审计，保留身份、动作与最终状态，其他业务照常记录', async () => {
  const body = { message: '合成错误', url: 'https://fixture.invalid/#/products?keyword=private', stack: 'synthetic' }
  for (const [url, status, omit] of [
    ['/api/system/error-report', 200, true],
    ['/API/System/ERROR-REPORT/?source=private', 400, true],
    ['/api/system/error-report-extra', 404, false],
    ['/api/system/error-report//', 404, false],
    ['/api/system/error-report%2F', 404, false],
    ['/api/products', 201, false],
    ['/api/finance/accounts', 400, true],
  ]) {
    const f = auditFixture()
    const { req, res } = await f.start(url, undefined, body)
    assert.strictEqual(req.body, body)
    assert.strictEqual(f.inserts.length, 1)
    const [actor, name, action, method, path, , stored, pending] = f.inserts[0]
    assert.strictEqual(actor, 7)
    assert.strictEqual(name, '合成')
    assert.strictEqual(method, 'POST')
    assert.strictEqual(path, url.split('?')[0])
    assert.strictEqual(action, 'POST ' + path)
    assert.strictEqual(stored, omit ? null : JSON.stringify(body), path)
    assert.strictEqual(pending, null)
    res.statusCode = status
    res.json({ success: status < 400 })
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(res.writableEnded)
    assert.deepStrictEqual(f.updates, [[7, '合成', status, null, 1]])
    assert.strictEqual(f.errors.length, 0)
  }
})

test('新旧错误上报均按页面定位，诊断保留错误和堆栈，不含搜索词、动态编号或本机路径', async () => {
  const logs = []
  const load = loader(new Map([
    [source('utils/operationRequest'), {}],
    [source('modules/packages/packages.receipt-guard'), {}],
    [source('utils/logger'), { error: (...args) => logs.push(args) }],
  ]))
  const { reportError } = load(source('modules/system/system.controller'))
  for (const [url, page] of [
    ['https://fixture.invalid/?outer=private#/products?keyword=private', '/products'],
    ['file:///Users/private/index.html#/settings/print-templates/572?search=private', '/settings/print-templates'],
    ['https://fixture.invalid/#/assistant/sessions/00000000-0000-4000-8000-000000000002', '/assistant'],
    ['https://fixture.invalid/#/assistant/sessions/private?keyword=private', '/assistant'],
    ['https://fixture.invalid/#/pda/receive/572?barcode=private', '/pda/receive'],
    ['/pda/sort/bin/572', '/pda/sort/bin'],
    ['/payments/ledger/customer/572', '/payments/ledger/customer'],
    ['/products/a%2Fprivate', '/products'],
    ['file:///Users/private/index.html', '/'],
    ['/reports/reconciliation/payable', '/reports/reconciliation/payable'],
    ['/403?ref=private', '/403'],
    ['private-label', '/'],
    ['/products', '/products'],
  ]) {
    const body = { url, message: '合成渲染错误', stack: 'at Demo (demo.js:10:4)', componentStack: 'at SyntheticPage' }
    const res = { status(n) { this.statusCode = n; return this }, json(data) { this.sent = data } }
    await reportError({ body }, res, assert.fail)
    assert.strictEqual(body.url, url)
    assert.strictEqual(res.statusCode, 200)
    assert.deepStrictEqual(res.sent, { success: true, data: null, message: '已记录' })
    assert.deepStrictEqual(logs.splice(0), [['[frontend-error] ' + body.message, {
      url: page, stack: body.stack, componentStack: body.componentStack,
    }, { module: 'frontend' }]])
  }
})
