const { test } = require('node:test')
const assert = require('node:assert/strict')
const validity = require('../backend/src/modules/credit-overrides/credit-overrides.validity')
const policy = require('../backend/src/modules/credit-overrides/credit-overrides.policy')
const { getCustomerCreditUsedForOrders } = require('../backend/src/utils/creditExposure')
const approved = {id:1,status:3,sale_order_id:11,proof_order_id:11,customer_id:7,credit_limit:1,this_amount:20,over_amount:19,basis_hash:'original',proof_expired:0,approval_completed:1}
const current = {order:{id:11,status:1},customerId:7,creditLimit:1,thisAmount:20,overAmount:19,basisHash:'original'}

test('批准效力按明确原因区分，旧无证明和被替代的批准不得自动恢复',()=>{
  assert.equal(validity.evaluate(approved,current).valid,true)
  for(const [patch,context,why] of [
    [{basis_hash:null},{},'MISSING_PROOF'],
    [{proof_order_id:99},{},'MISSING_PROOF'],
    [{proof_expired:1},{},'EXPIRED'],
    [{superseded_by:2},{},'SUPERSEDED'],
    [{},{order:{id:11,status:7}},'ORDER_UNAVAILABLE'],
    [{},{customerId:8},'CUSTOMER_CHANGED'],
    [{},{basisHash:'new'},'CONTENT_CHANGED'],
    [{},{creditLimit:2},'CREDIT_LIMIT_CHANGED'],
    [{},{thisAmount:21},'AMOUNT_CHANGED'],
    [{},{overAmount:20},'EXPOSURE_EXCEEDED'],
    [{approval_completed:0},{},'APPROVAL_UNCONFIRMED'],
  ]) {
    const result=validity.evaluate({...approved,...patch},{...current,...context})
    assert.equal(result.reasonCode,why);assert.equal(result.valid,false)
    const error=validity.invalidError(approved,result)
    assert.equal(error.code,'CREDIT_APPROVAL_INVALID');assert.match(error.message,/原批准已失效/)
  }
})

test('批量已用额度在扣除本单前保留精确四位金额，不因大数抵消丢掉另单余额',async()=>{
  let calls=0
  const db={query:async(sql,params)=>{
    calls++;assert.match(sql,/pr.type=2 AND pr.status IN \(1,2\)/);assert.match(sql,/so.status IN \(2,3,6\) AND so.deleted_at IS NULL/)
    assert.deepEqual(params,[[7],[7],[7]])
    return [[{customer_id:7,order_id:11,used:'99999999999.9999'},{customer_id:7,order_id:12,used:'0.0001'}]]
  }}
  const result=await getCustomerCreditUsedForOrders(db,[{id:11,customer_id:7},{id:12,customer_id:7}])
  assert.equal(result.get(11),0.0001);assert.equal(result.get(12),99999999999.9999);assert.equal(calls,1)
})

test('授信敞口合并折扣比例、预收抵减并扣除本单后，只在最终结果取四位', async () => {
  const db = { query: async () => [[
    { customer_id: 7, order_id: 11, used: '1.9933333333333333' },
    { customer_id: 7, order_id: 12, used: '1.9933333333333333' },
    { customer_id: 7, order_id: 0, used: '-0.0100000000000000' },
    { customer_id: 8, order_id: 0, used: '-0.0100000000000000' },
  ]] }
  const result = await getCustomerCreditUsedForOrders(db, [
    { id: 11, customer_id: 7 }, { id: 13, customer_id: 7 }, { id: 14, customer_id: 8 },
  ])
  assert.equal(result.get(11), 1.9833)
  assert.equal(result.get(13), 3.9767)
  assert.equal(result.get(14), 0)
})

