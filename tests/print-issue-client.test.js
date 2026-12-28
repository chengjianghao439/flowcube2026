'use strict'

// 直接执行前端实际提交、查询与恢复代码。仅替换浏览器存储、通信和会话边界，无打印消费者。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const ts = require(path.resolve('frontend/node_modules/typescript'))
const compiled = new Map()
const digest = body => crypto.createHash('sha256').update(body).digest('hex')
const script = file => {
  if (compiled.has(file)) return compiled.get(file)
  const filename = path.resolve(__dirname, '../frontend/src/' + file + '.ts')
  const program = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const result = new vm.Script(program.outputText, { filename })
  compiled.set(file, result)
  return result
}
function application() {
  const local = new Map()
  const posts = []
  const reads = []
  const probes = []
  const auth = { user: { id: 17 }, token: 'synthetic', sessionGeneration: 2 }
  const defaults = { baseURL: '/same' }
  const state = {
    send: async () => ({ queued: true, jobId: 101, content: 'label-body-private' }),
    probe: async () => ({ status: 'not_found', printIssueVersion: 1, data: null }),
    lookup: async () => ({ status: 'not_found', printIssueVersion: 1 }),
    wake: 0, locks: true,
  }
  let tail = Promise.resolve()
  const locks = { request(_name, run) {
    const result = tail.then(run)
    tail = result.catch(() => {})
    return result
  } }
  const payloadClient = {
    async post(url, body, options) {
      const key = options.headers['X-Request-Key']
      assert.match(key, /^reprint-v2-\d{13}-/)
      assert.equal(options._erpApiFallbackTried, true)
      posts.push({ url, body, options, key })
      return state.send(url, body, options)
    },
    async get(url, options) {
      assert(options._erpApiFallbackTried)
      if (!posts.some(sent => url.endsWith('/' + sent.key))) {
        probes.push({ url, options })
        return state.probe(url, options)
      }
      reads.push({ url, options })
      return state.lookup(url, options)
    },
  }
  function open() {
    const deps = {
      '@/api/client': { default: { defaults }, payloadClient }, './client': { payloadClient },
      '@/store/authStore': { useAuthStore: { getState: () => auth } },
      '@/lib/desktopLocalPrint': { desktopLocalPrintRequestHeaders: () => ({ 'X-Flowcube-Desktop-Local-Print': '1' }) },
      '@tanstack/react-query': { useMutation: opts => opts },
      '@/lib/printQueue': { triggerPrintPoll() { state.wake++ } },
      '@/components/layout/SectionVisibilityContext': {},
    }
    function load(file) {
      const module = { exports: {} }
      script(file).runInNewContext({
        module, exports: module.exports, URL, TextEncoder, Error,
        crypto: crypto.webcrypto,
        window: { location: { href: 'https://synthetic.invalid/' } },
        navigator: { locks: state.locks ? locks : null },
        localStorage: { getItem: k => local.get(k) || null, setItem: (k, v) => local.set(k, v) },
        sessionStorage: { getItem: () => null },
        require(name) { assert(Object.hasOwn(deps, name), name); return deps[name] },
      }, { timeout: 800 })
      return module.exports
    }
    deps['@/lib/requestKey'] = load('lib/requestKey')
    deps['@/api/operation-requests'] = load('api/operation-requests')
    deps['@/lib/printReprintIntent'] = load('lib/printReprintIntent')
    const bins = load('api/sorting-bins')
    const hook = load('hooks/usePrinters').useTestPrintPrinter()
    return {
      single: bins.printSortingBinLabelApi,
      batch: bins.printSortingBinLabelsApi,
      async test(id) { const result = await hook.mutationFn(id); hook.onSuccess(result); return result },
    }
  }
  function status(action, ids, result, forcedHash) {
    const hash = digest(JSON.stringify({ action, ids }))
    return { status: 'success', printIssueVersion: 1, data: { action, version: 1, result, fingerprint: forcedHash || hash } }
  }
  return { open, local, posts, reads, probes, auth, defaults, state, status }
}
const lost = async () => { throw Error('response lost') }
const batchReceipt = { total: 2, queuedCount: 1, unprintableCount: 1, jobIds: [8] }

