'use strict'
// Real services with finite SQL adapters and an isolated in-memory UPDATE.
// No MySQL, HTTP or external identities. Concurrency and commits need separate checks.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const paymentBalances = require('../backend/src/modules/payments/payment-balances')
const root=path.resolve(__dirname,'../backend/src'),AppError=require('../backend/src/utils/AppError'),cash=require('../backend/src/utils/cashMoney'),purchase=require('../backend/src/modules/purchase/purchase.cash-money')
function load(file,deps){const filename=path.join(root,file),module={exports:{}};let code=fs.readFileSync(filename,'utf8');if(process.env.PURCHASE_EXECUTION_MUTANT==='legacy_float'&&file==='modules/inbound-tasks/inbound-tasks.settle.js')code=code.replace('const total=cash.cashNumber(grossCents>returnedCents?grossCents-returnedCents:0n)','const total=Math.max(0,Number(amount)-Number(returnedAmount))');vm.runInNewContext(code,{module,require:n=>{assert.ok(Object.hasOwn(deps,n),'Unstubbed '+file+': '+n);return deps[n]}},{filename});return module.exports}
const scope={assertInScope(ids,w){if(ids&&!ids.includes(Number(w)))throw new AppError('范围拒绝',403,'WAREHOUSE_SCOPE_DENIED')},scopeFilter:()=>({sql:'',params:[]})}
const status=require('../backend/src/constants/documentStatusRules'),transition=require('../backend/src/utils/statusTransition'),decimal=require('../backend/src/modules/accounting/voucher-sale-money')
function fixture({legacy=false,price='0.33333333',quantity=3,gross='1.00',received=3,audited=3,paid='0.00',initialAP=true,refreshSettlement=async()=>{}}={}){
 const po={id:9,order_no:'PO9',supplier_id:4,supplier_name:'fixture',warehouse_id:2,status:2,total_amount:gross,created_at:'2026-10-14',settlement_type:2,payment_terms_days:30},original=[{id:1,order_id:9,product_id:101,unit:'个',quantity,unit_price:price,amount:gross}],returns=[],items=[],events=[],writes=[],queries=[]
 if(!legacy)po.cash_basis=purchase.freezeBasis(po,original)
 let next=20,nextItem=100,ap=initialAP?{id:70,type:1,order_id:9,order_no:'PO9',total_amount:cash.cashText(purchase.cashTarget(po.cash_basis||purchase.legacyBasis(po,original),[{id:1,quantity:audited}])),paid_amount:paid,balance:null}:null
 if(ap){ap.balance=cash.cashNumber(cash.storedCashCents(ap.total_amount)-cash.storedCashCents(paid));if(po.cash_basis)ap.cash_projection=purchase.payableProjection(po.cash_basis,[{id:1,quantity:audited}],[])}
 const adjustments = []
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
  if (q.includes('FROM payment_adjustments')) {
    assert.match(q, /payment_record_id=\? ORDER BY id FOR SHARE/)
    assert.deepEqual(Array.from(args), [ap.id])
    return [adjustments]
  }
  if(q.includes('FROM payment_records'))return [ap?[{...ap}]:[]]
  if(q.includes('FROM reconciliation_statement_items'))return [[]]
  if(q.startsWith('INSERT INTO purchase_returns')){const id=next++;returns.push({id,return_no:args[0],supplier_id:args[1],supplier_name:args[2],warehouse_id:args[3],warehouse_name:args[4],purchase_order_id:args[5],purchase_order_no:args[6],total_amount:args[7],status:1});writes.push(q);return [{insertId:id}]}
  if(q.startsWith('INSERT INTO purchase_return_items')){items.push({id:nextItem++,return_id:args[0],purchase_item_id:args[1],product_id:args[2],product_code:args[3],product_name:args[4],unit:args[8],quantity:args[10],unit_price:args[13],amount:args[14]});writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('UPDATE purchase_returns SET cash_execution_basis')){returns.find(r=>r.id===args[1]).cash_execution_basis=JSON.parse(args[0]);writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('UPDATE payment_records SET cash_projection')){ap.cash_projection=JSON.parse(args[0]);writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('UPDATE payment_records SET total_amount')){[ap.total_amount,ap.balance,ap.status]=args;writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('UPDATE `purchase_returns`')||/UPDATE purchase_returns\s+SET status/.test(q)){const r=returns.find(r=>r.id===Number(args.at(-2)));r.status=Number(args[0]);writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('UPDATE payment_records SET confirm_status')){ap=applySettlementUpdate(ap,q,args);writes.push(q);return [{affectedRows:1}]}
  if(q.startsWith('INSERT INTO payment_records')){
    assert.equal(ap,null)
    assert.doesNotMatch(q,/ON DUPLICATE|INSERT IGNORE/i)
    assert.equal(q.includes('cash_projection'),!legacy)
    assert.equal((q.match(/\?/g)||[]).length,args.length)
    ap={id:70,type:1,order_id:9,order_no:'PO9',paid_amount:0,total_amount:args[3],balance:args[4]}
    if(!legacy)ap.cash_projection=JSON.parse(args.at(-1))
    writes.push(q)
    return [{affectedRows:1}]
  }
  throw Error('Unexpected SQL '+q)
 }}
 const adjustmentRules = require('../backend/src/modules/payments/record-adjustments')
 const payment=load('modules/returns/returns.helpers.js',{'../payments/party-identity':require('../backend/src/modules/payments/party-identity'),'../payments/payment-balances':paymentBalances,'../payments/record-adjustments':adjustmentRules,'../../utils/cashMoney':cash,'../../utils/AppError':AppError,'../../utils/codeGenerator':{},'../payments/payment-events.service':{PAYMENT_EVENT:{},record:async()=>{}},'../payments/reconciliation-statements.service':{refreshSettlement:async()=>{}},'../../utils/requestContext':{getRequestId:()=>null},'../purchase/purchase.cash-money':purchase})
 const locks=load('modules/returns/returns.purchase-lock.js',{'../../utils/AppError':AppError,'../../utils/warehouseScope':scope,'../../utils/statusTransition':transition,'../purchase/purchase.cash-money':purchase})
 const returnEvents={RETURN_EVENT:{},record:async(...a)=>events.push(a)}
 const shipment=load('modules/returns/returns.shipment-command.js',{
   '../../utils/AppError':AppError,'../../utils/statusTransition':transition,'../../constants/documentStatusRules':status,
   '../../constants/returnTaskStatus':require('../backend/src/constants/returnTaskStatus'),'../../engine/containerEngine':{},
   '../../utils/requestContext':{getRequestId:()=>null},'./return-events.service':returnEvents,'./returns.helpers':payment,
   '../purchase/purchase.cash-money':purchase,'../../utils/cashMoney':cash,'../../utils/costBasis':require('../backend/src/utils/costBasis'),
 })
 const svc=load('modules/returns/returns-purchase.service.js',{'./returns.shipment-command':shipment,'../../config/db':{pool:{getConnection:async()=>conn}},'../../utils/AppError':AppError,'../../utils/statusTransition':transition,'../../constants/documentStatusRules':status,'../../constants/purchaseOrderStatus':require('../backend/src/constants/purchaseOrderStatus'),'./return-events.service':returnEvents,'../../constants/warehouseTaskStatus':{WT_STATUS_NAME:{},WT_STATUS_ACTIVE:[]},'../../utils/requestContext':{getRequestId:()=>null},'../../utils/operationRequest':{beginCreationOperationRequest:async()=>({replay:false}),completeOperationRequest:async()=>{}},'./returns.helpers':{...payment,genNo:async()=>`PR${next}`},'../../utils/warehouseScope':scope,'../../utils/unitConversion':{foldEntryItems:async(_c,rs)=>rs.map(i=>({...i,unit:'个',entryUnit:'个',entryQty:i.quantity,conversionRate:1}))},'../../utils/pagination':{},'../refunds/supplier-refunds.pr-gate':{assertNoPendingRefund:async()=>({received:false})},'./returns.purchase-lock':locks,'../purchase/purchase.cash-money':purchase,'../../utils/cashMoney':cash,'../warehouse-tasks/warehouse-tasks.service':{createForPurchaseReturn:async()=>({taskId:4,taskNo:'WT4'})},'../../engine/reservationEngine':{reserve:async()=>{},releaseByRef:async()=>{}}})
 const settle=load('modules/inbound-tasks/inbound-tasks.settle.js',{'../payments/payment-balances':paymentBalances,'../../utils/AppError':AppError,'../payments/record-adjustments':adjustmentRules,'../../constants/documentStatusRules':status,'../../constants/settlementType':require('../backend/src/constants/settlementType'),'../../utils/statusTransition':transition,'./inbound-purchase-source':require('../backend/src/modules/inbound-tasks/inbound-purchase-source'),'../../utils/cashMoney':cash,'../purchase/purchase.cash-money':purchase,'../accounting/voucher-sale-money':decimal,'../payments/reconciliation-statements.service':{refreshSettlement}})
 const rf=load('modules/refunds/supplier-refunds.source.js',{'./supplier-refunds.rules':require('../backend/src/modules/refunds/supplier-refunds.rules'),'./supplier-refunds.actor':{assertScope:()=>{}},'../../utils/decimalMoney':require('../backend/src/utils/decimalMoney'),'../../utils/AppError':AppError,'../purchase/purchase.cash-money':purchase,'../../utils/cashMoney':cash,'../accounting/voucher-sale-money':decimal})
 return{conn,po,original,returns,items,events,writes,queries,svc,payment,settle,rf,adjustments,get ap(){return ap},set audited(q){audited=q},create:q=>svc.createPR({supplierId:4,supplierName:'fixture',warehouseId:2,warehouseName:'fixture',purchaseOrderId:9,purchaseOrderNo:'PO9',items:[{sourceItemId:1,productId:101,productCode:'P101',productName:'fixture',unit:'个',quantity:q,unitPrice:999}],operator:{userId:1,realName:'fixture'},requestKey:'fixture',scopeWarehouseIds:[2]}),async ship(id){const row=returns.find(r=>r.id===id);row.status=2;const context=await locks.lockPurchaseReturn(conn,row,[2],{cashProof:true});await svc.syncPurchaseReturnShipped(conn,id,{taskId:4,taskNo:'WT4',operator:{userId:1},lockedPurchaseReturn:context})}}
}
test('real create freezes .33/.33/.34 with original price8 and RF source accepts fixed tail .34',async()=>{const f=fixture();for(let i=0;i<3;i++)await f.create(1);assert.deepEqual(f.returns.map(r=>r.total_amount),[.33,.33,.34]);assert.equal(f.items[0].unit_price,.33333333);const source=await f.rf.heads(f.conn,f.returns[2],{},true);assert.equal(source.gross,3400n);assert.equal(source.identity.pr.items[0].unitPrice,'0.33333333');for(const n of [2,0,1])await f.ship(f.returns[n].id);assert.equal(f.ap.total_amount,0);assert.equal(f.ap.cash_projection.executedCredit,'1.00')})
test('real creation after early cancellation preserves remaining tail quote and releases only .33',async()=>{const f=fixture();for(let i=0;i<3;i++)await f.create(1);const frozen=JSON.stringify(f.returns[2].cash_execution_basis);f.returns[0].status=4;await f.create(1);assert.equal(f.returns[3].total_amount,.33);assert.equal(JSON.stringify(f.returns[2].cash_execution_basis),frozen)})
test('existing AP .33 cannot execute new .67 even paid0; no clamp or projection write',async()=>{const f=fixture({audited:1});await f.create(2);const before=f.writes.length;await assert.rejects(f.svc.confirmPR(f.returns[0].id,null,[2]),e=>e.statusCode===409);await assert.rejects(f.ship(f.returns[0].id),e=>e.statusCode===409);assert.equal(f.ap.total_amount,'0.33');assert.equal(f.writes.length,before)})
test('no AP unaudited return executes without fabricating AP and later partial audit keeps pending credit',async()=>{const f=fixture({audited:0,initialAP:false});await f.create(2);await f.ship(f.returns[0].id);assert.equal(f.ap,null);f.audited=1;await f.settle.recomputePurchasePayable(f.conn,9);assert.equal(f.ap,null);f.audited=3;await f.settle.recomputePurchasePayable(f.conn,9);assert.equal(f.ap.total_amount,.34);assert.equal(f.ap.cash_projection.executedCredit,'0.66');assert.equal(f.ap.cash_projection.pendingCredit,'0.00')})
test('real AP recompute preserves pending credit only from earlier legal noAP timing',async()=>{const f=fixture({audited:0,initialAP:false});await f.create(2);await f.ship(f.returns[0].id);f.audited=3;await f.settle.recomputePurchasePayable(f.conn,9);f.audited=1;await f.settle.recomputePurchasePayable(f.conn,9);assert.equal(f.ap.total_amount,0);assert.equal(f.ap.cash_projection.pendingCredit,'0.33')})
test('legacy integer-price source proves ordinary whole-cent continuity without upgrading old PO',async()=>{const f=fixture({legacy:true,price:1,quantity:3,gross:3});await f.create(1);assert.equal(f.po.cash_basis,undefined);assert.ok(f.returns[0].cash_execution_basis.legacyBasis);await f.ship(f.returns[0].id);assert.equal(f.ap.total_amount,2);assert.equal(f.ap.cash_projection,undefined)})
test('fixed source or prior projection tampering refuses before new financial writes',async()=>{const f=fixture();await f.create(1);f.items[0].amount=.34;await assert.rejects(f.rf.heads(f.conn,f.returns[0],{},true),e=>e.statusCode===409);f.items[0].amount=.33;f.ap.cash_projection.payable='.99';const before=f.writes.length;await assert.rejects(f.ship(f.returns[0].id),e=>e.statusCode===409);assert.equal(f.writes.length,before)})

