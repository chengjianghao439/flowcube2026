'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
process.env.JWT_SECRET = 'security-session-cleanup-fixture-secret-only-20261006'
const callbacks = [], delayedStarts = [], queries = []
const { createRuntimeLifecycle } = require('../backend/src/utils/runtimeLifecycle')
// The scheduler captures its lifecycle at import; inject the real factory with a local clock first.
const runtime = createRuntimeLifecycle({
  setIntervalFn(callback) { callbacks.push(callback); return { unref() {} } },
  clearIntervalFn() {},
  setTimeoutFn(callback) { delayedStarts.push(callback); return { unref() {} } },
  clearTimeoutFn() {},
})
const families = [{ family_id: 'old-empty', old: true }, { family_id: 'old-retained', old: true }, { family_id: 'recent-empty', old: false }]
const sessions = [{ family_id: 'old-retained', revoked_at: new Date(), created_at: new Date() }]
const pool = { query: async sql => {
  queries.push(sql)
  if (/DELETE\s+(?:f\s+)?FROM auth_session_families/i.test(sql)) {
    for (let i = families.length - 1; i >= 0; i--) if (families[i].old && !sessions.some(s => s.family_id === families[i].family_id)) families.splice(i, 1)
  }
  return [{ affectedRows: 1 }]
} }
function substitute(relative, exports) { const id = require.resolve(relative); require.cache[id] = { id, filename: id, loaded: true, exports } }
substitute('../backend/src/config/db', { pool })
substitute('../backend/src/utils/runtimeLifecycle', { lifecycle: runtime })
substitute('../backend/src/utils/operationRequest', { startCleanupSweeper() {} })
substitute('../backend/src/utils/logger', { info() {}, error() {} })
substitute('../backend/src/utils/requestContext', { runWithRequestContext: async (ctx, fn) => { if (ctx.requestId === 'scheduler:refresh-session-cleanup') return fn() } })
substitute('../backend/src/modules/logistics/logistics.worker', { runFetchWaybills() {}, runTrackWaybills() {} })
substitute('../backend/src/modules/fulfillment/fulfillment.worker', { runFulfillmentSync() {} })
substitute('../backend/src/modules/fulfillment/fulfillment.refresh', { runFulfillmentRefresh() {} })
const scheduler = require('../backend/src/scheduler')
test('scheduler removes only old families without any retained refresh row after existing JTI cleanup', async t => {
  t.after(async () => { runtime.stopTasks(); await runtime.waitForTasks() })
  scheduler.startScheduler()
  for (const start of delayedStarts) start()
  await runtime.waitForTasks()
  if (queries.length === 0) for (const fn of callbacks) await fn()
  assert.equal(queries.length, 3, 'refresh retention runs two index-friendly JTI deletes plus one exact family cleanup')
  assert.match(queries[0], /DELETE FROM refresh_token_sessions/)
  assert.match(queries[1], /DELETE FROM refresh_token_sessions/)
  assert.doesNotMatch(queries[2], /COALESCE/i)
  assert.match(queries[2], /f\.revoked_at < DATE_SUB\(NOW\(\), INTERVAL 7 DAY\)/)
  assert.match(queries[2], /f\.revoked_at IS NULL AND f\.created_at < DATE_SUB\(NOW\(\), INTERVAL 7 DAY\)/)
  assert.match(queries[2], /NOT EXISTS/)
  assert.match(queries[2], /s\.family_id\s*=\s*f\.family_id/)
  assert.doesNotMatch(queries[2], /s\.revoked_at\s+IS\s+NULL/)
  assert.deepEqual(families.map(f => f.family_id), ['old-retained', 'recent-empty'])
})