for (const offset of [-310000, 310000, 0]) {
  test('新标签意图先核对服务器时间与最终请求键，丢响应后保留原键，模拟偏差 ' + offset, async () => {
    const f = application()
    const server = Date.now() + offset
    f.state.probe = async () => ({ status: 'not_found', data: null, printIssueVersion: 1, printIssueTimeMs: server })
    f.state.send = lost
    await assert.rejects(f.open().single(12), /lost/)
    const original = f.posts[0].key
    assert.equal(f.probes.length, offset ? 2 : 1)
    assert.ok(Math.abs(Number(original.split('-')[2]) - server) < 30000)
    assert.ok(f.probes.at(-1).url.endsWith('/' + original))
    f.state.send = async () => ({ queued: true, jobId: 101 })
    f.state.lookup = async () => ({ status: 'not_found', data: null, printIssueVersion: 1, printIssueTimeMs: server + 600000 })
    await f.open().single(12)
    assert.equal(f.posts.length, 2)
    assert.equal(f.posts[1].key, original)
  })
}

test('新协议的校时时间如有提供必须是整数毫秒，异常值不保存和投递', async () => {
  for (const value of ['not-a-time', String(Date.now()), true, Date.now() + 0.5, 99]) {
    const f = application()
    f.state.probe = async () => ({ status: 'not_found', printIssueVersion: 1, printIssueTimeMs: value })
    await assert.rejects(f.open().single(12), /核对打印服务时间/)
    assert.equal(f.posts.length, 0)
    assert.equal(f.local.size, 0)
  }
})

test('首次校时后仍无法核对新键时不写意图不提交', async () => {
  for (const second of [{ status: 'success' }, { status: 'not_found', printIssueVersion: 1, printIssueTimeMs: Date.now() }, { status: 'not_found' }]) {
    const f = application()
    f.state.probe = async () => f.probes.length === 1
      ? { status: 'not_found', data: null, printIssueVersion: 1, printIssueTimeMs: Date.now() - 310000 }
      : second
    await assert.rejects(f.open().single(12), /核对/)
    assert.equal(f.posts.length, 0)
    assert.equal(f.local.size, 0)
  }
})

test('关页重开先查询原单格任务，成功后再次主动点击才用新键', async () => {
  const f = application()
  f.state.send = lost
  await assert.rejects(f.open().single(12), /lost/)
  const first = f.posts[0]
  assert.equal(first.options.headers['X-Flowcube-Desktop-Local-Print'], '1')
  assert.equal(first.options._authSessionGeneration, 2)
  assert.equal(first.options.baseURL, '/same')
  f.state.lookup = async () => f.status('print.sortingBin', [12], { queued: true, jobId: 7 })
  const existing = await f.open().single(12)
  assert.equal(existing.replayed, true)
  assert.equal(existing.jobId, 7)
  assert.equal(f.posts.length, 1)
  assert.equal(f.reads[0].url, '/system/request-status/' + first.key)
  assert.equal(f.reads[0].options.params.action, 'print.sortingBin')
  f.state.send = async () => ({ queued: true, jobId: 8, content: 'private-label', ackToken: 'private-ack' })
  assert.equal((await f.open().single(12)).jobId, 8)
  assert.notEqual(first.key, f.posts[1].key)
  assert.doesNotMatch([...f.local.values()].join(''), /private-|ackToken|content|synthetic/)
})

test('批量去重后乱序回查，旧服务查无不重投，确定新协议未入队才同键提交', async () => {
  const f = application()
  const page = f.open()
  f.state.send = lost
  await assert.rejects(page.batch([2, 1, 1]), /lost/)
  f.state.lookup = async () => ({ status: 'not_found' })
  await assert.rejects(page.batch([1, 2]), /无法确认/)
  assert.equal(f.posts.length, 1)
  f.state.lookup = async () => ({ status: 'not_found', printIssueVersion: 1 })
  f.state.send = async () => batchReceipt
  const result = await page.batch([1, 2])
  assert.equal(result.unprintableCount, 1)
  assert.equal(f.posts.length, 2)
  assert.equal(f.posts[0].key, f.posts[1].key)
  assert(f.reads.every(row => row.options.params.action === 'print.sortingBins'))
})

test('两个独立页面同时确认同一批，仅一次提交，批次信息能从安全元数据恢复', async () => {
  const f = application()
  f.state.send = async () => batchReceipt
  const first = f.open()
  const second = f.open()
  const replies = await Promise.all([first.batch([1, 2]), second.batch([2, 1])])
  assert.equal(f.posts.length, 1)
  assert.equal(replies.filter(r => r.replayed).length, 1)
  assert(replies.every(r => r.total === 2 && r.jobIds[0] === 8))
})

