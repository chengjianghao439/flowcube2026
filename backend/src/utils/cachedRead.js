'use strict'

/**
 * 调用者先核权限，再用当前业务范围构造 key。进行中和已完成的读取共用容量上限。
 * 删除或清空即失效。旧请求可将结果返回给原调用者，不能重新入缓存或删除后来的请求。
 */
function cachedRead(cache, key, ttl, limit, load) {
  const now = Date.now()
  const hit = cache.get(key)
  if (hit && now >= hit.at && now - hit.at < ttl) return hit.promise
  if (!hit && cache.size >= limit) cache.clear()

  const entry = { at: now }
  // 先登记再执行，使同步抛错也走同一失败清理路径。
  entry.promise = Promise.resolve().then(load).then(value => {
    if (cache.get(key) === entry) {
      const finished = Date.now()
      if (finished < now || finished - now >= ttl) cache.delete(key)
      else entry.at = finished
    }
    return value
  }, error => {
    if (cache.get(key) === entry) cache.delete(key)
    throw error
  })
  cache.set(key, entry)
  return entry.promise
}

module.exports = { cachedRead }
