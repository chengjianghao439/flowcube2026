/** Audit-only adapter: service transactions remain inside the rollback-owned fixture. */
const assert = require('node:assert/strict')

function createAuditInventoryTransaction(conn) {
  let fixtureIsolation = null, serviceActive = false
  let snapshotPending = false, readOnly = false
  const serviceConn = {
    query: (sql, ...args) => {
      if (sql === 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY') {
        assert.equal(snapshotPending, true, 'snapshot requires prior isolation')
        snapshotPending = false
        return serviceConn.beginTransaction().then(() => { readOnly = true; return [{}] })
      }
      assert.equal(snapshotPending, false, 'expected the snapshot to start immediately after isolation')
      if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ') {
        assert.equal(fixtureIsolation, 'REPEATABLE READ', 'snapshot requires a REPEATABLE READ outer fixture')
        assert.equal(serviceActive, false, 'snapshot isolation must precede its savepoint')
        snapshotPending = true
        return Promise.resolve([{}])
      }
      if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') {
        // MySQL cannot change the active outer transaction. Select its isolation before BEGIN.
        assert.equal(fixtureIsolation, 'READ COMMITTED', 'RC service requires an explicitly RC outer fixture')
        assert.equal(serviceActive, false, 'service isolation must precede its savepoint')
        return Promise.resolve([{}])
      }
      if (readOnly) {
        assert.ok(/^\s*SELECT\b/i.test(sql) && !/\bFOR\s+(UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b|;\s*\S/i.test(sql),
          'read-only snapshot requires a non-locking SELECT')
      }
      return conn.query(sql, ...args)
    },
    async beginTransaction() {
      assert.equal(snapshotPending, false, 'snapshot must use its read-only start statement')
      assert.equal(serviceActive, false, 'unexpected nested service transaction')
      await conn.query('SAVEPOINT service_transaction'); serviceActive = true
    },
    async commit() {
      assert.equal(serviceActive, true, 'service commit requires its own savepoint')
      await conn.query('RELEASE SAVEPOINT service_transaction'); serviceActive = false
      readOnly = false
    },
    async rollback() {
      snapshotPending = false
      if (!serviceActive) return // A pre-BEGIN error must not roll back the outer fixture or mask itself.
      await conn.query('ROLLBACK TO SAVEPOINT service_transaction')
      await conn.query('RELEASE SAVEPOINT service_transaction'); serviceActive = false
      readOnly = false
    },
    release() {},
  }
  async function beginFixture(isolation = 'REPEATABLE READ') {
    assert.equal(serviceActive, false)
    assert.ok(['REPEATABLE READ', 'READ COMMITTED'].includes(isolation))
    await conn.query(isolation === 'READ COMMITTED'
      ? 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED'
      : 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await conn.beginTransaction(); fixtureIsolation = isolation
  }
  return { serviceConn, beginFixture }
}

module.exports = { createAuditInventoryTransaction }
