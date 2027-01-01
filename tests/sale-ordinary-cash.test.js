'use strict'
// Real pure money/proof functions. No DB, HTTP, authentication or sockets.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path')
const filename=path.resolve(__dirname,'../backend/src/modules/sale/sale.ordinary-return-money.js'),nativeRequire=require('node:module').createRequire(filename)
let code=fs.readFileSync(filename,'utf8')
if(process.env.ORDINARY_CASH_MUTANT==='early_round')code=code.replace('floor:true','floor:false')
if(process.env.ORDINARY_CASH_MUTANT==='zero_endpoint')code=code.replace('.filter(s=>basis.budgets.get(s.id)>0n)','')
if(process.env.ORDINARY_CASH_MUTANT==='raw_basis')code=code.replace('cash.lineContribution(basis.budgets.get(s.id),values.get(s.id)||0n,decimalUnits(s.quantity,2))','cash.lineContribution(decimalUnits(s.unitPrice,8)*decimalUnits(s.quantity,2),values.get(s.id)||0n,decimalUnits(s.quantity,2))')
if(process.env.ORDINARY_CASH_MUTANT==='compat_ar')code=code.replace('total!==expected||','false||')
if(process.env.ORDINARY_CASH_MUTANT==='close_last')code=code.replace('item.amount++;remaining--','item.amount+=remaining;remaining=0n')
const moduleUnderTest={exports:{}};vm.runInNewContext(code,{module:moduleUnderTest,require:id=>{assert.ok(!id.includes('config/db'));return nativeRequire(id)}},{filename})
const m=moduleUnderTest.exports
const line=(id,qty,price,amount)=>({id,product_id:100+id,warehouse_id:2,quantity:String(qty),unit_price:String(Number(price)),amount:String(Number(amount)),unit:'个'})
function basis(lines=[line(1,10,10,100)],gross=100,discount=10){const b=m.deriveBasis({id:9,warehouse_id:2,total_amount:Number(gross),discount_amount:Number(discount)},lines,'first_real_ship');b.shipped=new Map(lines.map(l=>[l.id,BigInt(Number(l.quantity)*100)]));return b}
const piece=(id,quantity)=>({sourceItemId:id,productId:100+id,quantity:String(quantity)})
const empty=()=>({usedQty:new Map(),financial:0n})
function step(b,p,pieces){const r=m.projectCash(b,p,pieces,b.shipped);return {result:r,prior:{usedQty:r.used,financial:p.financial+r.target}}}
test('100 gross discount10 retains net90 across partial successive full return',()=>{const b=basis();let p=empty(),amounts=[];for(const q of [3,4,3]){const s=step(b,p,[piece(1,q)]);amounts.push(s.result.target);p=s.prior}assert.deepEqual(amounts,[2700n,3600n,2700n]);assert.equal(p.financial,9000n)})
test('line1 budget for3 at original price .3333 freezes net .90 without demanding raw .9999==head1',()=>{const b=basis([line(1,3,'.3333',1)],1,'.10');assert.equal(b.snapshot.version,2);assert.equal(step(b,empty(),[piece(1,3)]).result.target,90n);assert.equal(m.shipmentCashTarget(b,[{id:1,quantity:3}]),90n)})
test('high precision source prices remain immutable and current-price substitution refuses',()=>{const b=basis([line(1,3,'.33333333',1)],1,0);assert.equal(step(b,empty(),[piece(1,3)]).result.target,100n);assert.throws(()=>step(b,empty(),[{...piece(1,1),unit_price:1}]),e=>e.code===m.REVIEW)})
test('full-shipped small net retains nonterminal floors and last remaining cent',()=>{const b=basis([line(1,3,'.01','.03')],'.03','.02');let p=empty(),amounts=[];for(let i=0;i<3;i++){const s=step(b,p,[piece(1,1)]);p=s.prior;amounts.push(s.result.target)}assert.deepEqual(amounts,[0n,0n,1n])})
test('currently shipped all returned settles cents and future shipments cannot reinterpret saved actualF',()=>{const b=basis([line(1,3,'.01','.03')],'.03','.01');let p=empty(),values=[];for(let i=1;i<=3;i++){b.shipped.set(1,BigInt(i*100));const s=step(b,p,[piece(1,1)]);values.push(s.result.target);p=s.prior;assert.equal(p.financial,m.cashTarget(b,b.shipped))}assert.deepEqual(values,[1n,0n,1n]);assert.equal(p.financial,2n)})
test('10 zero-cent lines priced .0049 plus1 yuan line never refund .04 from raw weights',()=>{const lines=Array.from({length:10},(_,i)=>line(i+1,1,'.0049',0)).concat(line(11,1,1,1)),b=basis(lines,1,0);const z=step(b,empty(),lines.slice(0,10).map(l=>piece(l.id,1)));assert.equal(z.result.target,0n);assert.ok(z.result.projected.every(p=>p.financial===0n));assert.equal(step(b,z.prior,[piece(11,1)]).result.target,100n)})
test('zero-budget physical row does not delay or receive the positive-budget financial tail',()=>{const b=basis([line(1,2,'.005','.01'),line(2,1,'.0049',0)],'.01',0);const a=step(b,empty(),[piece(1,1)]),c=step(b,a.prior,[piece(1,1)]),z=step(b,c.prior,[piece(2,1)]);assert.deepEqual([a.result.target,c.result.target,z.result.target],[0n,1n,0n]);assert.equal(z.result.projected[0].financial,0n)})
test('all-zero cash orders and100percent discount still allow real quantity with cash0',()=>{for(const b of [basis([line(1,1,'.0001',0)],0,0),basis([line(1,1,1,1)],1,1)])assert.equal(step(b,empty(),[piece(1,1)]).result.target,0n)})
test('multi-line allocation preserves original Ai/Q ratios despite different price/discount impact',()=>{const b=basis([line(1,2,25,50),line(2,10,5,50)]);const r=step(b,empty(),[piece(1,1),piece(2,2)]);assert.equal(r.result.target,3150n);assert.deepEqual(Array.from(r.result.projected,p=>p.financial),[2250n,900n])})
test('per-source qualified vector cannot exceed execution-time actual shipped even if total money fits',()=>{const b=basis([line(1,10,5,50),line(2,10,5,50)]);b.shipped.set(1,100n);assert.throws(()=>step(b,empty(),[piece(1,2)]),e=>e.code===m.REVIEW);assert.throws(()=>step(b,{usedQty:new Map([[1,100n]]),financial:0n},[piece(1,1)]),e=>e.code===m.REVIEW)})
test('saved actualF cannot exceed earned or original net budget; no min clamp',()=>{const b=basis();assert.throws(()=>step(b,{usedQty:new Map(),financial:9001n},[piece(1,1)]),e=>e.code===m.REVIEW)})
test('original line budgets must sum exactly to immutable order gross',()=>{assert.throws(()=>basis([line(1,1,1,'.99')],1,0),e=>e.code===m.REVIEW);assert.throws(()=>basis([line(1,1,1,'0.9999')],1,0),e=>e.statusCode===409)})
test('legacy basis1 original proof remains immutable and requires all cash fields exact cents',()=>{const original=basis(),row={...original,source_snapshot:{...original.snapshot,version:1}},legacy=m.parseSnapshot(row),copy=JSON.stringify(legacy.snapshot),cashBasis=m.cashBasis(legacy);cashBasis.shipped=original.shipped;cashBasis.previous={financial:3600n};m.assertReceivableRow(cashBasis,{total_amount:54,paid_amount:4,balance:50});assert.equal(JSON.stringify(legacy.snapshot),copy);assert.throws(()=>m.cashBasis({...legacy,net_basis:'89.9999'}),e=>e.statusCode===409)})
test('whole-cent legacy AR mismatch is review, not silent correction',()=>{const b=basis();b.previous={financial:0n};assert.throws(()=>m.assertReceivableRow(b,{total_amount:89,paid_amount:0,balance:89}),e=>e.code===m.REVIEW);assert.throws(()=>m.assertReceivableRow(b,{total_amount:'89.9999',paid_amount:0,balance:'89.9999'}),e=>e.statusCode===409)})
test('whole-cent AR with fractional prior paid/balance still needs historical review',()=>{const b=basis();b.previous={financial:0n};assert.throws(()=>m.assertReceivableRow(b,{total_amount:90,paid_amount:'.0001',balance:'89.9999'}),e=>e.statusCode===409)})
test('closed budget allocates many accumulated remainder cents within each original Ai ceiling',()=>{const lines=Array.from({length:199},(_,i)=>line(i+1,100,'.0001','.01')).concat(line(200,2,'.005','.01')),b=basis(lines,2,0);for(let i=1;i<=199;i++)b.shipped.set(i,100n);b.shipped.set(200,100n);const closed=m.closedMoney(b);assert.equal(closed.gross,.02);assert.equal(closed.discount,0);assert.ok([...closed.lines.values()].every(v=>v===0||v===.01));assert.equal([...closed.lines.values()].reduce((n,v)=>n+Math.round(v*100),0),2);assert.equal(closed.lines.get(200),.01);assert.equal(closed.lines.get(1),.01)})
test('shipment projection sums rational line budgets before half-up and rejects unknown source vector',()=>{const b=basis([line(1,2,'.005','.01'),line(2,2,'.005','.01')],'.02',0);assert.equal(m.shipmentCashTarget(b,[{id:1,quantity:1},{id:2,quantity:1}]),1n);assert.throws(()=>m.shipmentCashTarget(b,[{id:77,quantity:1}]),e=>e.code===m.REVIEW)})
test('multi-line nonterminal floors use one batch target without early rounding each piece',()=>{const b=basis([line(1,3,'.01','.03'),line(2,3,'.01','.03')],'.06','.02'),r=step(b,empty(),[piece(1,1),piece(2,1)]);assert.deepEqual(Array.from(r.result.projected,p=>p.financial),[0n,1n])})
function receiptProof(b,{qty=4,gross=40,financial=36,execution=null}={}){return {row:{id:1,order_id:9,return_item_id:11,return_task_item_id:12,qualified_qty:qty,gross_amount:gross,financial_amount:financial,cash_execution_basis:execution},proof:{id:12,task_id:3,return_item_id:11,checked_qty:qty,rejected_qty:0,putaway_qty:qty,sale_item_id:1,product_id:101,unit_price:b.snapshot.items[0].unitPrice,sale_order_id:9,ordinary_net_basis_order_id:9,status:3,...(execution?{cash_policy:'cash-cents-v1'}:{})}}}
function legacy(b){const row={...b,source_snapshot:{...b.snapshot,version:1}};for(const key of ['cashPolicy','cashGross','cashNet','budgets'])delete row[key];return m.parseSnapshot(row)}
test('exact-cent legacy v1 receipt is verified under its saved original B7 rule before cash compatibility',()=>{let b=basis();b=m.cashBasis(legacy(b));b.shipped=new Map([[1,1000n]]);const p=receiptProof(b),result=m.validateActualReceipts(b,[p.row],new Map([[12,p.proof]]));assert.equal(result.financial,3600n);assert.equal(result.usedQty.get(1),400n)})
test('legitimate old B7 fractional actual receipt stays untouched and blocks new cash execution',()=>{let b=basis([line(1,3,'.01','.03')],'.03','.01');b=m.cashBasis(legacy(b));b.shipped=new Map([[1,300n]]);const p=receiptProof(b,{qty:1,gross:'.01',financial:'0.0066'}),raw=JSON.stringify(p.row);assert.throws(()=>m.validateActualReceipts(b,[p.row],new Map([[12,p.proof]])),e=>e.statusCode===409);assert.equal(JSON.stringify(p.row),raw)})
test('new execution receipt pins prior actual financial and shipped vector against later shipments',()=>{const b=basis([line(1,3,'.01','.03')],'.03','.01'),execution={version:2,cashPolicy:'cash-cents-v1',shipped:[{id:1,quantity:'1.00'}],priorQualified:[{id:1,quantity:'0.00'}],priorFinancial:'0.00'},p=receiptProof(b,{qty:1,gross:'0.01',financial:'0.01',execution});const result=m.validateActualReceipts(b,[p.row],new Map([[12,p.proof]]));assert.equal(result.financial,1n);p.row.cash_execution_basis={...execution,priorFinancial:'0.01'};assert.throws(()=>m.validateActualReceipts(b,[p.row],new Map([[12,p.proof]])),e=>e.code===m.REVIEW)})

