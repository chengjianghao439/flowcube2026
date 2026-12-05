const svc = require('./finance-accounts.service')
const expenseSvc = require('./expense-claims.service')
const dashboardSvc = require('./finance-dashboard.service')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')
const { extractRequestKey } = require('../../utils/requestKey')
const { resolveBackfillRequest } = require('../accounting/finance-period.guard')
const { PERMISSIONS } = require('../../constants/permissions')

const list = async(req,res,next)=>{ try{return successResponse(res,await svc.findAll(req.query),'查询成功')}catch(e){next(e)} }
const active = async(req,res,next)=>{ try{return successResponse(res,await svc.findActive({companyId:req.query.companyId}),'查询成功')}catch(e){next(e)} }
const detail = async(req,res,next)=>{ try{return successResponse(res,await svc.findById(+req.params.id),'查询成功')}catch(e){next(e)} }
const create = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await svc.create(req.body,op),'账户已创建',201)}catch(e){next(e)} }
const update = async(req,res,next)=>{ try{return successResponse(res,await svc.update(+req.params.id,req.body),'保存成功')}catch(e){next(e)} }
const remove = async(req,res,next)=>{ try{return successResponse(res,await svc.softDelete(+req.params.id),'删除成功')}catch(e){next(e)} }
const adjust = async (req, res, next) => {
  try {
    const data = await svc.adjust(req.params.id, req.body, getOperatorFromRequest(req), extractRequestKey(req))
    return successResponse(res, data, '余额已调整')
  } catch (error) { next(error) }
}
const transactions = async(req,res,next)=>{ try{return successResponse(res,await svc.findTransactions({...req.query,accountId:req.params.id?+req.params.id:req.query.accountId}),'查询成功')}catch(e){next(e)} }
const consistency = async(req,res,next)=>{ try{return successResponse(res,await svc.checkConsistency(),'检查完成')}catch(e){next(e)} }
const transferCreate = async(req,res,next)=>{ try{return successResponse(res,await svc.createTransfer(req.body,getOperatorFromRequest(req),extractRequestKey(req)),'内部资金互转已完成',201)}catch(e){next(e)} }
const otherTxnCreate = async(req,res,next)=>{ try{return successResponse(res,await svc.createOtherTransaction(req.body,getOperatorFromRequest(req),extractRequestKey(req)),'其他资金收支已记账',201)}catch(e){next(e)} }

// ── 费用报销 ──────────────────────────────────────────────────────────────────
// 报销可见范围：无 FINANCE_EXPENSE_VIEW_ALL（超管 roleId=1 恒有）时只能看自己提交的单。
// 强制用当前登录用户覆盖 applicantId，不信前端传值——否则普通用户传别人的 id 即可越权查看。
const expensePermission = (user, permission) => Number(user?.roleId) === 1 || (user?.permissions || []).includes(permission)
const expenseList = async(req,res,next)=>{ try{
  const op = getOperatorFromRequest(req)
  const canViewAll = expensePermission(req.user, PERMISSIONS.FINANCE_EXPENSE_VIEW_ALL)
  const approverId = expensePermission(req.user, PERMISSIONS.FINANCE_EXPENSE_APPROVE) ? op.operatorId : null
  const query = canViewAll ? req.query : { ...req.query, applicantId: op.operatorId }
  return successResponse(res, await expenseSvc.findAll(query, { approverId }), '查询成功')
}catch(e){next(e)} }
const expenseDetail = async(req,res,next)=>{ try{
  const op = getOperatorFromRequest(req)
  const canViewAll = expensePermission(req.user, PERMISSIONS.FINANCE_EXPENSE_VIEW_ALL)
  const approverId = expensePermission(req.user, PERMISSIONS.FINANCE_EXPENSE_APPROVE) ? op.operatorId : null
  return successResponse(res, await expenseSvc.findById(+req.params.id, { applicantId: canViewAll ? null : op.operatorId, allowAll: canViewAll, approverId }), '查询成功')
}catch(e){next(e)} }
const expenseCreate = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await expenseSvc.create(req.body,op,extractRequestKey(req)),'报销单已创建',201)}catch(e){next(e)} }
const expenseUpdate = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await expenseSvc.update(+req.params.id,req.body,op),'保存成功')}catch(e){next(e)} }
const expenseSubmit = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await expenseSvc.submit(+req.params.id,op),'已提交审批')}catch(e){next(e)} }
const expenseWithdraw = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await expenseSvc.withdraw(+req.params.id,op),'已撤回为草稿')}catch(e){next(e)} }
const expenseApprove = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await expenseSvc.approve(+req.params.id,op),'已批准，可付款')}catch(e){next(e)} }
const expenseReject = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await expenseSvc.reject(+req.params.id,req.body,op),'已驳回')}catch(e){next(e)} }
// 跨期补录**申请**：把请求意图解析成 service 的 backfill 入参（权限是条件校验，见
// finance-period.guard.resolveBackfillRequest）。返回申请单时响应必须是 **202**——
// 这不是「付款成功」，是「已提交待审批」，业务一行未写、钱还没动。
const backfillOf = (req) => {
  const r = resolveBackfillRequest(req)
  return r ? { mode: 'apply', ...r } : null
}
const BACKFILL_APPLIED_MSG = '已提交跨期补录申请，审批通过后才会记账'

const expensePay = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);const data=await expenseSvc.pay(+req.params.id,req.body,op,extractRequestKey(req),{backfill:backfillOf(req)});return data?.backfillApplication?successResponse(res,data.backfillApplication,BACKFILL_APPLIED_MSG,202):successResponse(res,data,'付款完成，已记入账户流水')}catch(e){next(e)} }
const expenseCancel = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await expenseSvc.cancel(+req.params.id,op),'已取消')}catch(e){next(e)} }

const categoryList = async(req,res,next)=>{ try{return successResponse(res,await expenseSvc.listCategories({activeOnly:req.query.activeOnly==='1'}),'查询成功')}catch(e){next(e)} }
const categoryCreate = async(req,res,next)=>{ try{return successResponse(res,await expenseSvc.createCategory(req.body),'类别已创建',201)}catch(e){next(e)} }
const categoryUpdate = async(req,res,next)=>{ try{return successResponse(res,await expenseSvc.updateCategory(+req.params.id,req.body),'保存成功')}catch(e){next(e)} }
const categoryDelete = async(req,res,next)=>{ try{return successResponse(res,await expenseSvc.deleteCategory(+req.params.id),'删除成功')}catch(e){next(e)} }

const dashboard = async(req,res,next)=>{ try{return successResponse(res,await dashboardSvc.overview(req.query),'查询成功')}catch(e){next(e)} }

module.exports = {
  dashboard,
  list, active, detail, create, update, remove, adjust, transactions, consistency, transferCreate, otherTxnCreate,
  expenseList, expenseDetail, expenseCreate, expenseUpdate, expenseSubmit, expenseWithdraw,
  expenseApprove, expenseReject, expensePay, expenseCancel,
  categoryList, categoryCreate, categoryUpdate, categoryDelete,
}