for(const size of [1,100])test(`批准列表${size}行固定4次补充读取，无逐单查询`,async()=>{
  const orders=Array.from({length:size},(_,i)=>({id:i+1,customer_id:7,warehouse_id:1,total_amount:'20.0000',discount_amount:'0.00',status:1,current_credit_limit:1}))
  const items=orders.map(o=>({order_id:o.id,id:o.id,product_id:9,warehouse_id:1,unit:'个',quantity:'2.00',unit_price:'10.0000'}))
  const meta=orders.map((o,i)=>({...approved,id:o.id,sale_order_id:o.id,proof_order_id:o.id,basis_hash:policy.hashOrderBasis(o,[items[i]])}))
  const rows=orders.map(o=>({id:o.id,status:3,statusName:'已批准'})),calls=[]
  const db={query:async(sql,params)=>{
    calls.push({sql,params})
    if(sql.includes('FROM sale_credit_overrides')){assert.deepEqual(params,[orders.map(o=>o.id)]);return[meta]}
    if(sql.includes('SELECT so.*'))return[orders]
    if(sql.includes('credit_parts GROUP BY'))return[[]]
    if(sql.includes('FROM sale_order_items'))return[items]
    throw Error('Unexpected SQL '+sql)
  }}
  const result=await validity.decorate(db,rows)
  assert.equal(calls.length,4);assert.equal(result.length,size)
  assert.ok(result.every(r=>r.approvalValidity==='valid' && r.canReapply===false))
})

test('100行混合待审过期与有效批准仍固定4次读取，过期不能保留旧审批按钮',async()=>{
 const orders=Array.from({length:100},(_,i)=>({id:i+1,customer_id:7,warehouse_id:1,total_amount:'20.0000',discount_amount:'0.00',status:1,current_credit_limit:1}))
 const items=orders.map(o=>({order_id:o.id,id:o.id,product_id:9,warehouse_id:1,unit:'个',quantity:'2.00',unit_price:'10.0000'}))
 const meta=orders.map((o,i)=>({...approved,id:o.id,status:i<50?2:3,sale_order_id:o.id,proof_order_id:o.id,proof_expired:i<50?1:0,basis_hash:policy.hashOrderBasis(o,[items[i]])}))
 const rows=meta.map(r=>({id:r.id,status:r.status,statusName:r.status===2?'待审批':'已批准',canApprove:true,currentTaskId:r.id+100}));let calls=0
 const db={query:async sql=>{calls++;if(sql.includes('FROM sale_credit_overrides'))return[meta];if(sql.includes('SELECT so.*'))return[orders];if(sql.includes('credit_parts GROUP BY'))return[[]];if(sql.includes('FROM sale_order_items'))return[items];throw Error('Unexpected SQL '+sql)}}
 const result=await validity.decorate(db,rows)
 assert.equal(calls,4)
 for(const r of result.slice(0,50)){assert.equal(r.status,2);assert.equal(r.statusName,'已过期');assert.equal(r.requestValidity,'expired');assert.equal(r.canReapply,true);assert.equal(r.canApprove,false);assert.equal(r.currentTaskId,null)}
 assert.ok(result.slice(50).every(r=>r.approvalValidity==='valid' && r.canReapply===false))
})

// Frozen sale money is a cumulative, order-level budget. The stored discount remains the original input.
function frozenProjection({units=10,price='20',gross='200',discount='3',ordered=9,shipped=6}={}) {
  return {
    order_id:11,warehouse_id:1,basis_origin:'first_real_ship',gross_basis:gross,discount_basis:discount,
    net_basis:(Number(gross)-Number(discount)).toFixed(2),
    source_snapshot:{version:2,items:[{id:301,productId:9,warehouseId:1,quantity:String(units),unitPrice:price,amount:gross}]},
    lines:[{id:301,product_id:9,warehouse_id:1,quantity:String(ordered),shipped_qty:String(shipped),unit_price:price}],
  }
}

