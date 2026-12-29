'use strict'

const BATCH_SIZE = 500
const MAX_STATEMENTS = 4
const BUDGET_MS = 500
let running = false

// Each deletion is a separate autocommit statement. A started query is allowed
// to finish; the time budget prevents dispatching further batches this round.
async function cleanupRetentionRows(deleteBatch, { now = () => performance.now(), selectIds } = {}) {
  if (running) return 0
  running = true
  const started = now()
  try {
    // 可先无锁读候选编号。选取本身也占一条语句和本轮时间，超时后不再派发 DELETE。
    const batches = MAX_STATEMENTS - (selectIds ? 1 : 0)
    const ids = selectIds ? await selectIds(batches * BATCH_SIZE) : null
    if (selectIds && !Array.isArray(ids)) throw new TypeError('清理候选行必须是数组')
    let deleted = 0
    for (let batch = 0; batch < batches && now() - started < BUDGET_MS; batch++) {
      const page = ids?.slice(batch * BATCH_SIZE, (batch + 1) * BATCH_SIZE)
      if (page && !page.length) break
      const limit = page?.length ?? BATCH_SIZE
      const [{ affectedRows }] = await deleteBatch(limit, page)
      deleted += affectedRows
      if (affectedRows < limit || limit < BATCH_SIZE) break
    }
    return deleted
  } finally {
    running = false
  }
}

module.exports = { cleanupRetentionRows }