test('指定测试机先核对机号、任务号和模式，旧回执不再唤醒，明确新测试再提交', async () => {
  const f = application()
  f.state.send = lost
  await assert.rejects(f.open().test(42), /lost/)
  assert.equal(f.posts[0].url, '/printers/42/test-print')
  const record = { jobId: 7, printerId: 42, printMode: 'tspl_raw' }
  for (const bad of [{ printerId: 43 }, { jobId: 0 }, { printMode: 'other' }]) {
    f.state.lookup = async () => f.status('print.printerTest', [42], { ...record, ...bad })
    await assert.rejects(f.open().test(42), /无法确认/)
  }
  f.state.lookup = async () => f.status('print.printerTest', [42], record)
  assert.equal((await f.open().test(42)).printMode, 'tspl_raw')
  assert.equal(f.state.wake, 0)
  assert.equal(f.posts.length, 1)
  f.state.send = async () => ({ ...record, jobId: 8, online: false })
  assert.equal((await f.open().test(42)).jobId, 8)
  assert.notEqual(f.posts[0].key, f.posts[1].key)
  assert.equal(f.state.wake, 1)
})

test('回执指纹、批次数量和任务号要能相互核对，不可凭损坏回执再次提交', async () => {
  const f = application()
  f.state.send = lost
  await assert.rejects(f.open().batch([2, 1]), /lost/)
  for (const [patch, hash] of [
    [{}, '0'.repeat(64)], [{ total: 3 }], [{ queuedCount: 2, jobIds: [8, 8], unprintableCount: 0 }],
    [{ jobIds: [] }], [{ unprintableCount: -1 }], [{ jobIds: [-1] }],
  ]) {
    f.state.lookup = async () => f.status('print.sortingBins', [1, 2], { ...batchReceipt, ...patch }, hash)
    await assert.rejects(f.open().batch([1, 2]), /无法确认/)
  }
  assert.equal(f.posts.length, 1)
  f.state.lookup = async () => f.status('print.sortingBins', [1, 2], batchReceipt)
  assert.equal((await f.open().batch([1, 2])).replayed, true)
})

for (const change of ['generation', 'different-user', 'server']) {
  test('提交中身份变化，迟到原结果不可写给新页面 ' + change, async () => {
    const f = application()
    const started = Promise.withResolvers()
    const pending = Promise.withResolvers()
    f.state.send = () => { started.resolve(); return pending.promise }
    const result = f.open().test(2)
    await started.promise
    if (change === 'generation') f.auth.sessionGeneration++
    if (change === 'different-user') f.auth.user.id++
    if (change === 'server') f.defaults.baseURL = '/changed'
    pending.resolve({ jobId: 10, printerId: 2, printMode: 'driver' })
    assert.equal(await result, null)
    assert.equal(f.state.wake, 0)
    assert.equal(f.posts.length, 1)
    assert.equal(JSON.parse([...f.local.values()][0]).phase, 'pending')
  })
}

test('旧未知意图过期后禁止重建，无跨页锁不允许继续提交', async () => {
  const f = application()
  f.state.send = lost
  await assert.rejects(f.open().single(9), /lost/)
  const [key, raw] = [...f.local.entries()][0]
  const old = JSON.parse(raw)
  old.createdAt -= 8 * 86400000
  f.local.set(key, JSON.stringify(old))
  await assert.rejects(f.open().single(9), /过期/)
  f.state.locks = false
  await assert.rejects(f.open().single(10), /安全协调/)
  assert.equal(f.posts.length, 1)
})