test('actual legacy recompute subtracts two valid stored-cent SUM texts without binary cancellation',async()=>{const writes=[],order=[],conn={query:async(q,args=[])=>{if(q.includes('FROM purchase_orders'))return [[{id:9,order_no:'PO9',supplier_name:'fixture',created_at:'2026-10-14',settlement_type:2,payment_terms_days:30}]];if(q.includes(' AS amount'))return [[{amount:'9999999999.9900'}]];if(q.includes(' AS returnedAmount'))return [[{returnedAmount:'9999999999.9800'}]];if(q.includes('FROM payment_records'))return [[]];if(q.startsWith('INSERT INTO payment_records')){writes.push(args);return [{affectedRows:1}]};throw Error('Unexpected legacy SQL '+q)}};const svc=load('modules/inbound-tasks/inbound-tasks.settle.js',{'../payments/payment-balances':paymentBalances,'../../utils/AppError':AppError,'../../constants/documentStatusRules':status,'../../constants/settlementType':require('../backend/src/constants/settlementType'),'../../utils/statusTransition':transition,'./inbound-purchase-source':{assertPurchaseSettlementSources:async()=>order.push('source')},'../../utils/cashMoney':cash,'../purchase/purchase.cash-money':purchase,'../payments/reconciliation-statements.service':{refreshSettlement:async()=>{throw Error('No statement')}}});await svc.recomputePurchasePayable(conn,9);assert.deepEqual(order,['source']);assert.equal(writes.length,1);assert.equal(writes[0][3],.01);assert.equal(cash.cashCents(writes[0][3]),1n)})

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

