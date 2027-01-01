'use strict'

// 命中回放后复核当前事务内的实际回执行。旧版无内容指纹，也必须核对资源和原单仓域。
// 给领域校验器的资源 ID 来自独立绑定列，不能用响应正文的 ID 自证。
async function readCreationBinding(conn, state) {
  const [[row]] = await conn.query(
    `SELECT resource_type, resource_id FROM operation_requests
      WHERE id=? AND request_key=? AND action=? AND user_id <=> ? AND status=1 FOR SHARE`,
    [state.id, state.requestKey, state.action, state.userId],
  )
  return { resourceType: row?.resource_type, resourceId: row?.resource_id, data: state.responseData }
}

module.exports = { readCreationBinding }
