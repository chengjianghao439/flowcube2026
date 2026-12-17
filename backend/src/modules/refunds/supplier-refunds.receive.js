'use strict'
const {pool}=require('../../config/db')
const AppError=require('../../utils/AppError')
const {PERMISSIONS:P}=require('../../constants/permissions')
const {assertStatusAction}=require('../../constants/documentStatusRules')
const {moneyText,moneyUnits}=require('../../utils/decimalMoney')
const finance=require('../finance/finance-accounts.service')
const statements=require('../payments/reconciliation-statements.service')
const paymentEvents=require('../payments/payment-events.service')
const rules=require('./supplier-refunds.rules')
const actor=require('./supplier-refunds.actor')
const source=require('./supplier-refunds.source')
const operations=require('./supplier-refunds.operations')
const context=require('./supplier-refunds.context')

function identity(refundId,raw,options) {
  const id=rules.safeId(refundId),body={...rules.actionBody(raw),id}
  return rules.identity(`supplier.refund.receive.${id}`,body,options.userId,options.requestKey)
}
function locatorOf(raw) {
  if(!raw)throw operations.conflict()
  return{purchaseOrderId:rules.safeId(raw.purchaseOrderId),purchaseReturnId:rules.safeId(raw.purchaseReturnId),refundDate:rules.date(raw.refundDate)}
}
// Read-only original acknowledgement lookup is separate from the new-write transaction.
async function lookupOwnedReceiveAck(refundId,raw,options,readOwn) {
  const id=identity(refundId,raw,options)
  const own=await readOwn(id.operationUuid,{action:id.action,requestKey:id.requestKey},id.userId,id)
  if(own.status==='not_found')return null
  if(own.status!=='success')throw new AppError('原回款操作仍待确认，请核对原结果',409,'SUPPLIER_REFUND_OPERATION_PENDING')
  return own.data
}

// 退货执行已将超付留在 AP.paid_amount - total_amount，账面余额为 0。
// 转预付只关联 AP，不关联单张退货。须在同一 AP 锁内核对已执行的合计冲减，
// 防止同一份信用余额既转预付又收现金。单张退货和原付款分配仍由 source.assertBudget 把关。
async function balanceAfterRefund(conn,payment,budget,amount) {
  const {ap,po,pr,gross}=payment
  const oldPaid=moneyUnits(ap.paid_amount),paid=oldPaid-amount,total=moneyUnits(ap.total_amount),oldBalance=moneyUnits(ap.balance)
  const invalid=()=>new AppError('原应付金额或退货信用余额异常，请人工核对',409,'SUPPLIER_REFUND_BUDGET_EXCEEDED')
  if(ap.party_id!=null&&Number(ap.party_id)!==Number(po.supplier_id))throw invalid()
  if(paid<0n||total<0n||oldBalance<0n||oldPaid>total&&oldBalance!==0n)throw invalid()
  if(paid>total&&(Number(pr.status)!==3||Number(ap.status)!==3))throw invalid()
  if(Number(pr.status)===3){
    const [transfers]=await conn.query("SELECT amount FROM payment_entries WHERE record_id=? AND method='excess_to_advance' ORDER BY id FOR SHARE",[ap.id])
    if(paid>total||transfers.length){
      const [credits]=await conn.query(
        `SELECT pr.id AS return_id,pr.total_amount,e.delta,e.party_id FROM party_ledger_events e
         JOIN purchase_returns pr ON pr.purchase_order_id=e.order_id AND pr.return_no=e.document_no
         WHERE e.record_id=? AND e.order_id=? AND e.type=1 AND e.event_type='RETURN'
           AND pr.supplier_id=? AND pr.warehouse_id=? AND pr.status=3 AND pr.deleted_at IS NULL`,
        [ap.id,po.id,po.supplier_id,po.warehouse_id])
      const executed=new Map()
      let remaining=0n
      for(const row of credits){
        if(row.party_id!=null&&Number(row.party_id)!==Number(po.supplier_id))throw invalid()
        const id=Number(row.return_id),credit=moneyUnits(row.total_amount)
        if(executed.has(id)||credit<=0n||credit!==-moneyUnits(row.delta))throw invalid()
        executed.set(id,credit)
        remaining+=credit
      }
      if(executed.get(Number(pr.id))!==gross)throw invalid()
      for(const row of budget.rows){
        if(row.budget_state==='received'&&executed.has(Number(row.purchase_return_id)))remaining-=moneyUnits(row.amount)
      }
      for(const row of transfers){
        const transfer=moneyUnits(row.amount)
        if(transfer>=0n||transfer%100n!==0n)throw invalid()
        remaining+=transfer
      }
      if(oldPaid-total>remaining||amount>remaining)throw invalid()
    }
  }
  return {oldPaid,paid,balance:paid>total?0n:total-paid}
}