test('减量后用信计入原成交的未发净额，单笔仍三次查询，批量含本单应收与未发仍只查一次',async()=>{
  const {getCustomerCreditUsed,getSaleCreditExposure}=require('../backend/src/utils/creditExposure')
  const projection=frozenProjection()
  let calls=0
  const db={query:async(sql,params)=>{
    calls++
    if(sql.includes('credit_parts GROUP BY')){
      assert.deepEqual(params,[[7],[7],[7]])
      return [[{customer_id:7,order_id:11,used:'118.2000'},
        {customer_id:7,order_id:11,used:'59.0000',_frozenAmount:JSON.stringify(projection)},
        {customer_id:7,order_id:12,used:'19.8000'},{customer_id:7,order_id:0,used:'-5.0000'}]]
    }
    if(sql.includes('FROM payment_records'))return [[{used:params.includes(11)?'0':'118.2000'}]]
    if(sql.includes('FROM payment_receipts'))return [[{advance_credit:'5.0000'}]]
    assert.match(sql,/FROM sale_orders/)
    if(!sql.includes('sale_ordinary_return_bases'))return [[{used_open:params.includes(11)?'19.80':'78.80'}]]
    return [[{order_id:11,used_open:'59.00',_frozenAmount:projection},{order_id:12,used_open:'19.80'}]]
  }}
  assert.equal(await getCustomerCreditUsed(db,7),192.1)
  assert.equal(calls,3)
  assert.deepEqual(await getSaleCreditExposure(db,7,11,177),{used:14.8,thisAmount:177.3})
  assert.equal(calls,6)
  const batch=await getCustomerCreditUsedForOrders(db,[11,12,13].map(id=>({id,customer_id:7})))
  assert.deepEqual([...batch.values()],[14.8,172.3,192.1])
  assert.equal(calls,7)
})

test('已退和已收只改应收余额，不把退货或收款错误地恢复为在途量',async()=>{
  const {getCustomerCreditUsed}=require('../backend/src/utils/creditExposure')
  for(const [balance,advance,expected] of [[118.20,0,177.3],[98.5,0,157.6],[78.5,5,132.6],[0,0,59.1]]){
    const db={query:async sql=>{
      if(sql.includes('FROM payment_records'))return [[{used:balance}]]
      if(sql.includes('FROM payment_receipts'))return [[{advance_credit:advance}]]
      return [[{order_id:11,used_open:'59.00',_frozenAmount:frozenProjection()}]]
    }}
    assert.equal(await getCustomerCreditUsed(db,7),expected)
  }
})

test('冻结净额只展示三项，保留整单累计舍入和跨仓同品原行，空依据和旧版不造新金额',()=>{
  const {readFrozenAmounts,viewFrozenAmounts,frozenAmountColumns,frozenAmountJoin}=require('../backend/src/modules/sale/sale.frozen-amounts')
  const project=raw=>readFrozenAmounts({_frozenAmount:raw})
  assert.deepEqual(viewFrozenAmounts({_frozenAmount:frozenProjection()}),
    {frozenNetAmount:177.3,shippedNetAmount:118.2,unshippedNetAmount:59.1})
  assert.deepEqual(project(frozenProjection({units:3,price:'1',gross:'3',discount:'0.02',ordered:2,shipped:1})),
    {targetCents:199n,earnedCents:99n,openCents:100n,adjusted:true})
  assert.deepEqual(project(frozenProjection({units:4,price:'0.014',gross:'0.06',discount:'0',ordered:3,shipped:1})),
    {targetCents:5n,earnedCents:2n,openCents:3n,adjusted:true})
  const multi=frozenProjection()
  multi.source_snapshot.items.push({...multi.source_snapshot.items[0],warehouseId:2,id:302})
  Object.assign(multi,{gross_basis:'400',discount_basis:'6',net_basis:'394'})
  multi.lines.push({...multi.lines[0],id:302,warehouse_id:2,quantity:'10',shipped_qty:'2'})
  assert.deepEqual(project(multi),{targetCents:37430n,earnedCents:15760n,openCents:21670n,adjusted:true})
  multi.lines.pop()
  assert.deepEqual(project(multi),{targetCents:17730n,earnedCents:11820n,openCents:5910n,adjusted:true})
  assert.equal(project(null),null)
  multi.source_snapshot.version=1
  assert.equal(project(multi),null)
  assert.deepEqual(viewFrozenAmounts({}),{})
  assert.throws(()=>frozenAmountColumns('bad.alias'),{code:'INTERNAL_CONFIG'})
  assert.throws(()=>frozenAmountJoin('bad.alias'),{code:'INTERNAL_CONFIG'})
})