// 真正执行既有应付的单行 UPDATE。内存 SQLite 只补 GREATEST；不推断 MySQL 锁行为。
// MySQL 单表按赋值顺序求值，确认状态必须先与旧总额比较，不能只靠 SQLite 结果。
function applySettlementUpdate(ap, sql, params) {
  assert.match(sql, /SET\s+confirm_status\s*=\s*CASE\s+WHEN\s+total_amount\s*<>\s*\?/i)
  assert.match(sql, /WHERE id\s*=\s*\? AND type\s*=\s*1 AND order_id\s*=\s*\?/i)
  assert.doesNotMatch(sql, /settlement_type|due_date|paid_amount\s*=(?!=)/i)
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(':memory:')
  try {
    db.function('GREATEST', (a, b) => Math.max(a,b))
    db.exec('CREATE TABLE payment_records(id INTEGER PRIMARY KEY,type INTEGER,order_id INTEGER,total_amount NUMERIC,paid_amount NUMERIC,balance NUMERIC,status INTEGER,confirm_status INTEGER,cash_projection TEXT)')
    db.prepare('INSERT INTO payment_records VALUES(?,?,?,?,?,?,?,?,?)').run(
      ap.id, ap.type, ap.order_id, ap.total_amount, ap.paid_amount, ap.balance, ap.status ?? 1, ap.confirm_status ?? 1,
      ap.cash_projection ? JSON.stringify(ap.cash_projection) : null,
    )
    assert.equal(db.prepare(sql).run(...params).changes, 1)
    const row = db.prepare('SELECT * FROM payment_records').get()
    if (row.cash_projection) row.cash_projection = JSON.parse(row.cash_projection)
    else delete row.cash_projection
    return { ...ap, ...row }
  } finally { db.close() }
}

