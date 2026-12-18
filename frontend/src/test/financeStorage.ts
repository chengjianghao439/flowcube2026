import { vi } from 'vitest'

// jsdom 没有 IndexedDB。仅模拟本模块使用的事务，按开启顺序串行；
// 每个事务提交时才更新共享值，abort 对前一个值无影响。
export function stubFinanceStorage() {
  const values = new Map<string, unknown>()
  const options = { abort: false, blocked: false, fail: false }
  const closed = vi.fn()
  const transaction = vi.fn(() => {
    const tx = {
      onabort: () => {}, oncomplete: () => {},
      objectStore: () => ({
        get(key: string) {
          const read = { result: undefined as unknown, onsuccess: () => {} }
          queueMicrotask(() => {
            read.result = values.get(key)
            read.onsuccess()
            if (options.abort) tx.onabort()
            else { commit(); tx.oncomplete() }
          })
          return read
        },
        put(value: unknown, key: string) { commit = () => { values.set(key, value) } },
        delete(key: string) { commit = () => { values.delete(key) } },
      }),
    }
    let commit: () => void = () => {}
    return tx
  })
  const open = vi.fn(() => {
    const req = {
      result: { close: closed, transaction, createObjectStore: vi.fn() },
      onsuccess: () => {}, onerror: () => {}, onblocked: () => {},
    }
    queueMicrotask(() => {
      if (options.fail) return req.onerror()
      if (options.blocked) req.onblocked()
      req.onsuccess()
    })
    return req
  })
  vi.stubGlobal('indexedDB', { open })
  return { open, closed, transaction, values, options }
}