test('不采信错源、错仓、错商品、错价及数量倒挂的成交依据，留存原始单据可读性',()=>{
  const {readFrozenAmounts,viewFrozenAmounts}=require('../backend/src/modules/sale/sale.frozen-amounts')
  for(const patch of [{id:900},{warehouse_id:2},{product_id:4},{unit_price:'20.00000001'},{quantity:'11'},{quantity:'5'}]){
    const row={_frozenAmount:frozenProjection()}
    Object.assign(row._frozenAmount.lines[0],patch)
    assert.throws(()=>readFrozenAmounts(row),{code:'SALE_RETURN_NET_BASIS_REQUIRED'})
    assert.deepEqual(viewFrozenAmounts(row),{})
  }
  const p=frozenProjection()
  p.lines.push({...p.lines[0]})
  assert.throws(()=>readFrozenAmounts({_frozenAmount:p}),{code:'SALE_RETURN_NET_BASIS_REQUIRED'})
})

test('旧批准同量同价但金额不足以覆盖冻结净额，列表标为失效，金额相符时继续有效', async () => {
  const order={id:11,customer_id:7,warehouse_id:1,total_amount:'180.00',discount_amount:'3.00',status:3,
    current_credit_limit:177,_frozenAmount:frozenProjection()}
  const item={order_id:11,id:301,product_id:9,warehouse_id:1,unit:'件',quantity:'9.00',unit_price:'20.0000'}
  const basis=policy.hashOrderBasis(order,[item])
  for(const [amount,validityName,reason] of [[177,'invalid','AMOUNT_CHANGED'],[177.3,'valid',null]]){
    let calls=0
    const db={query:async sql=>{
      calls++
      if(sql.includes('FROM sale_credit_overrides'))return [[{...approved,credit_limit:177,this_amount:amount,over_amount:0.30,basis_hash:basis}]]
      if(sql.includes('SELECT so.*'))return [[order]]
      if(sql.includes('credit_parts GROUP BY'))return [[{order_id:11,customer_id:7,used:'118.20'},{order_id:11,customer_id:7,used:'59.00',_frozenAmount:order._frozenAmount}]]
      if(sql.includes('FROM sale_order_items'))return [[item]]
      throw Error('unexpected query')
    }}
    const [r]=await validity.decorate(db,[{id:1,status:3}])
    assert.equal(calls,4)
    assert.equal(r.approvalValidity,validityName)
    assert.equal(r.approvalInvalidReasonCode,reason)
    assert.equal(r.currentOrderAmount,177.3)
    assert.equal(Object.hasOwn(r,'_frozenAmount'),false)
  }
})

test('数量未调的分批订单沿用原四位敞口，恢复原数量后同样适用，三项展示仍按整单冻结额', async () => {
  const {getCustomerCreditUsed} = require('../backend/src/utils/creditExposure')
  const {readFrozenAmounts,viewFrozenAmounts} = require('../backend/src/modules/sale/sale.frozen-amounts')
  const projection = frozenProjection({units:3,price:'1',gross:'3',discount:'0.02',ordered:3,shipped:1})
  const order = {order_id:11,customer_id:7,used_open:'1.986666666667',used:'1.986666666667',_frozenAmount:projection}
  const db = {query:async sql=>{
    if(sql.includes('credit_parts GROUP BY'))return [[order,{order_id:11,customer_id:7,used:'0.99'}]]
    if(sql.includes('FROM payment_records'))return [[{used:'0.99'}]]
    if(sql.includes('FROM payment_receipts'))return [[{advance_credit:'0'}]]
    return [[order]]
  }}
  const verify = async expected => {
    assert.equal(await getCustomerCreditUsed(db,7),expected)
    const batch=await getCustomerCreditUsedForOrders(db,[{id:11,customer_id:7},{id:12,customer_id:7}])
    assert.deepEqual([...batch.values()],[0,expected])
  }
  await verify(2.9767)
  assert.equal(readFrozenAmounts(order).adjusted,false)
  assert.deepEqual(viewFrozenAmounts(order),{frozenNetAmount:2.98,shippedNetAmount:0.99,unshippedNetAmount:1.99})
  projection.lines[0].quantity='2.00'
  await verify(1.99)
  assert.equal(readFrozenAmounts(order).adjusted,true)
  projection.lines[0].quantity='3.00'
  await verify(2.9767)
  assert.equal(readFrozenAmounts(order).adjusted,false)
})