function settlementFixture(legacy, { hint = true, current = true, members = [3], now = members, missingStatement, insertError } = {}) {
  const events = []
  const f = fixture({
    legacy, price: 4, quantity: 3, gross: 12, audited: 1, paid: '1.00', initialAP: current,
    refreshSettlement: async (c, id, options) => {
      assert.equal(c, f.conn)
      assert.deepEqual({ ...options }, { currentRead: true, cashOnly: true })
      events.push('refresh:' + id)
    },
  })
  const query = f.conn.query
  let units
  f.conn.query = async (sql, args = []) => {
    const q = sql.replace(/\s+/g,' ').trim()
    if (q.includes(' AS amount FROM inbound_tasks')) return [[{ amount: String(units * 4) }]]
    if (q.includes(' AS returnedAmount FROM purchase_returns')) return [[{ returnedAmount: '0' }]]
    if (q.includes('FROM payment_records')) {
      assert.match(q, /WHERE type\s*=\s*1 AND order_id\s*=\s*\?/)
      assert.equal(args[0], 9)
      if (q.endsWith('FOR UPDATE')) {
        events.push('ap:X')
        return [current ? [{ ...f.ap }] : []]
      }
      events.push('hint')
      return [hint ? [{ id: 70 }] : []]
    }
    if (q.includes('FROM reconciliation_statement_items')) {
      const locked = q.endsWith('FOR SHARE')
      assert.match(q, /ORDER BY statement_id/)
      events.push(locked ? 'members:S' : 'members')
      return [(locked ? now : members).map(statement_id => ({ statement_id }))]
    }
    if (q.includes('FROM reconciliation_statements')) {
      assert.match(q, /WHERE id\s*=\s*\? FOR UPDATE$/)
      events.push('statement:X:' + args[0])
      return [missingStatement === args[0] ? [] : [{ id: args[0] }]]
    }
    if (q.startsWith('INSERT INTO payment_records')) {
      assert.doesNotMatch(q, /ON DUPLICATE|INSERT IGNORE/i)
      events.push('insert')
      if (insertError) throw insertError
      assert.deepEqual(Array.from(args.slice(0,6)), [9,'PO9','fixture',units*4,units*4,2])
      assert.match(q, /settlement_type,\s*due_date/)
      assert.match(q, /DATE_ADD\(DATE\(\?\), INTERVAL \? DAY\)/)
      assert.equal(args[7], 30)
      assert.equal(q.includes('cash_projection'), !legacy)
    }
    if (q.startsWith('UPDATE payment_records')) {
      events.push('update')
      assert.equal(q.includes('cash_projection'), !legacy)
    }
    return query(sql,args)
  }
  return { f, events, run(q, sourceReadMode = 'locked', forReceiptVoid = false) {
    units = q
    f.audited = q
    return f.settle.recomputePurchasePayable(f.conn, 9, { sourceReadMode, forReceiptVoid })
  } }
}