// Internal borrowed-connection entry. Caller supplies a server-owned immutable locator;
// this function never obtains a connection or controls transaction/isolation/lifecycle.
async function receiveInTransaction(conn,refundId,raw,options) {
  const id=identity(refundId,raw,options),fixed=locatorOf(options.locator)
  await context.company(conn,true)
  const currentActor=await actor.load(conn,id.userId)
  const [[po]]=await conn.query('SELECT * FROM purchase_orders WHERE id=? FOR SHARE',[fixed.purchaseOrderId])
  const [[pr]]=await conn.query('SELECT * FROM purchase_returns WHERE id=? FOR UPDATE',[fixed.purchaseReturnId])
  const row=await context.head(conn,rules.safeId(refundId),currentActor,true)
  if(!po||!pr||Number(row.purchase_order_id)!==fixed.purchaseOrderId||Number(row.purchase_return_id)!==fixed.purchaseReturnId
    ||Number(pr.purchase_order_id)!==fixed.purchaseOrderId||rules.date(row.refund_date)!==fixed.refundDate)throw operations.conflict()
  const [[existing]]=await conn.query('SELECT * FROM supplier_refund_operations WHERE operation_uuid=? FOR SHARE',[id.operationUuid])
  if(existing){
    operations.assertIdentity(existing,id)
    if(Number(existing.status)!==1)throw new AppError('原回款操作仍待确认，请核对原结果',409,'SUPPLIER_REFUND_OPERATION_PENDING')
  }else{
    actor.authorize(currentActor,P.SUPPLIER_REFUND_RECEIVE)
  }
  // All following ordinary proof reads occur after both company and confirmed RF current gates.
  const ctx=await source.heads(conn,{id:fixed.purchaseReturnId,purchase_order_id:fixed.purchaseOrderId,supplier_id:pr.supplier_id,warehouse_id:pr.warehouse_id},currentActor,true)
  const replay=existing||await operations.begin(conn,id)
  const frozen=await context.frozenContext(conn,row,ctx,currentActor,true,{incomeExclusive:true,currentStatements:!replay})
  if(replay){operations.assertIdentity(replay,id);return operations.response(replay,row)}
  assertStatusAction('supplierRefund','receive',row.status)
  if(![1,2,3].includes(Number(ctx.pr.status)))throw rules.fail('原采购退货已取消或状态异常，不能登记新回款，请人工核对')
  const account=frozen.incomeAccount
  if(Number(account.company_id)!==1||Number(account.is_active)!==1||account.deleted_at||![1,2,3,4,5].includes(Number(account.type)))throw rules.fail('收入账户身份或可用性已变化，请核对')
  context.assertActualCash(row,frozen)
  const amount=moneyUnits(row.amount)
  if(frozen.own.some(a=>a.budget_state!=='reserved')||new Set(frozen.own.map(a=>Number(a.entry_id))).size!==frozen.body.allocations.length
    ||frozen.own.reduce((sum,a)=>sum+moneyUnits(a.amount),0n)!==amount)throw operations.conflict()
  const budget=await source.budget(conn,frozen.payment)
  source.assertBudget(frozen.payment,budget,row.amount,frozen.body.allocations,Number(row.id))
  const {oldPaid,paid,balance}=await balanceAfterRefund(conn,frozen.payment,budget,amount)
  const result=await finance.recordTransaction(conn,{
    accountId:Number(row.income_account_id),direction:finance.DIRECTION.IN,bizType:finance.BIZ_TYPE.SUPPLIER_REFUND,bizId:Number(row.id),bizNo:row.refund_no,
    amount:moneyText(amount),partyName:ctx.po.supplier_name||ctx.pr.supplier_name,happenedAt:fixed.refundDate,remark:row.remark,
  },{operatorId:currentActor.userId,operatorName:currentActor.realName})
  const fundId=rules.safeId(result.id)
  // 收到退款恢复应付余额后，将 confirm_status 打回待确认(0)，防止在退货出库冲减前出纳二次误付
  const [updated]=await conn.query('UPDATE payment_records SET paid_amount=?,balance=?,status=?,confirm_status=0 WHERE id=? AND paid_amount=?',[
    moneyText(paid),moneyText(balance),balance===0n?3:paid>0n?2:1,frozen.payment.ap.id,moneyText(oldPaid),
  ])
  if(updated.affectedRows!==1)throw operations.conflict()
  const [allocated]=await conn.query('UPDATE supplier_refund_allocations SET budget_state=? WHERE refund_id=? AND budget_state=?',['received',row.id,'reserved'])
  if(allocated.affectedRows!==frozen.own.length)throw operations.conflict()
  for(const statementId of frozen.payment.statementIds)await statements.refreshSettlement(conn,statementId,{currentRead:true,exactMoney:true,cashOnly:true})
  await conn.query('INSERT INTO party_ledger_events (type,party_id,party_name,record_id,order_id,document_no,event_type,delta,business_date,baseline_key) VALUES (?,?,?,?,?,?,?,?,?,?)',[
    1,Number(row.supplier_id),ctx.po.supplier_name||ctx.pr.supplier_name,Number(row.payment_record_id),Number(row.purchase_order_id),row.refund_no,'SUPPLIER_REFUND_IN',moneyText(amount),fixed.refundDate,`supplier_refund:${row.id}`,
  ])
  await paymentEvents.record(conn,{
    paymentRecordId:Number(row.payment_record_id),orderNo:row.refund_no,eventType:'SUPPLIER_REFUND_RECEIVED',title:'供应商退款已收到',
    description:'已登记实际回款，原付款分配保持不变',operatorId:currentActor.userId,operatorName:currentActor.realName,requestId:id.operationUuid,
    payload:{refundId:Number(row.id),refundNo:row.refund_no,fundTransactionId:fundId,amount:moneyText(amount),operationUuid:id.operationUuid},
  })
  const [received]=await conn.query('UPDATE supplier_refund_orders SET status=3,received_by=?,received_at=NOW(),received_account_type=?,fund_transaction_id=?,voucher_generate_error=NULL WHERE id=? AND status=?',[
    currentActor.userId,Number(account.type),fundId,Number(row.id),2,
  ])
  if(received.affectedRows!==1)throw operations.conflict()
  const ack={id:Number(row.id),refundNo:row.refund_no,status:3,fundTransactionId:fundId,amount:moneyText(amount),message:'回款已登记'}
  await operations.complete(conn,id,Number(row.id),ack)
  return ack
}
async function receive(refundId,raw,options,readOwn) {
  const original=await lookupOwnedReceiveAck(refundId,raw,options,readOwn)
  if(original)return original
  // Only lock routing is read before BEGIN. All eligibility and identity are checked again inside.
  const [[row]]=await pool.query('SELECT purchase_order_id, purchase_return_id, refund_date FROM supplier_refund_orders WHERE id=?',[rules.safeId(refundId)])
  if(!row)throw rules.fail('退款单不存在')
  const fixed=locatorOf({purchaseOrderId:row.purchase_order_id,purchaseReturnId:row.purchase_return_id,refundDate:row.refund_date})
  const conn=await pool.getConnection()
  let ack
  try{
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    ack=await receiveInTransaction(conn,refundId,raw,{...options,locator:fixed})
    await conn.commit()
  }catch(error){await conn.rollback();throw error}finally{conn.release()}
  return ack
}
module.exports={receive,receiveInTransaction}