test('异常冻结旧账继续拦截用信，但客户额度不得泄露其他仓的金额或成交明细', async () => {
  const {getCustomerCreditUsed} = require('../backend/src/utils/creditExposure')
  const {viewFrozenAmounts} = require('../backend/src/modules/sale/sale.frozen-amounts')
  const bad=frozenProjection()
  Object.assign(bad,{gross_basis:'200.001',net_basis:'197.001'})
  const row={order_id:11,customer_id:7,_frozenAmount:bad}
  const db={query:async sql=>sql.includes('credit_parts GROUP BY')||sql.includes('FROM sale_orders so') ? [[row]] : [[{used:'0'}]]}
  const rejected=error=>error.statusCode===409 && error.code==='CASH_LEGACY_PRECISION_REVIEW_REQUIRED'
    && error.message.includes('不能自动舍入') && error.data===null && !error.message.includes('200.001')
  await assert.rejects(getCustomerCreditUsed(db,7),rejected)
  await assert.rejects(getCustomerCreditUsedForOrders(db,[{id:12,customer_id:7}]),rejected)
  assert.deepEqual(viewFrozenAmounts(row),{})
  for(const raw of ['{','null',{...bad,source_snapshot:'{'}]){
    assert.deepEqual(viewFrozenAmounts({_frozenAmount:raw}),{})
  }
})

test('万分之一的额度变化或超出授权上限都不能被半分容差放行，额度恢复但超额下降可沿用原批准', () => {
  const { isApprovedOverrideApplicable } = require('../backend/src/modules/sale/sale.contracts')
  for (const [patch, reason] of [
    [{ creditLimit: 1.0001 }, 'CREDIT_LIMIT_CHANGED'],
    [{ thisAmount: 20.0001 }, 'AMOUNT_CHANGED'],
    [{ overAmount: 19.0001 }, 'EXPOSURE_EXCEEDED'],
  ]) {
    const next = { ...current, ...patch }
    assert.equal(validity.evaluate(approved, next).reasonCode, reason)
    assert.equal(isApprovedOverrideApplicable(approved, next), false)
  }
  const less = { ...current, overAmount: 18.9999 }
  assert.equal(validity.evaluate(approved, less).valid, true)
  assert.equal(isApprovedOverrideApplicable(approved, less), true)
})

test('较大用信金额须能按万分之一往返，不能把不可表示的额度占用写成另一个数字', async () => {
  const { getCustomerCreditUsed } = require('../backend/src/utils/creditExposure')
  const used = value => getCustomerCreditUsed({
    query: async sql => {
      if (sql.includes('FROM payment_records')) return [[{ used: value }]]
      if (sql.includes('FROM payment_receipts')) return [[{ advance_credit: 0 }]]
      return [[]]
    },
  }, 8)
  assert.equal(await used('999999999999.9900'), 999999999999.99)
  await assert.rejects(used('999999999999.9992'), { code: 'CREDIT_AMOUNT_OUT_OF_RANGE' })
  const { creditBalance, creditSnapshotAmount } = require('../backend/src/utils/creditAmounts')
  assert.throws(() => creditBalance('999999999999.9900', '0.01', '0.0003'), { code: 'CREDIT_AMOUNT_OUT_OF_RANGE' })
  assert.throws(() => creditSnapshotAmount('1000000000000'), { code: 'CREDIT_AMOUNT_OUT_OF_RANGE' })
  assert.equal(creditSnapshotAmount('999999999999.9999'), 999999999999.9999)
})