const verifyQueue = /核对打印队列和现场纸张/
for (const [kind, action, run, ids, result] of [
  ['单格', 'print.sortingBin', page => page.single(12), [12], { queued: true, jobId: 41 }],
  ['批量', 'print.sortingBins', page => page.batch([2, 1]), [1, 2], batchReceipt],
  ['测试机', 'print.printerTest', page => page.test(42), [42], { printerId: 42, jobId: 42, printMode: 'zpl_raw' }],
]) {
  test('旧服务原件丢回包，升级查无仍然只可核对 ' + kind, async () => {
    const f = application()
    f.state.probe = async () => ({ status: 'not_found', data: null })
    f.state.send = lost
    await assert.rejects(run(f.open()), verifyQueue)
    assert.equal(f.probes.length, 1)
    assert.equal(f.posts.length, 1)
    assert.equal(f.probes[0].url, '/system/request-status/' + f.posts[0].key)
    assert.equal(f.probes[0].options.params.action, action)
    const [[storage, original]] = f.local
    assert.equal(JSON.parse(original).issueProtocolAtSubmit, 0)
    assert.equal(JSON.parse(original).phase, 'pending')
    // 旧系统曾受理但没有回执。即使服务升级、多次重开、真正提供查重能力，也不能据此补造原任务。
    f.state.probe = async () => ({ status: 'not_found', printIssueVersion: 1, data: null })
    f.state.send = async () => result
    for (const read of [lost, async () => ({ status: 'not_found' }), f.state.probe, f.state.probe]) {
      f.state.lookup = read
      await assert.rejects(run(f.open()), verifyQueue)
      assert.equal(f.local.get(storage), original)
      assert.equal(f.posts.length, 1)
      assert.equal(f.probes.length, 1)
      assert.equal(f.state.wake, 0)
    }
    f.state.lookup = async () => f.status(action, ids, result)
    assert.equal((await run(f.open())).replayed, true)
    assert.equal(f.posts.length, 1)
    assert.equal(f.state.wake, 0)
    assert.equal(JSON.parse(f.local.get(storage)).phase, 'confirmed')
    await run(f.open())
    assert.equal(f.posts.length, 2)
    assert.notEqual(f.posts[0].key, f.posts[1].key)
  })
}

test('未记录首次服务能力、未知版本和矛盾的查无结果都不能触发重投', async () => {
  const f = application()
  f.state.send = lost
  await assert.rejects(f.open().single(19), verifyQueue)
  const [[storage, initial]] = f.local
  assert.equal(JSON.parse(initial).issueProtocolAtSubmit, 1)
  for (const version of [undefined, null, '1', 2, -1]) {
    const raw = JSON.stringify({ ...JSON.parse(initial), issueProtocolAtSubmit: version })
    f.local.set(storage, raw)
    await assert.rejects(f.open().single(19), verifyQueue)
    assert.equal(f.local.get(storage), raw)
    assert.equal(f.posts.length, 1)
  }
  f.local.set(storage, initial)
  for (const patch of [{ data: {} }, { resourceType: 'printer' }, { resourceId: 20 }, { printIssueVersion: 3 }]) {
    f.state.lookup = async () => ({ status: 'not_found', data: null, printIssueVersion: 1, ...patch })
    await assert.rejects(f.open().single(19), verifyQueue)
    assert.equal(f.local.get(storage), initial)
    assert.equal(f.posts.length, 1)
  }
})

test('首次能力核对失败不发出请求，预检晚回不得跨账号或覆盖另一页记录', async () => {
  for (const probe of [lost, async () => ({ status: 'pending' }), async () => ({ status: 'not_found', data: { jobId: 1 } })]) {
    const f = application()
    f.state.probe = probe
    await assert.rejects(f.open().single(8), /本次未提交，请核对打印队列和现场纸张/)
    assert.equal(f.posts.length, 0)
    assert.equal(f.local.size, 0)
  }
  for (const change of ['session', 'other-page']) {
    const f = application()
    const called = Promise.withResolvers(), reply = Promise.withResolvers()
    f.state.probe = () => { called.resolve(); return reply.promise }
    const action = f.open().single(8)
    await called.promise
    if (change === 'session') f.auth.sessionGeneration++
    else {
      const path = 'flowcube:reprint:v2:' + encodeURIComponent('https://synthetic.invalid/same') + ':17:issue:print.sortingBin:8'
      f.local.set(path, JSON.stringify({ version: 2, body: '{}', key: 'other', userId: 17, baseURL: '/same', createdAt: Date.now(), phase: 'pending' }))
    }
    reply.resolve({ status: 'not_found', printIssueVersion: 1, data: null })
    assert.equal(await action, null)
    assert.equal(f.posts.length, 0)
    if (change === 'other-page') assert.equal(JSON.parse([...f.local.values()][0]).key, 'other')
  }
})

test('未知协议仍兼容旧服务一次主动提交，完整结果有效时允许明确再印', async () => {
  const f = application()
  f.state.probe = async () => ({ status: 'not_found', data: null })
  assert.equal((await f.open().single(9)).jobId, 101)
  assert.equal((await f.open().single(9)).jobId, 101)
  assert.equal(f.posts.length, 2)
  assert.notEqual(f.posts[0].key, f.posts[1].key)
  assert.equal(f.probes.length, 2)
})
