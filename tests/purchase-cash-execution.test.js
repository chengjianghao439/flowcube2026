'use strict'
// Real finance services with finite SQL adapters. No DB, HTTP, identities or
// concurrency execution. These assertions do not prove MySQL locking/commit.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const root=path.resolve(__dirname,'../backend/src'),AppError=require('../backend/src/utils/AppError'),cash=require('../backend/src/utils/cashMoney'),purchase=require('../backend/src/modules/purchase/purchase.cash-money')
function load(file,deps){const filename=path.join(root,file),module={exports:{}};let code=fs.readFileSync(filename,'utf8');if(process.env.PURCHASE_EXECUTION_MUTANT==='legacy_float'&&file==='modules/inbound-tasks/inbound-tasks.settle.js')code=code.replace('const total=cash.cashNumber(grossCents>returnedCents?grossCents-returnedCents:0n)','const total=Math.max(0,Number(amount)-Number(returnedAmount))');vm.runInNewContext(code,{module,require:n=>{assert.ok(Object.hasOwn(deps,n),'Unstubbed '+file+': '+n);return deps[n]}},{filename});return module.exports}
const scope={assertInScope(ids,w){if(ids&&!ids.includes(Number(w)))throw new AppError('范围拒绝',403,'WAREHOUSE_SCOPE_DENIED')},scopeFilter:()=>({sql:'',params:[]})}
const status=require('../backend/src/constants/documentStatusRules'),transition=require('../backend/src/utils/statusTransition'),decimal=require('../backend/src/modules/accounting/voucher-sale-money')
function fixture({legacy=false,price='0.33333333',quantity=3,gross='1.00',received=3,audited=3,paid='0.00',initialAP=true}={}){
 const po={id:9,order_no:'PO9',supplier_id:4,supplier_name:'fixture',warehouse_id:2,status:2,total_amount:gross,created_at:'2026-10-14',settlement_type:2,payment_terms_days:30},original=[{id:1,order_id:9,product_id:101,unit:'个',quantity,unit_price:price,amount:gross}],returns=[],items=[],events=[],writes=[],queries=[]
 if(!legacy)po.cash_basis=purchase.freezeBasis(po,original)
 let next=20,nextItem=100,ap=initialAP?{id:70,type:1,order_id:9,order_no:'PO9',total_amount:cash.cashText(purchase.cashTarget(po.cash_basis||purchase.legacyBasis(po,original),[{id:1,quantity:audited}])),paid_amount:paid,balance:null}:null
 if(ap){ap.balance=cash.cashNumber(cash.storedCashCents(ap.total_amount)-cash.storedCashCents(paid));if(po.cash_basis)ap.cash_projection=purchase.payableProjection(po.cash_basis,[{id:1,quantity:audited}],[])}
 const conn={beginTransaction:async()=>{},commit:async()=>{},rollback:async()=>{},release(){},query:async(q,args=[])=>{queries.push(q)
  if(q.startsWith('SET TRANSACTION'))return [{}]
  if(q.includes('FROM inbound_task_items i') && q.includes('AS source_item_id'))return [[{
    id:70,purchase_order_id:9,purchase_item_id:1,product_id:101,
    source_item_id:1,source_order_id:9,source_product_id:101,task_warehouse_id:2,source_warehouse_id:2,
  }]]
  if(q.includes("source_ref_type='purchase_order'") && q.includes('FROM inventory_containers'))return [[]]
  if(q.includes('FROM purchase_orders'))return [[{...po}]]
  if(q.includes('FROM purchase_order_items'))return [original.map(i=>({...i,received_qty:received,returned_qty:returns.filter(r=>r.status!==4).reduce((s,r)=>s+items.filter(v=>v.return_id===r.id&&v.purchase_item_id===i.id).reduce((n,v)=>n+Number(v.quantity),0),0)}))]
  if(q.includes('FROM purchase_return_items')){let rows=items;if(q.includes('return_id IN'))rows=rows.filter(i=>args[0].includes(i.return_id));else if(q.includes('pri JOIN')||q.includes('JOIN purchase_returns'))rows=rows.filter(i=>returns.find(r=>r.id===i.return_id)?.status!==4);else if(q.includes('WHERE pri.return_id')||q.includes('WHERE return_id'))rows=rows.filter(i=>i.return_id===Number(args[0]));return [rows.map(i=>({...i,source_item_id:i.purchase_item_id,source_order_id:9,source_product_id:i.product_id}))]}
  if(q.includes('FROM purchase_returns')){if(/WHERE purchase_order_id/.test(q))return [returns.filter(r=>q.includes('status=3')?r.status===3:q.includes('status<>4')?r.status!==4:true).map(r=>({...r}))];return [[{...returns.find(r=>r.id===Number(args[0]))}]]}
  if(q.startsWith('SELECT iti.purchase_item_id AS id'))return [audited?[{id:1,quantity:audited}]:[]]
  if(q.includes('FROM payment_records'))return [ap?[{...ap}]:[]]
  if(q.includes('FROM reconciliation_statement_items'))return [[]]
  if(q.startsWith('INSERT INTO purchase_returns')){const id=next++;returns.push({id,return_no:args[0],supplier_id:args[1],supplier_name:args[2],warehouse_id:args[3],warehouse_name:args[4],purchase_order_id:args[5],purchase_order_no:args[6],total_amount:args[7],status:1});writes.push(q);return [{insertId:id}]}
  if(q.startsWith('INSERT INTO purchase_return_items')){items.push({id:nextItem++,return_id:args[0],purchase_item_id:args[1],product_id:args[2],product_code:args[3],product_name:args[4],unit:args[8],quantity:args[10],unit_price:args[13],amount:args[14]});writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('UPDATE purchase_returns SET cash_execution_basis')){returns.find(r=>r.id===args[1]).cash_execution_basis=JSON.parse(args[0]);writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('UPDATE payment_records SET cash_projection')){ap.cash_projection=JSON.parse(args[0]);writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('UPDATE payment_records SET total_amount')){[ap.total_amount,ap.balance,ap.status]=args;writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('UPDATE `purchase_returns`')||/UPDATE purchase_returns\s+SET status/.test(q)){const r=returns.find(r=>r.id===Number(args.at(-2)));r.status=Number(args[0]);writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('INSERT INTO payment_records')){ap={...(ap||{id:70,type:1,order_id:9,order_no:'PO9',paid_amount:0}),total_amount:args[3],balance:cash.cashNumber(cash.storedCashCents(args[3])-cash.storedCashCents(ap?.paid_amount||0)),cash_projection:JSON.parse(args.at(-1))};writes.push(q);return [{affectedRows:1}]}
  throw Error('Unexpected SQL '+q)
 }}
 const payment=load('modules/returns/returns.helpers.js',{'../../utils/cashMoney':cash,'../../utils/AppError':AppError,'../../utils/codeGenerator':{},'../payments/payment-events.service':{PAYMENT_EVENT:{},record:async()=>{}},'../payments/reconciliation-statements.service':{refreshSettlement:async()=>{}},'../../utils/requestContext':{getRequestId:()=>null},'../purchase/purchase.cash-money':purchase})
 const locks=load('modules/returns/returns.purchase-lock.js',{'../../utils/AppError':AppError,'../../utils/warehouseScope':scope,'../../utils/statusTransition':transition,'../purchase/purchase.cash-money':purchase})
 const returnEvents={RETURN_EVENT:{},record:async(...a)=>events.push(a)}
 const shipment=load('modules/returns/returns.shipment-command.js',{
   '../../utils/AppError':AppError,'../../utils/statusTransition':transition,'../../constants/documentStatusRules':status,
   '../../constants/returnTaskStatus':require('../backend/src/constants/returnTaskStatus'),'../../engine/containerEngine':{},
   '../../utils/requestContext':{getRequestId:()=>null},'./return-events.service':returnEvents,'./returns.helpers':payment,
   '../purchase/purchase.cash-money':purchase,'../../utils/cashMoney':cash,'../../utils/costBasis':require('../backend/src/utils/costBasis'),
 })
 const svc=load('modules/returns/returns-purchase.service.js',{'./returns.shipment-command':shipment,'../../config/db':{pool:{getConnection:async()=>conn}},'../../utils/AppError':AppError,'../../utils/statusTransition':transition,'../../constants/documentStatusRules':status,'./return-events.service':returnEvents,'../../constants/warehouseTaskStatus':{WT_STATUS_NAME:{},WT_STATUS_ACTIVE:[]},'../../utils/requestContext':{getRequestId:()=>null},'../../utils/operationRequest':{beginCreationOperationRequest:async()=>({replay:false}),completeOperationRequest:async()=>{}},'./returns.helpers':{...payment,genNo:async()=>`PR${next}`},'../../utils/warehouseScope':scope,'../../utils/unitConversion':{foldEntryItems:async(_c,rs)=>rs.map(i=>({...i,unit:'个',entryUnit:'个',entryQty:i.quantity,conversionRate:1}))},'../../utils/pagination':{},'../refunds/supplier-refunds.pr-gate':{assertNoPendingRefund:async()=>({received:false})},'./returns.purchase-lock':locks,'../purchase/purchase.cash-money':purchase,'../../utils/cashMoney':cash,'../warehouse-tasks/warehouse-tasks.service':{createForPurchaseReturn:async()=>({taskId:4,taskNo:'WT4'})},'../../engine/reservationEngine':{reserve:async()=>{},releaseByRef:async()=>{}}})
 const settle=load('modules/inbound-tasks/inbound-tasks.settle.js',{'../../constants/documentStatusRules':status,'../../constants/settlementType':require('../backend/src/constants/settlementType'),'../../utils/statusTransition':transition,'./inbound-purchase-source':require('../backend/src/modules/inbound-tasks/inbound-purchase-source'),'../../utils/cashMoney':cash,'../purchase/purchase.cash-money':purchase,'../accounting/voucher-sale-money':decimal,'../payments/reconciliation-statements.service':{refreshSettlement:async()=>{}}})
 const rf=load('modules/refunds/supplier-refunds.source.js',{'./supplier-refunds.rules':require('../backend/src/modules/refunds/supplier-refunds.rules'),'./supplier-refunds.actor':{assertScope:()=>{}},'../../utils/decimalMoney':require('../backend/src/utils/decimalMoney'),'../../utils/AppError':AppError,'../purchase/purchase.cash-money':purchase,'../../utils/cashMoney':cash,'../accounting/voucher-sale-money':decimal})
 return{conn,po,original,returns,items,events,writes,queries,svc,payment,settle,rf,get ap(){return ap},set audited(q){audited=q},create:q=>svc.createPR({supplierId:4,supplierName:'fixture',warehouseId:2,warehouseName:'fixture',purchaseOrderId:9,purchaseOrderNo:'PO9',items:[{sourceItemId:1,productId:101,productCode:'P101',productName:'fixture',unit:'个',quantity:q,unitPrice:999}],operator:{userId:1,realName:'fixture'},requestKey:'fixture',scopeWarehouseIds:[2]}),async ship(id){const row=returns.find(r=>r.id===id);row.status=2;const context=await locks.lockPurchaseReturn(conn,row,[2],{cashProof:true});await svc.syncPurchaseReturnShipped(conn,id,{taskId:4,taskNo:'WT4',operator:{userId:1},lockedPurchaseReturn:context})}}
}
test('real create freezes .33/.33/.34 with original price8 and RF source accepts fixed tail .34',async()=>{const f=fixture();for(let i=0;i<3;i++)await f.create(1);assert.deepEqual(f.returns.map(r=>r.total_amount),[.33,.33,.34]);assert.equal(f.items[0].unit_price,.33333333);const source=await f.rf.heads(f.conn,f.returns[2],{},true);assert.equal(source.gross,3400n);assert.equal(source.identity.pr.items[0].unitPrice,'0.33333333');for(const n of [2,0,1])await f.ship(f.returns[n].id);assert.equal(f.ap.total_amount,0);assert.equal(f.ap.cash_projection.executedCredit,'1.00')})
test('real creation after early cancellation preserves remaining tail quote and releases only .33',async()=>{const f=fixture();for(let i=0;i<3;i++)await f.create(1);const frozen=JSON.stringify(f.returns[2].cash_execution_basis);f.returns[0].status=4;await f.create(1);assert.equal(f.returns[3].total_amount,.33);assert.equal(JSON.stringify(f.returns[2].cash_execution_basis),frozen)})
test('existing AP .33 cannot execute new .67 even paid0; no clamp or projection write',async()=>{const f=fixture({audited:1});await f.create(2);const before=f.writes.length;await assert.rejects(f.svc.confirmPR(f.returns[0].id,null,[2]),e=>e.statusCode===409);await assert.rejects(f.ship(f.returns[0].id),e=>e.statusCode===409);assert.equal(f.ap.total_amount,'0.33');assert.equal(f.writes.length,before)})
test('no AP unaudited return executes without fabricating AP and later partial audit keeps pending credit',async()=>{const f=fixture({audited:0,initialAP:false});await f.create(2);await f.ship(f.returns[0].id);assert.equal(f.ap,null);f.audited=1;await f.settle.recomputePurchasePayable(f.conn,9);assert.equal(f.ap,null);f.audited=3;await f.settle.recomputePurchasePayable(f.conn,9);assert.equal(f.ap.total_amount,.34);assert.equal(f.ap.cash_projection.executedCredit,'0.66');assert.equal(f.ap.cash_projection.pendingCredit,'0.00')})
test('real AP recompute preserves pending credit only from earlier legal noAP timing',async()=>{const f=fixture({audited:0,initialAP:false});await f.create(2);await f.ship(f.returns[0].id);f.audited=3;await f.settle.recomputePurchasePayable(f.conn,9);f.audited=1;await f.settle.recomputePurchasePayable(f.conn,9);assert.equal(f.ap.total_amount,0);assert.equal(f.ap.cash_projection.pendingCredit,'0.33')})
test('legacy integer-price source proves ordinary whole-cent continuity without upgrading old PO',async()=>{const f=fixture({legacy:true,price:1,quantity:3,gross:3});await f.create(1);assert.equal(f.po.cash_basis,undefined);assert.ok(f.returns[0].cash_execution_basis.legacyBasis);await f.ship(f.returns[0].id);assert.equal(f.ap.total_amount,2);assert.equal(f.ap.cash_projection,undefined)})
test('fixed source or prior projection tampering refuses before new financial writes',async()=>{const f=fixture();await f.create(1);f.items[0].amount=.34;await assert.rejects(f.rf.heads(f.conn,f.returns[0],{},true),e=>e.statusCode===409);f.items[0].amount=.33;f.ap.cash_projection.payable='.99';const before=f.writes.length;await assert.rejects(f.ship(f.returns[0].id),e=>e.statusCode===409);assert.equal(f.writes.length,before)})

