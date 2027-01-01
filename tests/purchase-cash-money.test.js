'use strict'
// Pure approved reservation/offset contract, no DB/HTTP/auth/stock operations.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path')
const filename=path.resolve(__dirname,'../backend/src/modules/purchase/purchase.cash-money.js'),actualRequire=require('node:module').createRequire(filename)
let source=fs.readFileSync(filename,'utf8')
if(process.env.PURCHASE_CASH_MUTANT==='early_tail')source=source.replace('share.n===0n?0n:final?remaining:raw<remaining?raw:remaining','share.n===0n?0n:remaining')
if(process.env.PURCHASE_CASH_MUTANT==='forget_reserved')source=source.replace('prior+=credit','prior+=0n')
if(process.env.PURCHASE_CASH_MUTANT==='drop_credit')source=source.replace('gross>credit?gross-credit:0n','gross')
const mod={exports:{}};vm.runInNewContext(source,{module:mod,require:id=>{assert.ok(!id.includes('config/db'));return actualRequire(id)}},{filename});const m=mod.exports
const cash=require('../backend/src/utils/cashMoney')
const b=()=>m.freezeBasis({id:9,supplier_id:4,warehouse_id:2,total_amount:1},[{id:1,product_id:101,unit:'个',quantity:3,unit_price:'0.33333333',amount:1}])
const received=q=>[{id:1,quantity:q}]
const item=q=>[{purchaseItemId:1,productId:101,quantity:q}]
const active=(id,r,q=1)=>({returnId:id,credit:cash.cashText(r.credit),items:[{purchaseItemId:1,quantity:q}]})
function three(){const basis=b(),a=[];for(let i=1;i<=3;i++)a.push(active(i,m.reserveReturn(basis,received(3),a,item(1))));return {basis,a}}
test('three PR credits freeze by original creation order .33/.33/.34',()=>{assert.deepEqual(three().a.map(r=>r.credit),['0.33','0.33','0.34'])})
test('execution order does not redistribute original PR commercial credit',()=>{const {basis,a}=three(),executed=[],values=[];for(const i of [2,0,1]){executed.push(a[i]);values.push(m.payableProjection(basis,received(3),executed).payable)}assert.deepEqual(values,['0.66','0.33','0.00']);assert.deepEqual(a.map(r=>r.credit),['0.33','0.33','0.34'])})
test('cancelling early unexecuted PR releases only its original .33 reservation',()=>{const {basis,a}=three(),before=JSON.stringify(a),next=m.reserveReturn(basis,received(3),a.slice(1),item(1));assert.equal(next.credit,33n);assert.equal(JSON.stringify(a),before)})
test('cancelling final unexecuted PR releases only its original .34 reservation',()=>{const {basis,a}=three();assert.equal(m.reserveReturn(basis,received(3),a.slice(0,2),item(1)).credit,34n)})
test('RF can use original fixed .34 tail before any PR execution without subsequent repricing',()=>{const {basis,a}=three(),frozenRF=Object.freeze({amount:a[2].credit,sourceReturnId:a[2].returnId}),first=m.payableProjection(basis,received(3),[a[2]]);assert.equal(frozenRF.amount,'0.34');assert.equal(first.executedCredit,'0.34');assert.equal(a[2].credit,'0.34')})
test('unreviewed physical receipt PR credit is retained as pending without fabricating positive AP',()=>{const basis=b(),r=m.reserveReturn(basis,received(3),[],item(3)),p=m.payableProjection(basis,[],[active(1,r,3)]);assert.equal(r.credit,100n);assert.equal(p.gross,'0.00');assert.equal(p.payable,'0.00');assert.equal(p.pendingCredit,'1.00');assert.equal(m.payableProjection(basis,received(3),[active(1,r,3)]).payable,'0.00')})
test('mixed audited and unaudited original global offset and pending credit are explicit',()=>{const {basis,a}=three(),executed=[a[2],a[0]],now=m.payableProjection(basis,received(1),executed),later=m.payableProjection(basis,received(3),executed);assert.deepEqual([now.gross,now.executedCredit,now.payable,now.pendingCredit],['0.33','0.67','0.00','0.34']);assert.deepEqual([later.gross,later.payable,later.pendingCredit],['1.00','0.33','0.00'])})
test('later receipt uses remaining original budget and never reinterprets original PR quote',()=>{const basis=b(),a=m.reserveReturn(basis,received(1),[],item(1)),saved=JSON.stringify(a.proof),prior=[active(1,a)],c=m.reserveReturn(basis,received(2),prior,item(1)),d=m.reserveReturn(basis,received(3),prior.concat(active(2,c)),item(1));assert.deepEqual([a.credit,c.credit,d.credit],[33n,34n,33n]);assert.equal(JSON.stringify(a.proof),saved);assert.equal(a.credit+c.credit+d.credit,100n)})
test('zero-budget original line preserves physical quantity and cannot receive cash tail',()=>{const basis=m.freezeBasis({id:9,supplier_id:4,warehouse_id:2,total_amount:1},[{id:1,product_id:101,unit:'个',quantity:1,unit_price:1,amount:1},{id:2,product_id:102,unit:'个',quantity:1,unit_price:'0.0049',amount:0}]),s=[{id:1,quantity:1},{id:2,quantity:1}],a=m.reserveReturn(basis,s,[],[{purchaseItemId:2,productId:102,quantity:1}]);assert.equal(a.credit,0n);assert.equal(a.items[0].amount,0);assert.equal(m.reserveReturn(basis,s,[{returnId:1,credit:'0.00',items:[{purchaseItemId:2,quantity:1}]}],item(1)).credit,100n)})
test('original q3 price .3333 raw .9999 is normal new head1 budget',()=>{const basis=b();basis.items[0].unitPrice='0.3333';assert.equal(m.cashTarget(basis,received(3)),100n);assert.equal(m.cashTarget(basis,received(1)),33n)})
test('immutable source hash canonicalizes JSON order and numeric representation',()=>{const basis=b(),copy=JSON.parse(JSON.stringify(basis));copy.gross='1.0000';copy.items[0].quantity='3.00';assert.equal(m.basisHash(copy),m.basisHash(basis))})
test('fractional legacy credit, duplicate identity or impossible source quantity fails closed',()=>{const basis=b();assert.throws(()=>m.reserveReturn(basis,received(3),[{returnId:1,credit:'0.0067',items:[]}],item(1)),e=>e.statusCode===409);assert.throws(()=>m.payableProjection(basis,received(3),[{returnId:1,credit:1,items:[{purchaseItemId:1,quantity:-1}]}]),e=>e.statusCode===409);assert.throws(()=>m.reserveReturn(basis,received(1),[{returnId:1,credit:'.33',items:[{purchaseItemId:1,quantity:2}]}],item(1)),e=>e.statusCode===409)})