for (const legacy of [false, true]) {
  test('应付正额首建用唯一键，零额仍取当前读且不造空单，旧单=' + legacy, async () => {
    for (const mode of ['locked', 'current']) {
      const positive = settlementFixture(legacy, {hint:false,current:false})
      await positive.run(2,mode)
      assert.deepEqual(positive.events, ['hint','insert'])
      assert.equal(positive.f.ap.total_amount,8)
      assert.equal(positive.f.ap.balance,8)
      assert.equal(positive.f.ap.cash_projection?.payable, legacy ? undefined : '8.00')
      const zero = settlementFixture(legacy, {hint:false,current:false})
      await zero.run(0,mode)
      assert.deepEqual(zero.events, ['hint','ap:X'])
      assert.equal(zero.f.ap,null)
      const stale = settlementFixture(legacy, {hint:false,now:[]})
      await assert.rejects(stale.run(0,mode), {code:'PURCHASE_CASH_BASIS_REQUIRED',statusCode:409})
      assert.ok(stale.events.includes('ap:X'))
      assert.deepEqual(stale.f.writes,[])
    }
  })
  test('应付首建遇同单已提交只报待核，其余数据库异常原样上抛，旧单=' + legacy, async () => {
    for (const duplicate of [{code:'ER_DUP_ENTRY'},{errno:1062}]) {
      const x = settlementFixture(legacy, {hint:false,insertError:Object.assign(Error('synthetic'),duplicate)})
      const before = JSON.stringify(x.f.ap)
      await assert.rejects(x.run(2), {code:'PURCHASE_CASH_BASIS_REQUIRED',statusCode:409})
      assert.deepEqual(x.events,['hint','insert'])
      assert.deepEqual(x.f.writes,[])
      assert.equal(JSON.stringify(x.f.ap),before)
    }
    const insertError = Object.assign(Error('synthetic'), {code:'ER_LOCK_DEADLOCK',errno:1213})
    const x = settlementFixture(legacy, {hint:false,current:false,insertError})
    await assert.rejects(x.run(2), e => e === insertError)
    assert.deepEqual(x.events,['hint','insert'])
  })
  test('撤回收货以应付锁内实付额为准，部分付款或付清均不得冲销，旧单=' + legacy, async () => {
    for (const paid of [0.01, 4]) {
      const x = settlementFixture(legacy)
      Object.assign(x.f.ap, { paid_amount: paid, balance: 4 - paid, confirm_status: 1 })
      const before = JSON.stringify(x.f.ap)
      await assert.rejects(x.run(0, 'locked', true), e => {
        assert.equal(e.code, 'INBOUND_TASK_PAYABLE_PAID')
        assert.equal(e.statusCode, 409)
        assert.equal(e.data.paidTotal, paid)
        assert.equal(e.data.orders[0].orderNo, 'PO9')
        return true
      })
      assert.deepEqual(x.events, ['hint', 'members', 'statement:X:3', 'ap:X'])
      assert.deepEqual(x.f.writes, [])
      assert.equal(JSON.stringify(x.f.ap), before)
    }
    const unpaid = settlementFixture(legacy)
    Object.assign(unpaid.f.ap, { paid_amount: 0, balance: 4, confirm_status: 1 })
    await unpaid.run(0, 'locked', true)
    assert.deepEqual(unpaid.events.slice(-2), ['update', 'refresh:3'])
    assert.equal(unpaid.f.ap.total_amount, 0)
    assert.equal(unpaid.f.ap.confirm_status, 0)
  })
  test('已有应付按对账单、应付、成员顺序锁定，更新原行后刷新，旧单=' + legacy, async () => {
    for (const [qty, paid, status, confirm] of [[1,1,2,1],[2,1,2,0],[0,1,2,0],[1,4,3,1],[0,0,1,0]]) {
      const x = settlementFixture(legacy)
      Object.assign(x.f.ap,{paid_amount:paid,balance:4-paid,confirm_status:1})
      await x.run(qty)
      assert.deepEqual(x.events, ['hint','members','statement:X:3','ap:X','members:S','update','refresh:3'])
      const ap = x.f.ap
      assert.deepEqual([ap.total_amount,ap.paid_amount,ap.balance,ap.status,ap.confirm_status],
        [qty*4,paid,Math.max(0,qty*4-paid),status,confirm])
      if (legacy) assert.equal(ap.cash_projection,undefined)
      else assert.equal(ap.cash_projection.payable,(qty*4).toFixed(2))
    }
  })
  test('旧快照下身份或成员变化、精度与原投影异常均不写应付，旧单=' + legacy, async () => {
    const review = 'PURCHASE_CASH_BASIS_REQUIRED', precision = 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED'
    for (const [options, change, code] of [
      [{missingStatement:3},null,review], [{current:false},null,review], [{}, {id:71},review], [{now:[6]},null,review], [{now:[]},null,review], [{members:[],now:[3]},null,review],
      [{},{paid_amount:'1.0010'},precision], [{},{balance:'2.9990'},precision],
      [{},{total_amount:'4.0010'},precision],
      ...(legacy ? [] : [[{},{cash_projection:null},review],[{},{total_amount:3},review]]),
    ]) {
      const x = settlementFixture(legacy, options)
      if (change) Object.assign(x.f.ap,change)
      const before = JSON.stringify(x.f.ap)
      await assert.rejects(x.run(2), {code,statusCode:409})
      assert.deepEqual(x.f.writes,[])
      assert.ok(!x.events.some(e=>/refresh|insert|update|upsert/.test(e)))
      assert.equal(JSON.stringify(x.f.ap),before)
    }
  })
}

