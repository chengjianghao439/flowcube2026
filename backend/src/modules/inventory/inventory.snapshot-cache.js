'use strict'

const { randomUUID } = require('node:crypto')

// 每个业务各建自己的缓存和预算。只保留序列化数据，读取不延长有效期，释放按实际字节与行数计量。
function createSnapshotCache({
  ttlMs = 120000, maxSnapshots = 8, maxRows = 20000, maxBytes = 16 * 1024 * 1024, maxPerActor = maxSnapshots, now = Date.now,
} = {}, { restart, tooLarge }) {
  if (![ttlMs, maxSnapshots, maxRows, maxBytes, maxPerActor].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError('快照缓存上限无效')
  }
  const entries = new Map()
  let bytes = 0, rows = 0
  function remove(id) {
    const entry = entries.get(id)
    if (!entry) return
    bytes -= entry.size
    rows -= entry.rows
    entries.delete(id)
  }
  function prune() {
    const time = now()
    for (const [id, entry] of entries) if (entry.expiresAt <= time) remove(id)
  }
  function save(parts, count, actor = null) {
    prune()
    const size = parts.reduce((n, part) => n + part.length, 0)
    if (count > maxRows || size > maxBytes) throw tooLarge()
    if (actor != null) {
      const owned = [...entries].filter(([, entry]) => entry.actor === actor)
      while (owned.length >= maxPerActor) remove(owned.shift()[0])
    }
    while (entries.size >= maxSnapshots || bytes + size > maxBytes || rows + count > maxRows) {
      remove(entries.keys().next().value)
    }
    const snapshotId = randomUUID()
    const expiresAt = now() + ttlMs
    entries.set(snapshotId, { parts, size, actor, rows: count, expiresAt })
    bytes += size
    rows += count
    return { snapshotId, expiresAt }
  }
  function read(snapshotId) {
    prune()
    const entry = entries.get(snapshotId)
    if (!entry) throw restart()
    return entry
  }
  return { save, read, prune }
}

module.exports = { createSnapshotCache }