test('legal overreceive extends original price once without double rounding the original cents',()=>{const basis=m.freezeBasis({id:9,supplier_id:4,warehouse_id:2,total_amount:'0.01'},[{id:1,product_id:101,unit:'个',quantity:1,unit_price:'0.005',amount:'0.01'}]);assert.equal(m.cashTarget(basis,received(1)),1n);assert.equal(m.cashTarget(basis,received(2)),1n)})
test('original zero line remains zero within quantity but proven overreceive uses same original price',()=>{const basis=m.freezeBasis({id:9,supplier_id:4,warehouse_id:2,total_amount:0},[{id:1,product_id:101,unit:'个',quantity:1,unit_price:'0.0049',amount:0}]);assert.equal(m.cashTarget(basis,received(1)),0n);assert.equal(m.cashTarget(basis,received(100)),49n);assert.equal(m.reserveReturn(basis,received(100),[],item(100)).credit,49n)})
test('overreceive cannot reprice old committed return quotes or spend an exhausted current pool',()=>{const rows=Array.from({length:100},(_,i)=>({id:i+1,product_id:i+101,unit:'个',quantity:1,unit_price:'0.005',amount:'0.01'})),basis=m.freezeBasis({id:9,supplier_id:4,warehouse_id:2,total_amount:1},rows),v=q=>rows.map(i=>({id:i.id,quantity:q})),is=rows.map(i=>({purchaseItemId:i.id,productId:i.product_id,quantity:1})),first=m.reserveReturn(basis,v(1),[],is),prior=[{returnId:1,credit:cash.cashText(first.credit),items:is}],saved=JSON.stringify(first.proof);assert.equal(first.credit,100n);assert.equal(m.cashTarget(basis,v(2)),100n);const more=m.reserveReturn(basis,v(2),prior,is.slice(0,99));assert.equal(more.credit,0n);assert.ok(more.items.every(i=>i.amount===0));const last=m.reserveReturn(basis,v(2),prior.concat({returnId:2,credit:'0.00',items:is.slice(0,99)}),is.slice(99));assert.equal(last.credit,0n);assert.equal(JSON.stringify(first.proof),saved)})
test('overreceive with unprovable original price budget fails closed and negative pool never clamps',()=>{const basis=b();basis.items[0].amount='0.99';basis.gross='0.99';assert.throws(()=>m.cashTarget(basis,received(4)),e=>e.statusCode===409);assert.throws(()=>m.reserveReturn(b(),received(1),[{returnId:1,credit:'.34',items:[{purchaseItemId:1,quantity:1}]}],item(1)),e=>e.statusCode===409)})

test('individual negative credit cannot be hidden by another positive fact',()=>{const basis=b(),negative={returnId:1,credit:'-0.01',items:[{purchaseItemId:1,quantity:1}]},positive={returnId:2,credit:'0.34',items:[{purchaseItemId:1,quantity:1}]};assert.throws(()=>m.reserveReturn(basis,received(3),[negative,positive],item(1)),e=>e.statusCode===409);assert.throws(()=>m.payableProjection(basis,received(3),[negative,positive]),e=>e.statusCode===409)})

test('应付收货和退货凭据的空行均提示业务复核，不能用缺行凭据续冲', () => {
  const basis = b()
  const projection = m.payableProjection(basis, received(2), [])
  for (const bad of [
    { ...projection, auditedReceived: [null] },
    { ...projection, executedReturns: [null] },
    { ...projection, executedReturns: [{ returnId: 14, credit: '0.00', items: [null] }] },
  ]) {
    assert.throws(() => m.validateProjection(basis, bad, projection.payable),
      { code: 'PURCHASE_CASH_BASIS_REQUIRED', statusCode: 409 })
  }
})