for (const legacy of [false, true]) {
  test('采购应付重算不得掩盖原账一分差额或负实付款，合法超付仍可补收，旧单=' + legacy, async () => {
    for (const patch of [
      { balance: 3.01 }, { balance: 2.99 }, { paid_amount: -1, balance: 5 },
      { paid_amount: 4.01, balance: 0.01 }, { total_amount: -1, paid_amount: 0, balance: 0 },
    ]) {
      const x = settlementFixture(legacy)
      Object.assign(x.f.ap, patch)
      const before = JSON.stringify(x.f.ap)
      await assert.rejects(x.run(2), { code: 'PURCHASE_CASH_BASIS_REQUIRED', statusCode: 409 })
      assert.deepEqual(x.f.writes, [])
      assert.equal(JSON.stringify(x.f.ap), before)
      assert.ok(!x.events.some(e => /refresh|insert|update/.test(e)))
    }
    const legal = settlementFixture(legacy)
    Object.assign(legal.f.ap, { paid_amount: 4.01, balance: 0 })
    await legal.run(2)
    assert.deepEqual([legal.f.ap.total_amount, legal.f.ap.paid_amount, legal.f.ap.balance], [8, 4.01, 3.99])
  })
  test('采购应付重算按实际收货额扣一次折让，投影保留完整业务依据，旧单=' + legacy, async () => {
    const { f, run } = settlementFixture(legacy)
    f.adjustments.push({ amount: '0.50', party_type: 1, status: 1 })
    Object.assign(f.ap, { total_amount: 3.5, balance: 2.5, confirm_status: 1 })
    await run(1)
    assert.equal(f.ap.total_amount, 3.5)
    assert.equal(f.ap.confirm_status, 1)
    await run(2)
    await run(2, 'current')
    assert.deepEqual([f.ap.total_amount, f.ap.balance, f.ap.paid_amount, f.ap.confirm_status], [7.5, 6.5, 1, 0])
    if (!legacy) assert.equal(f.ap.cash_projection.payable, '8.00')
    const before = JSON.stringify(f.ap)
    await assert.rejects(run(0), { statusCode: 409, code: 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED' })
    assert.equal(JSON.stringify(f.ap), before)
  })
}

test('整分采购退货沿来源冲减，折让不侵占冻结退货原价且不漏扣', async () => {
  const f = fixture({ price: 4, quantity: 3, gross: 12, paid: '1.00' })
  f.adjustments.push({ amount: '0.50', party_type: 1, status: 1 })
  Object.assign(f.ap, { total_amount: 11.5, balance: 10.5 })
  await f.create(1)
  await f.ship(f.returns[0].id)
  assert.deepEqual([f.ap.total_amount, f.ap.balance], [7.5, 6.5])
  assert.equal(f.ap.cash_projection.payable, '8.00')
  assert.equal(f.ap.cash_projection.executedCredit, '4.00')
  await f.settle.recomputePurchasePayable(f.conn, 9)
  assert.deepEqual([f.ap.total_amount, f.ap.balance], [7.5, 6.5])
  await f.create(2)
  await assert.rejects(f.ship(f.returns[1].id), { statusCode: 409 })
  assert.deepEqual([f.ap.total_amount, f.ap.balance], [7.5, 6.5])
  assert.equal(f.ap.cash_projection.payable, '8.00')
})

test('混合采购收货撤回逐笔校验分值，0.10 元与 0.20 元合计 0.30 元', () => {
  const { assertReceiptVoidUnpaid } = fixture().settle
  const row = (n, amount) => ({ order_no: 'PO' + n, paid_amount: amount })
  assertReceiptVoidUnpaid([])
  assertReceiptVoidUnpaid([row(3, '0.0000')])
  assert.throws(() => assertReceiptVoidUnpaid([row(1, '0.1000'), row(2, '0.2000'), row(3, '0.0000')]), e => {
    assert.equal(e.statusCode, 409)
    assert.equal(e.code, 'INBOUND_TASK_PAYABLE_PAID')
    assert.equal(e.data.paidTotal, 0.3)
    assert.deepEqual(Array.from(e.data.orders, o => [o.orderNo, o.paidAmount]), [['PO1', 0.1], ['PO2', 0.2]])
    return true
  })
  assert.throws(() => assertReceiptVoidUnpaid([row(1, '0.0050'), row(2, '0.0050')]),
    { code: 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED' })
})

for (const sourceReadMode of ['locked', 'current']) {
  test('首次应付先逐项核对采购冻结依据与原单，不能只信自洽的金额，读取=' + sourceReadMode, async () => {
    const corrupt = [
      f => { f.po.cash_basis.orderId += 1 },
      f => { f.po.cash_basis.supplierId += 1 },
      f => { f.po.cash_basis.warehouseId += 1 },
      f => { f.po.total_amount = '1.01' },
      f => { f.po.cash_basis.items[0] = null },
      f => { f.original[0].product_id += 1 },
      f => { f.original[0].unit = '箱' },
      f => { f.original[0].quantity = 4 },
      f => { f.original[0].unit_price = '0.33333334' },
      f => { f.original[0].amount = '1.01' },
      f => { f.original.length = 0 },
    ]
    for (const change of corrupt) {
      const f = fixture({ initialAP: false })
      change(f)
      await assert.rejects(f.settle.recomputePurchasePayable(f.conn, 9, { sourceReadMode }),
        { statusCode: 409, code: 'PURCHASE_CASH_BASIS_REQUIRED' }, change.toString())
      assert.equal(f.ap, null)
      assert.deepEqual(f.writes, [])
    }
    const valid = fixture({ initialAP: false })
    await valid.settle.recomputePurchasePayable(valid.conn, 9, { sourceReadMode })
    assert.equal(+valid.ap.total_amount, 1)
    const sourceReads = valid.queries.filter(sql => /FROM purchase_order_items WHERE order_id/.test(sql))
    assert.equal(sourceReads.length, 1)
    assert.doesNotMatch(sourceReads[0], /FOR UPDATE|FOR SHARE/)
  })
}

test('退货开单按原采购行核对冻结预算，不能让不一致的金额进入新报价', async () => {
  for (const change of [
    f => { f.po.cash_basis.gross = f.po.cash_basis.items[0].amount = '1.01' },
    f => { f.po.cash_basis.items[0].unitPrice = '0.33333334' },
    f => { f.po.cash_basis.items[0].unit = '箱' },
    f => { f.po.cash_basis.items[0].quantity = '4' },
  ]) {
    const f = fixture()
    change(f)
    await assert.rejects(f.create(1), { code: 'PURCHASE_CASH_BASIS_REQUIRED', statusCode: 409 })
    assert.equal(f.returns.length, 0)
    assert.deepEqual(f.writes, [])
  }
})

test('采购退货出库和退款依据先核原采购头，旧回执的只读核实与新增业务分开', async () => {
  const f = fixture()
  await f.create(1)
  const pr = f.returns[0]
  const before = JSON.stringify(f.ap), writes = f.writes.length
  f.po.total_amount = '1.01'
  const original = await f.rf.heads(f.conn, pr, {}, false)
  assert.throws(() => f.rf.assertReturnCash(original), { code: 'PURCHASE_CASH_BASIS_REQUIRED', statusCode: 409 })
  await assert.rejects(f.ship(pr.id), { code: 'PURCHASE_CASH_BASIS_REQUIRED', statusCode: 409 })
  assert.equal(JSON.stringify(f.ap), before)
  assert.equal(f.writes.length, writes)
  f.po.total_amount = '1.00'
  await f.ship(pr.id)
  assert.equal(+f.ap.total_amount, 0.67)
})

test('旧采购退货开单同一条读取核对净额、供应商和调整，冲销不占额度，退货仍按原价', async () => {
  const make = () => {
    const f = fixture({ legacy: true, price: 1, quantity: 3, gross: 3 })
    f.ap.total_amount = f.ap.balance = '2.70'
    const adjustments = [
      { adjustment_id: 1, party_type: 1, adjustment_party_id: 4, amount: '0.10', adjustment_status: 1 },
      { adjustment_id: 2, party_type: 1, adjustment_party_id: 4, amount: '0.20', adjustment_status: 1 },
      { adjustment_id: 3, party_type: 1, adjustment_party_id: 4, amount: '0.50', adjustment_status: 2 },
    ]
    const query = f.conn.query
    let reads = 0
    f.conn.query = async (sql, args) => {
      if (!sql.includes('LEFT JOIN payment_adjustments')) return query(sql, args)
      reads++
      assert.match(sql, /FROM payment_records p/)
      assert.match(sql, /p.type=1 AND p.order_id=\?/)
      assert.doesNotMatch(sql, /FOR UPDATE|FOR SHARE/)
      assert.deepEqual(Array.from(args), [9])
      return [adjustments.map(row => ({ ...f.ap, ...row }))]
    }
    return { f, adjustments, reads: () => reads }
  }
  const good = make()
  await good.f.create(1)
  assert.equal(good.reads(), 1)
  assert.equal(+good.f.returns[0].total_amount, 1)
  assert.equal(+good.f.ap.total_amount, 2.70)
  for (const [change, code] of [
    [s => { s.f.ap.balance = s.f.ap.total_amount = '2.71' }, 'PURCHASE_CASH_BASIS_REQUIRED'],
    [s => { s.f.ap.balance = '2.69' }, 'PURCHASE_CASH_BASIS_REQUIRED'],
    [s => { s.f.ap.order_no = 'PO10' }, 'PURCHASE_CASH_BASIS_REQUIRED'],
    [s => { s.adjustments[1].adjustment_party_id = 8 }, 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED'],
    [s => { s.f.ap.party_id = 8 }, 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED'],
    [s => { s.adjustments[1].amount = '0.2001' }, 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED'],
  ]) {
    const sample = make()
    change(sample)
    await assert.rejects(sample.f.create(1), { code, statusCode: 409 })
    assert.deepEqual(sample.f.writes, [])
  }
})
