import { createRequestKey } from './requestKey'

// 只在缺少 Web Locks 的客户端使用。IDB 的短读写事务原子领取或归还；
// 网络请求不占事务。异常退出后最多保留两分钟，原请求键仍由业务层持久化。
const lifetime = 120_000
const store = 'owners'
type Lease = { owner: string; start: number }
const unavailable = '无法安全协调多个窗口，请检查浏览器存储并核对原操作'

async function slotDigest(slot: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(slot))
  return Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, '0')).join('')
}

function changeLease(key: string, lease: Lease, acquire: boolean) {
  return new Promise<boolean>((resolve, reject) => {
    const req = indexedDB.open('flowcube-finance-windows', 1)
    let ended = false
    const timeout = setTimeout(failed, 5_000)
    function failed() {
      ended = true
      clearTimeout(timeout)
      reject(Error(unavailable))
    }
    req.onblocked = req.onerror = failed
    req.onupgradeneeded = () => { req.result.createObjectStore(store) }
    req.onsuccess = () => {
      const db = req.result
      try {
        if (ended) return
        const tx = db.transaction(store, 'readwrite')
        const records = tx.objectStore(store)
        const read = records.get(key)
        let changed = false
        read.onsuccess = () => {
          if (ended) return
          const current: Lease | undefined = read.result
          if (acquire) {
            if (current !== undefined && !(lease.start - current.start >= lifetime)) return
            records.put(lease, key)
          } else {
            if (current?.owner !== lease.owner || current.start !== lease.start) return
            records.delete(key)
          }
          changed = true
        }
        tx.onabort = failed
        tx.oncomplete = () => { clearTimeout(timeout); resolve(changed) }
      } catch { failed() }
      finally { db.close() }
    }
  })
}

/** 每次用户确认创建一份。跨 await 后，写入本地状态或发请求前随身份校验一起 check。 */
export function financeWindowLock(slot: string, busy: string, Failure: new (message: string) => Error = Error) {
  let lease: Lease | undefined
  function check() {
    if (!lease) return
    const elapsed = Date.now() - lease.start
    if (elapsed < 0 || elapsed >= lifetime) throw new Failure('窗口等待时间过长，请核对原操作')
  }
  async function run<T>(task: () => Promise<T>): Promise<T> {
    if (navigator.locks?.request) {
      return navigator.locks.request(slot, { ifAvailable: true }, lock => {
        if (!lock) throw new Failure(busy)
        return task()
      })
    }
    let key: string, acquired: boolean
    try {
      key = await slotDigest(slot)
      lease = { owner: createRequestKey('window'), start: Date.now() }
      acquired = await changeLease(key, lease, true)
    } catch { throw new Failure(unavailable) }
    if (!acquired) throw new Failure(busy)
    try {
      check()
      return await task()
    } finally {
      // 释放失败不能把成功提交变成可重新发送的错误。过期归还也不能删除接手窗口的锁。
      await changeLease(key, lease, false).catch(() => {})
    }
  }
  return { run, check }
}

// 待核列表可能从空到有再回到空。另一窗口在异步取锁期间已经写完时，
// 只比对列表内容会漏掉这次变化。每个列表只保留一个无业务内容的版本号。
export function financeListLock(slot: string, busy: string, Failure: new (message: string) => Error) {
  const lock = financeWindowLock(slot, busy, Failure)
  const revision = 'flowcube-finance-revision:' + slot
  function current() {
    try { return localStorage.getItem(revision) } catch { throw new Failure(unavailable) }
  }
  function run<T>(task: () => Promise<T>) {
    const before = current()
    return lock.run(async () => {
      if (current() !== before) throw new Failure('其他窗口已处理过相关操作，请先核对结果')
      return task()
    })
  }
  function write(next: string | null) {
    lock.check()
    const stamp = createRequestKey('version')
    localStorage.setItem(revision, stamp)
    if (current() !== stamp) throw Error(unavailable)
    if (next === null) localStorage.removeItem(slot)
    else localStorage.setItem(slot, next)
    if (localStorage.getItem(slot) !== next) throw Error(unavailable)
  }
  return { run, write, check: lock.check }
}

/** 已完成标记只在原窗口也超期后才可回收。按次限量串行处理，不扫描其他人的记录内容。 */
export async function collectFinanceMarkers(scope: string, retention: number) {
  if (!scope) return
  try {
    let count = 0
    for (const slot of Object.keys(localStorage)) {
      if (!slot.startsWith(scope)) continue
      const stamp = /^done-(\d+)-[a-z0-9]+$/.exec(localStorage.getItem(slot) ?? '')
      if (!stamp || Date.now() - Number(stamp[1]) <= retention) continue
      const lock = financeWindowLock(slot, '该操作仍在处理')
      try {
        await lock.run(async () => {
          if (localStorage.getItem(slot) === stamp[0]) localStorage.removeItem(slot)
        })
      } catch { /* 其他窗口占用时留待下次进入。 */ }
      if (++count === 32) return
    }
  } catch { /* 读取不可用不影响查看账款，写入前另行核对。 */ }
}