for (const [expired, superseded, queries] of [[false,false,2], [true,false,3], [true,true,2]]) {
  test('待审页只读取必要的额度与明细，过期=' + expired + '，被替代=' + superseded, async () => {
    const rows = Array.from({length:100}, (_,i)=>({id:i+1,status:2,canApprove:true,currentTaskId:1000+i}))
    const meta = rows.map(r=>({...r,sale_order_id:r.id,proof_expired:Number(expired),superseded_by:superseded?r.id+100:null}))
    const orders = rows.map(r=>({id:r.id,status:1,customer_id:7,total_amount:20,discount_amount:0,current_credit_limit:1}))
    const calls = []
    const db = { async query(sql) {
      calls.push(sql)
      if (sql.includes('FROM sale_credit_overrides')) return [meta]
      if (sql.includes('SELECT so.*')) return [orders]
      if (sql.includes('credit_parts GROUP BY')) return [[]]
      assert.fail('待审页面不使用批准依据，不能多取商品行')
    } }
    const list = await validity.decorate(db, rows)
    assert.equal(calls.length, queries)
    assert.equal(list.length, 100)
    for (const r of list) {
      assert.equal(r.currentOrderAmount, 20)
      assert.equal(r.currentOrderStatus, 1)
      assert.equal(r.canApprove, !expired && !superseded)
      assert.equal(r.canReapply, expired && !superseded)
    }
  })
}

test('同页已批准和未到期申请只为已批准的销售单取商品行和用信', async () => {
  const orders = [11,12].map(id => ({id,customer_id:id+10,warehouse_id:1,total_amount:20,discount_amount:0,status:1,current_credit_limit:1}))
  const items = [{id:1,order_id:11,product_id:9,unit:'个',quantity:'2.00',unit_price:'10.0000',warehouse_id:1}]
  const meta = [{...approved,customer_id:21,basis_hash:policy.hashOrderBasis(orders[0],items)}, {id:2,status:2,sale_order_id:12}]
  const db = { async query(sql, params) {
    if (sql.includes('FROM sale_credit_overrides')) return [meta]
    if (sql.includes('SELECT so.*')) { assert.deepEqual(params, [[11,12]]); return [orders] }
    if (sql.includes('credit_parts GROUP BY')) { assert.deepEqual(params, [[21],[21],[21]]); return [[]] }
    if (sql.includes('FROM sale_order_items')) { assert.deepEqual(params, [[11]]); return [items] }
    assert.fail('未知的补充读取')
  } }
  const list = await validity.decorate(db, meta.map(r=>({id:r.id,status:r.status})))
  assert.equal(list[0].approvalValidity, 'valid')
  assert.equal(list[1].requestValidity, 'pending')
})

test('放行提交前只按同一订单和批准主键当前读，缺少对应证明或截止时间已到就拒绝', async () => {
  for (const [proof, reason] of [
    [{id:1, override_no:'CO1', proof_expired:0}, null],
    [{id:1, override_no:'CO1', proof_expired:1}, 'EXPIRED'],
    [null, 'MISSING_PROOF'],
  ]) {
    const db = { async query(sql, params) {
      assert.match(sql, /p\.expires_at\s*<=\s*NOW\(\)/)
      assert.match(sql, /p\.override_id\s*=\s*c\.id/)
      assert.match(sql, /p\.sale_order_id\s*=\s*c\.sale_order_id/)
      assert.match(sql, /c\.id=\? AND c\.sale_order_id=\? AND c\.status=3 AND c\.deleted_at IS NULL FOR SHARE/)
      assert.deepEqual(params, [1,11])
      return [proof ? [proof] : []]
    } }
    const error = await validity.deadlineError(db, 11, 1)
    if (reason === null) assert.equal(error, null)
    else {
      assert.equal(error.statusCode, 409)
      assert.equal(error.code, 'CREDIT_APPROVAL_INVALID')
      assert.equal(error.data.reasonCode, reason)
      assert.equal(error.data.approvalId, 1)
    }
  }
})
