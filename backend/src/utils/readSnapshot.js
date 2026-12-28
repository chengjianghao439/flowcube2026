'use strict'

/** 仅读取本次事务的一致视图。回调须使用传入的同一连接，不在事务内生成文件。 */
async function withReadSnapshot(pool, read) {
  const conn = await pool.getConnection()
  let reusable = true
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
    const result = await read(conn)
    await conn.commit()
    return result
  } catch (error) {
    try {
      await conn.rollback()
    } catch {
      reusable = false
      conn.destroy()
    }
    throw error
  } finally {
    if (reusable) conn.release()
  }
}

module.exports = { withReadSnapshot }
