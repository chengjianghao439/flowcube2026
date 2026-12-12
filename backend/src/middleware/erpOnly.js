/**
 * erpOnly — 仅限电脑端 ERP 执行的审批/决策路由守卫
 *
 * 双重防线拦截来自 PDA 终端直接调用 ERP 侧库存差异/改单/调拨差异审批接口：
 * 1. 请求头携带 X-Client: pda 或 X-PDA-Session；
 * 2. 登录态 JWT 内含服务端签名的 clientType === 'pda'（即使恶意剥离 X-Client / X-PDA-Session 头也无法绕过）。
 */
const AppError = require('../utils/AppError')

function erpOnly(req, _res, next) {
  const client = String(req.headers['x-client'] || '').trim().toLowerCase()
  const hasPdaSession = Boolean(String(req.headers['x-pda-session'] || '').trim())
  const tokenClientType = String(req.user?.clientType || '').trim().toLowerCase()
  if (client === 'pda' || hasPdaSession || tokenClientType === 'pda') {
    return next(new AppError('此审批操作仅允许在电脑端 ERP 执行，请勿在 PDA 终端直接审批', 403, 'ERP_ONLY_ACTION'))
  }
  return next()
}

module.exports = { erpOnly }
