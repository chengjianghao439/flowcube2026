'use strict'

// 与 agent/src/policy.js 中 proposalStatus() 保持完全一致（纯 SQL 片段，无数据库依赖）：
// 1) 旧版将 RECEIPT_NOT_FOUND / REQUEST_IN_PROGRESS / OPERATION_REQUEST_PENDING 误记为 failed
//    （且 error.kind !== 'receipt_failure'）或旧版写后断开误记为业务失败的提案，均待核对。
// 2) 使用 COALESCE(..., '') 包裹 JSON_EXTRACT 结果，消除 MySQL 三值逻辑（NULL IN (...) => NULL），
//    确保 NOT PROTECTED_PROPOSAL_SQL 对 error_json 为 NULL 或缺少 $.code 的普通 failed 提案恒为 TRUE（R7）。
const LEGACY_OR_RESULT_UNKNOWN_SQL = `(
  COALESCE(p.status, '') = 'result_unknown'
  OR (
    COALESCE(p.status, '') = 'failed'
    AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(p.error_json, '$.kind')), '') <> 'receipt_failure'
    AND (
      COALESCE(JSON_UNQUOTE(JSON_EXTRACT(p.error_json, '$.code')), '') IN ('RECEIPT_NOT_FOUND', 'REQUEST_IN_PROGRESS', 'OPERATION_REQUEST_PENDING')
      OR (
        COALESCE(JSON_UNQUOTE(JSON_EXTRACT(p.error_json, '$.code')), '') = 'EXECUTION_FAILED'
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(p.error_json, '$.kind')), '') = 'business'
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(p.error_json, '$.message')), '') = '请求已取消'
      )
    )
  )
)`

const UNALIASED_LEGACY_OR_RESULT_UNKNOWN_SQL = LEGACY_OR_RESULT_UNKNOWN_SQL.replaceAll('p.', '')

const PROTECTED_PROPOSAL_SQL = `(COALESCE(status, '') IN ('confirmed', 'executing', 'verifying') OR ${UNALIASED_LEGACY_OR_RESULT_UNKNOWN_SQL})`

const ALIASED_PROTECTED_PROPOSAL_SQL = `(COALESCE(p.status, '') IN ('confirmed', 'executing', 'verifying') OR ${LEGACY_OR_RESULT_UNKNOWN_SQL})`

module.exports = {
  LEGACY_OR_RESULT_UNKNOWN_SQL,
  UNALIASED_LEGACY_OR_RESULT_UNKNOWN_SQL,
  PROTECTED_PROPOSAL_SQL,
  ALIASED_PROTECTED_PROPOSAL_SQL,
}
