'use strict'
// Actual service functions, finite in-memory SQL only; no DB/auth/socket imports.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const AppError=require('../backend/src/utils/AppError'),cash=require('../backend/src/utils/cashMoney'),money=require('../backend/src/utils/decimalMoney')
const {fixture:baseFixture,input,uuid,seedLegacyCash,copy}=require('./helpers/supplier-refunds-receive-fixture')
function transform(source){
 if(process.env.CASH_HISTORY_MUTANT==='rt_scope_late')source=source.replaceAll('  await assertTaskMoneyScope(conn,taskId,scopeWarehouseIds,pdaWarehouseId)','')
 if(process.env.CASH_HISTORY_MUTANT==='shared_parser')source=source.replace('rules.frozenCreateBody(body)','rules.createBody(body)')
 if(process.env.CASH_HISTORY_MUTANT==='metadata_gate')source=source.replace('if (openingChanged) {',"storedCashCents(acc.opening_balance, '账户原期初余额');if (openingChanged) {")
 if(process.env.CASH_HISTORY_MUTANT==='scope_late')source=source.replace("    await assertRefundInScope(pool, scopeWarehouseIds, id)\n    assertStatusAction('refundOrder', 'execute', target.status)\n    storedCashCents(target.amount, '原退款金额')","    storedCashCents(target.amount, '原退款金额')\n    await assertRefundInScope(pool, scopeWarehouseIds, id)\n    assertStatusAction('refundOrder', 'execute', target.status)")
 return source
}
function fixture(){return baseFixture({transformSource:transform})}
function load(file,deps,mutate=s=>s){const name=path.resolve(__dirname,'../backend/src',file),module={exports:{}};vm.runInNewContext(transform(mutate(fs.readFileSync(name,'utf8'))),{module,Date,require:n=>{assert.ok(Object.hasOwn(deps,n),'Unstubbed '+n);return deps[n]}},{filename:name});return module.exports}
test('new supplier refund accepts canonical wire zeros but rejects fractional cash before writes',async()=>{
 const f=fixture(),svc=f.module('service');await svc.create(input(),f.options)
 const bad={...input(9),amount:'0.0067',allocations:[{entryId:21,amount:'0.0067'}]},before=f.snapshot()
 await assert.rejects(svc.create(bad,f.options),e=>e.statusCode===400&&e.code==='CASH_PRECISION_INVALID');assert.deepEqual(f.data,before)
})
test('stored fractional supplier draft still GETs, recovers original ACK and cancels without cash',async()=>{
 const f=fixture(),svc=f.module('service');await svc.create(input(),f.options);seedLegacyCash(f,'0.0067')
 const row=await svc.findById(61,9);assert.equal(row.amount,'0.0067')
 const own=await svc.getOwnOperation(uuid(1),{action:'supplier.refund.create',requestKey:'fixed-key'},9);assert.equal(own.status,'success')
 await assert.rejects(svc.confirm(61,{operationUuid:uuid(2)},f.options),e=>e.statusCode===409&&e.code==='CASH_LEGACY_PRECISION_REVIEW_REQUIRED')
 await svc.cancel(61,{operationUuid:uuid(3)},f.options);assert.equal(f.data.supplier_refund_allocations[0].budget_state,'released')
 assert.equal(f.data.finance_account_transactions.filter(t=>t.biz_type===6).length,0)
})
test('stored received fractional supplier fact keeps raw detail and permanent old ACK',async()=>{
 const f=fixture(),svc=f.module('service');await svc.create(input(),f.options);await svc.confirm(61,{operationUuid:uuid(2)},f.options)
 await svc.receive(61,{operationUuid:uuid(3)},{...f.options,postCommit:async()=>{}});seedLegacyCash(f,'0.0067')
 const before=f.snapshot();assert.equal((await svc.findById(61,9)).amount,'0.0067')
 const own=await svc.getOwnOperation(uuid(3),{action:'supplier.refund.receive.61',requestKey:'fixed-key'},9);assert.equal(own.data.amount,'0.0067')
 assert.deepEqual(f.data,before)
})
function accountFixture({hasTransactions=false,type=1,companyId=1,balance='0.0001'}={}) {
 const sql = [], transactions = [], receipts = new Map()
 const row = { id:1, type, company_id:companyId, is_active:1, opening_balance:balance, current_balance:balance }
 const conn = {
  beginTransaction:async()=>{}, commit:async()=>{}, rollback:async()=>{}, release(){},
  async query(q,args) {
   sql.push({q,args})
   if(q.startsWith('SELECT * FROM finance_accounts'))return [[copy(row)]]
   if(q.startsWith('SELECT company_id FROM finance_accounts'))return [[{company_id:row.company_id}]]
   if(q.startsWith('SELECT opening_balance FROM finance_accounts'))return [[{opening_balance:row.opening_balance}]]
   if(q.startsWith('SELECT MAX(happened_at)'))return [[{max_date:null}]]
   if(q.startsWith('SELECT id FROM finance_account_transactions'))return [hasTransactions?[{id:31}]:[]]
   if(q.startsWith('INSERT INTO finance_account_transactions')) {
    transactions.push({direction:args[1],amount:args[2]})
    return [{insertId:transactions.length}]
   }
   if(q.includes('AS fractional_count')) {
    const delta=transactions.reduce((sum,t)=>sum+(t.direction===1?1n:-1n)*money.moneyUnits(t.amount),0n)
    return [[{delta:money.moneyText(delta),fractional_count:0}]]
   }
   if(q.startsWith('UPDATE finance_accounts SET current_balance'))row.current_balance=args[0]
   if(q.startsWith('UPDATE finance_accounts')||q.startsWith('UPDATE finance_account_transactions'))return [{affectedRows:1}]
   throw Error('Unexpected money projection '+q)
  },
 }
 const operationRequest = {
  async beginResourceOperationRequest(_conn,{requestKey,action,userId,resourceId}) {
   const key=JSON.stringify([requestKey,action,userId,resourceId])
   return {key,replay:receipts.has(key),responseData:receipts.get(key)}
  },
  async completeOperationRequest(_conn,{key},{data}) { receipts.set(key,data) },
 }
 const svc=load('modules/finance/finance-accounts.service.js',{'../../utils/decimalMoney':money,'../../utils/cashMoney':cash,'../../config/db':{pool:{getConnection:async()=>conn}},'../../utils/AppError':AppError,'../../constants/voucherSource':require('../backend/src/constants/voucherSource'),'../../utils/backendTime':{beijingTodayYmd:()=> '2026-11-24'},'../../utils/codeGenerator':{},'../../utils/pagination':{},'../../utils/operationRequest':operationRequest,'../accounting/finance-period.guard':{async assertFinancePeriodOpen(){return {}}}})
 return {svc,conn,sql,row,transactions}
}
test('legacy fractional account metadata edit and explicit identical amount preserve old money',async()=>{
 for(const openingBalance of [undefined,'0.0001']){const f=accountFixture();await f.svc.update(1,{name:'保留原账',type:1,isActive:false,openingBalance});assert.equal(f.sql.length,2);assert.equal(f.sql[1].args[5],'0.0001');assert.ok(!f.sql.some(s=>/SUM|current_balance=/.test(s.q))) }
})
test('used bank account cannot change voucher account class to cash',async()=>{
 const f=accountFixture({hasTransactions:true});await assert.rejects(f.svc.update(1,{name:'x',type:2}),e=>e.statusCode===409&&e.code==='FINANCE_ACCOUNT_POSTING_CLASS_LOCKED')
 assert.match(f.sql[0].q,/FOR UPDATE/);assert.match(f.sql[1].q,/FOR UPDATE/)
 assert.equal(f.sql.some(s=>s.q.startsWith('UPDATE')),false)
})
test('unused bank can become cash and used bank can change to another 1002 type',async()=>{
 for(const [hasTransactions,type] of [[false,2],[true,3]]){const f=accountFixture({hasTransactions});await f.svc.update(1,{name:'x',type});assert.equal(f.sql.at(-1).args[1],type)}
})
test('new ordinary funds cannot use a legacy account belonging to a book whose period was not locked',async()=>{
 const f=accountFixture({companyId:2,balance:'0.00'})
 await assert.rejects(f.svc.recordTransaction(f.conn,{accountId:1,direction:1,amount:1,bizType:1,happenedAt:'2026-11-18'}),e=>e.statusCode===409&&e.code==='FINANCE_ACCOUNT_COMPANY_MISMATCH')
 assert.equal(f.sql.length,1)
})
test('account real monetary edit and adjustment still reject old fractional source',async()=>{
 const f=accountFixture();await assert.rejects(f.svc.update(1,{name:'x',type:1,openingBalance:'0.01'}),e=>e.statusCode===409)
 await assert.rejects(f.svc.adjust(1,{targetBalance:'0.01',expectedBalance:0},{}),e=>e.statusCode===409&&e.code==='CASH_LEGACY_PRECISION_REVIEW_REQUIRED')
 assert.equal(f.sql.some(s=>s.q.startsWith('UPDATE')),false)
})
test('余额调整锁内拒绝过期预览，并保留当时的最新余额和全部流水', async () => {
 const f=accountFixture({balance:'130.0000'})
 await assert.rejects(f.svc.adjust(1,{targetBalance:120,expectedBalance:100},{operatorId:2},'stale'),
  e=>e.statusCode===409&&e.code==='FINANCE_ACCOUNT_BALANCE_CHANGED'&&e.data.currentBalance===130)
 assert.equal(f.row.current_balance,'130.0000')
 assert.equal(f.transactions.length,0)
 assert.ok(f.sql.some(s=>/SELECT \* FROM finance_accounts.*FOR UPDATE/.test(s.q)))
})
test('重核后余额调整写入正确方向，同键提交只返回原回执', async () => {
 const f=accountFixture({balance:'130.0000'})
 const body={targetBalance:120,expectedBalance:130}
 const result=await f.svc.adjust(1,body,{operatorId:2},'reconfirmed')
 assert.equal(result.diff,-10)
 assert.equal(result.balance,120)
 assert.deepEqual(await f.svc.adjust(1,body,{operatorId:2},'reconfirmed'),result)
 assert.deepEqual(f.transactions,[{direction:2,amount:'10.0000'}])
})
test('customer refund backfill denies wrong warehouse before raw stored amount and application writes',async()=>{
 let applications=0
 const pool={
  query:async()=>[[{sale_order_id:1}]],
  async getConnection(){assert.fail('退款仓库范围拒绝后应在业务事务前停下')},
 }
 const svc=load('modules/refunds/refund-orders.service.js',{'../../utils/cashMoney':cash,'../../config/db':{pool},'../../utils/AppError':AppError,'../../utils/backendTime':{},'../../utils/codeGenerator':{},'../../utils/statusTransition':{},'../../utils/operationRequest':{},'../../constants/documentStatusRules':{assertStatusAction(){}},'../../utils/requestContext':{},'../payments/payment-events.service':{},'../payments/reconciliation-statements.service':{},'../finance/finance-accounts.service':{},'../../utils/pagination':{},'../../utils/saleDocumentScope':{async assertSaleDocumentInScope(){throw new AppError('范围拒绝',403,'WAREHOUSE_SCOPE_DENIED')}},'../accounting/finance-period.guard':{async recordBackfillApplication(){applications++}},'../accounting/accounting.period-lock':{async lockAccountingCompanyShared(){assert.fail('不应获取账套锁')}},'../../utils/selfApprove':{async assertNotSelfApproval(){}}})
 await assert.rejects(svc.execute(1,{},[2],'key',{backfill:{mode:'apply'}}),e=>e.statusCode===403&&e.code==='WAREHOUSE_SCOPE_DENIED'&&!e.data?.rawAmount);assert.equal(applications,0)
})
test('RT receive/check/putaway deny wrong scope/PDA before money proof or RT locks',async()=>{
 const scope=load('utils/warehouseScope.js',{'../config/db':{},'./AppError':AppError})
 for(const action of ['receive','check','putaway'])for(const auth of [{scopeWarehouseIds:[2],pdaWarehouseId:1},{scopeWarehouseIds:[1],pdaWarehouseId:2},{scopeWarehouseIds:[1],pdaWarehouseId:null}]){
  const calls=[],conn={query:async q=>{calls.push(q);assert.equal(q,'SELECT warehouse_id FROM return_tasks WHERE id=? AND deleted_at IS NULL');return [[{warehouse_id:1}]]}}
  const moneyProof=()=>{throw new AppError('must not reveal',409,'CASH_LEGACY_PRECISION_REVIEW_REQUIRED',{rawAmount:'0.0067'})}
  const svc=load('modules/return-tasks/return-tasks.service.js',{'../../constants/returnTaskStatus':require('../backend/src/constants/returnTaskStatus'),'../../utils/unitConversion':{},'../../utils/qtyPrecision':{},'../../config/db':{},'../../utils/AppError':AppError,'../../engine/containerEngine':{CONTAINER_STATUS:{REJECTED:5}},'../../utils/codeGenerator':{},'../../utils/statusTransition':{lockStatusRow(){throw Error('No RT lock before scope')}},'../../utils/operationRequest':{},'../../utils/warehouseScope':scope,'./return-tasks.labels':{},'../sale/sale.ordinary-return-money':{lockReturn:moneyProof},'../sale/sale.commercial-returns':{lockExecution:moneyProof}})
  await assert.rejects(svc[action](conn,3,{productId:1,passedQty:1,...auth}),e=>e.statusCode===403&&!e.data?.rawAmount)
  assert.equal(calls.length,1)
 }
})