test('已发净额按已退与生效折让逐分核对，折让不能抵掉旧账差额', () => {
  const b = basis()
  b.previous = { financial: 1000n }
  const record = { total_amount: '79.70', paid_amount: 20, balance: '59.70' }
  m.assertReceivableRow(b, record, 30n)
  m.assertReceivableRow(b, { ...record, paid_amount: 80, balance: 0 }, 30n)
  assert.throws(() => m.assertReceivableRow(b, { ...record, paid_amount: -0.01, balance: 79.71 }, 30n),
    { code: m.REVIEW })
  for (const invalid of [{ total_amount: 79.71, balance: 59.71 }, { balance: 59.69 }, { total_amount: 80, balance: 60 }]) {
    assert.throws(() => m.assertReceivableRow(b, { ...record, ...invalid }, 30n), { code: m.REVIEW })
  }
  assert.throws(() => m.assertReceivableRow(b, record), { code: m.REVIEW })
  assert.throws(() => m.assertReceivableRow(b, record, 8001n), { statusCode: 409 })
})

test('冻结普通成交行损坏时明确要求复核，不能用空行计算或抛出未处理异常', () => {
  const b = basis()
  assert.throws(() => m.parseSnapshot({ ...b, source_snapshot: { version: 2, items: [null] } }),
    { code: m.REVIEW, statusCode: 409 })
})

test('退货凭据的实发或累计合格数量缺行时提示来源复核', () => {
  const b = basis()
  const execution = { version: 2, cashPolicy: 'cash-cents-v1', shipped: [{ id: 1, quantity: '4.00' }],
    priorQualified: [{ id: 1, quantity: '0.00' }], priorFinancial: '0.00' }
  for (const field of ['shipped', 'priorQualified']) {
    const { row, proof } = receiptProof(b, { execution: { ...execution, [field]: [null] } })
    assert.throws(() => m.validateActualReceipts(b, [row], new Map([[12, proof]])),
      { code: m.REVIEW, statusCode: 409 })
  }
})
