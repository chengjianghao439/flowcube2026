// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { stubFinanceStorage } from '@/test/financeStorage'
import { collectFinanceMarkers, financeListLock, financeWindowLock } from './financeWindowLock'

const name = 'test-pay:合成操作'
const lock = (slot = name) => financeWindowLock(slot, '另一窗口处理中')
const sent = vi.fn(async () => 17)
beforeEach(() => {
  sent.mockClear()
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('navigator', {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

it('异步取锁期间另一窗口写入又清空时停止旧提交，新的主动操作不受影响', async () => {
  stubFinanceStorage()
  const list = () => financeListLock(name, '已占用', Error)
  const delayed = list()
  let resume!: () => void
  const wait = new Promise<void>(resolve => { resume = resolve })
  vi.stubGlobal('navigator', { locks: { request: async (_n: string, _o: object, task: (l: object) => Promise<unknown>) => {
    await wait
    return task({})
  } } })
  const second = delayed.run(sent)
  vi.stubGlobal('navigator', {})
  const first = list()
  await first.run(async () => { first.write('[1]'); first.write(null) })
  expect(localStorage.getItem(name)).toBeNull()
  resume()
  await expect(second).rejects.toThrow('请先核对')
  expect(sent).not.toHaveBeenCalled()
  expect(await list().run(sent)).toBe(17)
  expect(sent).toHaveBeenCalledOnce()
})

it('只回收本范围已过期的完成标记，等待期间写入的待核记录不能被删除', async () => {
  stubFinanceStorage()
  const stale = 'done-100-old'
  const fresh = 'done-' + Date.now() + '-fresh'
  localStorage.setItem(name, stale)
  localStorage.setItem(name + '-new', fresh)
  localStorage.setItem(name + '-old', stale)
  localStorage.setItem('其他', stale)
  const cleared = collectFinanceMarkers(name, 86400000)
  localStorage.setItem(name, '新待核记录')
  await cleared
  expect(localStorage.getItem(name)).toBe('新待核记录')
  expect(localStorage.getItem(name + '-new')).toBe(fresh)
  expect(localStorage.getItem(name + '-old')).toBeNull()
  expect(localStorage.getItem('其他')).toBe(stale)
})

it('无 Web Locks 并发首写只能执行一次，另一单可提交，正常释放后接受新确认', async () => {
  const db = stubFinanceStorage()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const pending = [lock(), lock()].map(item => item.run(async () => {
    await sent()
    await gate
  }))
  const outcomes = Promise.allSettled(pending)
  try {
    await vi.waitFor(() => expect(db.closed).toHaveBeenCalledTimes(2))
    expect(sent).toHaveBeenCalledOnce()
    expect(db.values.size).toBe(1)
    expect([...db.values.keys()][0]).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify([...db.values])).not.toContain('合成操作')
    expect(await lock('另一单').run(sent)).toBe(17)
  } finally { release() }
  expect(await outcomes).toEqual(expect.arrayContaining([
    { status: 'fulfilled', value: undefined }, { status: 'rejected', reason: Error('另一窗口处理中') },
  ]))
  expect(db.values.size).toBe(0)
  expect(await lock().run(sent)).toBe(17)
  expect(db.transaction).toHaveBeenCalledWith('owners', 'readwrite')
  expect(db.closed.mock.calls.length).toBe(db.open.mock.calls.length)
})

it('旧窗口恢复时过期或时间回拨停止写，旧锁的释放不能清除接手者', async () => {
  const db = stubFinanceStorage()
  let time = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const old = lock()
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const first = old.run(async () => {
    time--
    expect(old.check).toThrow(/核对/)
    time += 120_000
    await expect(lock().run(sent)).rejects.toThrow(/另一窗口/)
    time++
    expect(old.check).toThrow(/核对/)
    const newer = lock().run(async () => {
      await hold
      return sent()
    })
    await vi.waitFor(() => expect(db.closed).toHaveBeenCalledTimes(3))
    return { newer }
  })
  const { newer } = await first
  try {
    await expect(lock().run(sent)).rejects.toThrow(/另一窗口/)
    expect(sent).not.toHaveBeenCalled()
  } finally { release() }
  await expect(newer).resolves.toBe(17)
  expect(db.values.size).toBe(0)
})

it.each(['abort', 'blocked', 'fail'] as const)('浏览器存储 %s 不发送，恢复后可主动重试', async condition => {
  const db = stubFinanceStorage()
  db.options[condition] = true
  await expect(lock().run(sent)).rejects.toThrow(/存储/)
  expect(sent).not.toHaveBeenCalled()
  expect(db.values.size).toBe(0)
  db.options[condition] = false
  expect(await lock().run(sent)).toBe(17)
})

it('业务错误后归还，提交成功但释放事务失败时保持原结果，不重复执行', async () => {
  const db = stubFinanceStorage()
  await expect(lock().run(async () => { throw Error('原业务错误') })).rejects.toThrow('原业务错误')
  expect(db.values.size).toBe(0)
  await expect(lock().run(async () => {
    db.options.abort = true
    return sent()
  })).resolves.toBe(17)
  db.options.abort = false
  await expect(lock().run(sent)).rejects.toThrow(/另一窗口/)
  expect(sent).toHaveBeenCalledOnce()
})

it('浏览器原生锁回调失败直接传播，不能改用第二种锁再次执行', async () => {
  const db = stubFinanceStorage()
  const request = vi.fn(async (s: string, opts: LockOptions, fn: (value: object) => Promise<void>) => {
    expect(s).toBe(name)
    expect(opts.ifAvailable).toBe(true)
    await fn({ name })
    throw Error('锁结果未知')
  })
  vi.stubGlobal('navigator', { locks: { request } })
  await expect(lock().run(sent)).rejects.toThrow('锁结果未知')
  expect(sent).toHaveBeenCalledOnce()
  expect(db.open).not.toHaveBeenCalled()
})