test('actual legacy recompute subtracts two valid stored-cent SUM texts without binary cancellation',async()=>{const writes=[],order=[],conn={query:async(q,args=[])=>{if(q.includes('FROM purchase_orders'))return [[{id:9,order_no:'PO9',supplier_name:'fixture',created_at:'2026-10-14',settlement_type:2,payment_terms_days:30}]];if(q.includes(' AS amount'))return [[{amount:'9999999999.9900'}]];if(q.includes(' AS returnedAmount'))return [[{returnedAmount:'9999999999.9800'}]];if(q.includes('FROM payment_records'))return [[]];if(q.startsWith('INSERT INTO payment_records')){writes.push(args);return [{affectedRows:1}]};throw Error('Unexpected legacy SQL '+q)}};const svc=load('modules/inbound-tasks/inbound-tasks.settle.js',{'../../constants/documentStatusRules':status,'../../constants/settlementType':require('../backend/src/constants/settlementType'),'../../utils/statusTransition':transition,'./inbound-purchase-source':{assertPurchaseSettlementSources:async()=>order.push('source')},'../../utils/cashMoney':cash,'../purchase/purchase.cash-money':purchase,'../payments/reconciliation-statements.service':{refreshSettlement:async()=>{throw Error('No statement')}}});await svc.recomputePurchasePayable(conn,9);assert.deepEqual(order,['source']);assert.equal(writes.length,1);assert.equal(writes[0][3],.01);assert.equal(cash.cashCents(writes[0][3]),1n)})

for (const legacy of [true, false]) for (const sourceReadMode of ['locked', 'current']) {
  test(`应付重算先核收货来源再写金额与投影（旧单=${legacy}, ${sourceReadMode}）`, async () => {
    const f = fixture({ legacy, price: '8', quantity: 4, gross: '32.00', audited: 2 })
    const query = f.conn.query
    const before = JSON.stringify(f.ap)
    f.conn.query = async (sql, args) => {
      const result = await query(sql, args)
      if (sql.includes('AS source_item_id') && sql.includes('FROM inbound_task_items i')) {
        assert.doesNotMatch(sql, /FOR SHARE|FOR UPDATE/)
        result[0][0].task_warehouse_id = 9
      }
      return result
    }
    await assert.rejects(f.settle.recomputePurchasePayable(f.conn, 9, { sourceReadMode }),
      { code: 'INBOUND_PURCHASE_SOURCE_INVALID', statusCode: 409 })
    assert.equal(JSON.stringify(f.ap), before)
    assert.deepEqual(f.writes, [])
  })
}
