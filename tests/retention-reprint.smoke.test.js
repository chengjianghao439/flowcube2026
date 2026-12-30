'use strict'
const {setup,assert}=require('./helpers/retentionReprintRuntimeFixture'),fs=require('node:fs'),Module=require('node:module'),path=require('node:path'),crypto=require('node:crypto')
require('./helpers/retentionReprintIsolation')
const reprintKey=(at=Date.now())=>`reprint-v2-${at}-${crypto.randomUUID()}`
async function main(){const c=await setup('repair-regression');const errors=[]
const test=async(name,fn)=>{try{const result=await fn();c.record(name,{},result,'修复契约','pass')}catch(e){errors.push(name);c.record(name,{}, {error:e.message},'修复契约','fail')}}
try{
 const root=process.env.FLOWCUBE_REPO_ROOT,op=c.req('backend/src/utils/operationRequest'),old=op.startCleanupSweeper;op.startCleanupSweeper=()=>{}
 let cleanup, cleanupScans
 try{const p=root+'/backend/src/scheduler.js',m=new Module(p,module);m.filename=p;m.paths=Module._nodeModulePaths(path.dirname(p));m._compile(fs.readFileSync(p,'utf8')+'\nconst captured={};startWorker=(n,f)=>{captured[n]=f};module.exports.capture=()=>{startScheduler();return captured};',p);const workers=m.exports.capture();cleanup=workers['inventory-log-cleanup'];cleanupScans=workers['scan-log-cleanup']}finally{op.startCleanupSweeper=old}
 const { CONTAINER_STATUS } = c.req('backend/src/engine/containerEngine')
 const transfer = async (x, a, b, close = false) => {
   const d = await c.ok('POST', '/transfer', {
     fromWarehouseId: a.id, fromWarehouseName: a.name, toWarehouseId: b.id, toWarehouseName: b.name,
     items: [{ productId: x.product.id, productCode: x.product.code, productName: x.product.name, unit: '个', quantity: 10 }],
   })
   const route = `/transfer/${d.id}`
   await c.ok('POST', `${route}/confirm`, {})
   await c.ok('POST', `${route}/scan-out`, { containerBarcode: x.barcode }, { headers: a.headers })
   if (close === 'hold') return d.id
   if (close) {
     const reason = '测试在途整箱遗失'
     const denied = await c.request('POST', `${route}/force-close`, { reason })
     assert.equal(denied.status, 409)
     assert.equal(denied.data.code, 'TRANSFER_IN_TRANSIT_DISCREPANCY_REQUIRED')
     await c.ok('POST', `${route}/discrepancy/report`, { reason }, { headers: b.headers })
     await c.ok('POST', `${route}/discrepancy/approve`, {})
     const result = await c.ok('POST', `${route}/discrepancy/execute`, {}, { headers: b.headers })
     assert.equal(result.voidedCount, 1)
     const box = await c.one('SELECT status, transfer_order_id, has_transfer_history FROM inventory_containers WHERE id=?', [x.containerId])
     assert.equal(Number(box.status), CONTAINER_STATUS.VOID)
     assert.equal(box.transfer_order_id, null)
     assert.equal(Number(box.has_transfer_history), 1)
   } else {
     await c.ok('POST', `${route}/scan-in`, { containerBarcode: x.barcode, locationId: b.location }, { headers: b.headers })
   }
   return d.id
 }

 // c.receive 每单只收一箱。先完成 ERP 申请与本仓 PDA 核箱，再模拟执行前发生的库存或账款变化。
 const requestVoid = x => c.ok('POST', `/inbound-tasks/${x.taskId}/request-void`, {})
 const verifyVoid = async x => {
   const verified = await c.ok('POST', `/inbound-tasks/${x.taskId}/void-verify-container`, { barcode: x.barcode }, { headers: c.a.headers })
   assert.equal(verified.containerId, x.containerId)
   assert.equal(verified.verifiedCount, 1)
   assert.equal(verified.allVerified, true)
 }
 const prepareVoid = async x => {
   await requestVoid(x)
   await verifyVoid(x)
 }
 const executeVoid = x => c.request('POST', `/inbound-tasks/${x.taskId}/void-receipt`, {}, { headers: c.a.headers })
 const voidForReprint = async x => {
   await prepareVoid(x)
   const response = await executeVoid(x)
   assert.equal(response.status, 200)
   assert.equal(response.data.success, true)
 }
 const facts = async x => ({
   task: await c.one('SELECT status,audit_status FROM inbound_tasks WHERE id=?', [x.taskId]),
   container: await c.one('SELECT status,warehouse_id,remaining_qty,initial_qty,locked_by_task_id,transfer_order_id FROM inventory_containers WHERE id=?', [x.containerId]),
   stock: await c.rows('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? ORDER BY warehouse_id', [x.product.id]),
   ledger: await c.rows('SELECT id,warehouse_id,ref_type,ref_id,qty,status FROM stock_reservations WHERE product_id=? ORDER BY id', [x.product.id]),
   ap: await c.rows('SELECT total_amount,paid_amount FROM payment_records WHERE type=1 AND order_id=?', [x.poId]),
 })

 for (const mode of ['inTransit', 'movedAway', 'paid', 'locked', 'quantity', 'reserved', 'sale']) await test('D1-existing-' + mode + '-guard', async () => {
   const z = await c.receive('guard-' + mode)
   await prepareVoid(z)
   if (mode === 'inTransit') await transfer(z, c.a, c.b, 'hold')
   if (mode === 'movedAway') await transfer(z, c.a, c.b)
   if (mode === 'paid') await c.pool.query('UPDATE payment_records SET paid_amount=1 WHERE type=1 AND order_id=?', [z.poId])
   if (mode === 'locked') await c.pool.query('UPDATE inventory_containers SET locked_by_task_id=999999 WHERE id=?', [z.containerId])
   if (mode === 'quantity') {
     await c.pool.query('UPDATE inventory_containers SET remaining_qty=9 WHERE id=?', [z.containerId])
     const conn = await c.pool.getConnection()
     try {
       await conn.beginTransaction()
       await c.req('backend/src/engine/containerEngine').syncStockFromContainers(conn, z.product.id, c.a.id)
       await conn.commit()
     } finally { conn.release() }
   }
   if (mode === 'reserved') await c.pool.query('UPDATE inventory_stock SET reserved=10 WHERE product_id=?', [z.product.id])
   if (mode === 'sale') {
     const p = z.product
     const sale = await c.ok('POST', '/sale', {
       customerId: c.customer.id, customerName: c.customer.name,
       warehouseId: c.a.id, warehouseName: c.a.name,
       items: [{ productId: p.id, productCode: p.code, productName: p.name, unit: p.unit, quantity: 1, unitPrice: 20, priceSource: 'manual' }],
     })
     await c.ok('POST', `/sale/${sale.id}/reserve`, {})
   }
   const before = await facts(z)
   if (mode === 'sale') {
     assert.equal(before.ledger.length, 1)
     assert.equal(before.ledger[0].ref_type, 'sale_order')
     assert.equal(Number(before.ledger[0].qty), 1)
     assert.equal(Number(before.ledger[0].status), 1)
     assert.equal(Number(before.stock[0].reserved), 1)
   }
   const response = await executeVoid(z)
   assert.equal(response.status, 409)
   if (mode === 'movedAway') assert.equal(response.data.code, 'INBOUND_TASK_CONTAINER_MOVED_AWAY')
   if (mode === 'paid') assert.equal(response.data.code, 'INBOUND_TASK_PAYABLE_PAID')
   if (mode === 'inTransit') assert.match(response.data.message, /调拨在途/)
   if (mode === 'locked') assert.match(response.data.message, /锁定拣货/)
   if (mode === 'quantity') assert.match(response.data.message, /已被后续拣货/)
   if (mode === 'reserved') {
     assert.equal(response.data.code, 'STOCK_RESERVATION_MISMATCH')
     assert.match(response.data.message, /销售预占/)
     assert.match(response.data.message, /核对/)
     assert.doesNotMatch(response.data.message, /释放/)
   }
   if (mode === 'sale') assert.match(response.data.message, /正在支撑销售预占/)
   assert.deepEqual(await facts(z), before)
   return { mode, z, before, response }
 })
 for (const mode of ['roundtrip', 'force-close']) await test('D1-expired-' + mode, async () => {
   const x = await c.receive(mode)
   await prepareVoid(x)
   const t = await transfer(x, c.a, c.b, mode === 'force-close')
   if (mode === 'roundtrip') await transfer(x, c.b, c.a)
   await c.pool.query("UPDATE inventory_logs SET created_at=DATE_SUB(NOW(),INTERVAL 181 DAY) WHERE container_id=? AND ref_type='transfer'", [x.containerId])
   await cleanup()
   assert.equal(Number((await c.one("SELECT COUNT(*) n FROM inventory_logs WHERE container_id=? AND ref_type='transfer'", [x.containerId])).n), 0)
   assert.ok(Number((await c.one('SELECT COUNT(*) n FROM transfer_order_events WHERE transfer_order_id=?', [t])).n) > 0)
   const before = await facts(x)
   const r = await executeVoid(x)
   const after = await facts(x)
   assert.equal(r.status, 409, JSON.stringify(r))
   assert.equal(r.data.code, 'INBOUND_TASK_CONTAINER_TRANSFERRED')
   assert.deepEqual(after, before)
   return { ids: x, transferId: t, before, response: r, after }
 })
 await test('D1-ordinary-receipt-remains-allowed', async () => {
   const x = await c.receive('ordinary')
   const before = await facts(x)
   const unrequested = await executeVoid(x)
   assert.equal(unrequested.status, 409)
   assert.equal(unrequested.data.code, 'INBOUND_VOID_REQUEST_REQUIRED')
   await requestVoid(x)
   const unverified = await executeVoid(x)
   assert.equal(unverified.status, 409)
   assert.equal(unverified.data.code, 'INBOUND_VOID_BOXES_UNVERIFIED')
   await verifyVoid(x)
   assert.deepEqual(await facts(x), before)
   const r = await executeVoid(x)
   assert.equal(r.status, 200)
   assert.equal(r.data.success, true)
   assert.equal(Number((await facts(x)).container.status), CONTAINER_STATUS.VOID)
   return { ids: x, unrequested, unverified, response: r }
 })
 const print = c.req('backend/src/modules/print-jobs/print-jobs.service')
 // 只有独占的合成工作站会领取任务。通过真实领取与回执结束上一轮，再测试独立的补打意图。
 const completeNext = async (containerId, whilePrinting) => {
   const scopeWarehouseIds = [c.a.id]
   const identity = c.printClient.identity
   const claimed = await print.claimClientJobs({ identity, limit: 1, scopeWarehouseIds })
   assert.equal(claimed.length, 1)
   const [job] = claimed
   assert.equal(job.refType, 'inventory_container')
   assert.equal(job.refId, containerId)
   assert.equal(job.status, print.STATUS.PRINTING)
   if (whilePrinting) await whilePrinting(job.id)
   const done = await print.complete(job.id, { ackToken: job.ackToken }, scopeWarehouseIds, identity)
   assert.equal(done.status, print.STATUS.DONE)
   return done.id
 }
 const x=await c.receive('print'),body={category:'inbound',recordId:x.containerId},key=`reprint-v2-${Date.now()}-${crypto.randomUUID()}`
 await test('D2-center-loss-and-concurrency-replay',async()=>{const a=await c.request('POST','/print-jobs/barcodes/reprint',body,{key});assert.equal(a.status,200);const b=await c.request('POST','/print-jobs/barcodes/reprint',body,{key});assert.equal(b.status,200);assert.deepEqual(b.data.data,a.data.data);const pair=await Promise.all([c.request('POST','/print-jobs/barcodes/reprint',body,{key}),c.request('POST','/print-jobs/barcodes/reprint',body,{key})]);for(const r of pair){assert.equal(r.status,200);assert.deepEqual(r.data.data,a.data.data)}return{a,b,pair}})
 await test('D2-center-and-detail-share-the-pending-and-claimed-label', async () => {
   const labels = () => c.rows("SELECT id,status FROM print_jobs WHERE ref_type='inventory_container' AND ref_id=?", [x.containerId])
   const original = await labels()
   assert.equal(original.length, 1)
   assert.equal(original[0].status, print.STATUS.PENDING)
   const id = original[0].id
   const pending = await c.ok('POST', `/inbound-tasks/${x.taskId}/reprint`, { mode: 'task' }, { key: reprintKey() })
   assert.deepEqual(pending.jobIds, [id])
   await completeNext(x.containerId, async jobId => {
     assert.equal(jobId, id)
     const again = await c.ok('POST', '/print-jobs/barcodes/reprint', body, { key: reprintKey() })
     assert.equal(again.id, id)
     assert.deepEqual(await labels(), [{ id, status: print.STATUS.PRINTING }])
   })
   assert.deepEqual(await labels(), [{ id, status: print.STATUS.DONE }])
   return { id }
 })
 await test('D2-two-accounts-different-keys-share-one-live-label', async () => {
   const username = c.mark + '-print'
   const password = crypto.randomUUID()
   const otherId = await c.insert(
     'INSERT INTO sys_users(username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,1,?,1)',
     [username, await c.req('backend/node_modules/bcryptjs').hash(password, 10), username, '系统管理员'],
   )
   const client = { 'X-Client-Id': username }
   const session = await c.ok('POST', '/auth/login', { username, password }, { headers: client })
   const headers = { ...client, Authorization: 'Bearer ' + session.token }
   const labels = () => c.rows("SELECT id,status FROM print_jobs WHERE ref_type='inventory_container' AND ref_id=? ORDER BY id", [x.containerId])
   const before = await labels()
   assert.equal(before.at(-1).status, print.STATUS.DONE)
   const centerKey = reprintKey(), detailKey = reprintKey()
   const center = () => c.ok('POST', '/print-jobs/barcodes/reprint', body, { key: centerKey })
   const detail = () => c.ok('POST', `/inbound-tasks/${x.taskId}/reprint`, { mode: 'task' }, { key: detailKey, headers })
   const [a, b] = await Promise.all([center(), detail()])
   const id = a.id
   assert.deepEqual(b.jobIds, [id])
   assert.deepEqual(await labels(), [...before, { id, status: print.STATUS.PENDING }])
   const receipts = await c.rows('SELECT user_id FROM operation_requests WHERE request_key IN (?) ORDER BY user_id', [[centerKey, detailKey]])
   assert.deepEqual(receipts.map(row => row.user_id), [c.userId, otherId])
   assert.equal(await completeNext(x.containerId), id)
   assert.deepEqual(await Promise.all([center(), detail()]), [a, b])
   assert.deepEqual(await labels(), [...before, { id, status: print.STATUS.DONE }])
   return { id, accounts: receipts.length }
 })
 const y=await c.receive('detail');await c.pool.query('UPDATE print_jobs SET status=2,updated_at=DATE_SUB(NOW(),INTERVAL 31 DAY) WHERE ref_type=? AND ref_id=?',['inventory_container',y.containerId]);await c.req('backend/src/modules/print-jobs/print-jobs.dispatch').purgeFinishedJobs()
 const item=await c.one('SELECT id FROM inbound_task_items WHERE task_id=?',[y.taskId])
 for(const payload of [{mode:'task'},{mode:'item',itemId:item.id},{mode:'barcode',barcode:y.barcode}])await test('D3-after-history-purge-'+payload.mode,async()=>{const r=await c.request('POST',`/inbound-tasks/${y.taskId}/reprint`,payload);assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.data.data.count,1);return{ids:y,response:r}})
 await test('D2-detail-cross-ten-second-bucket', async () => {
   const key = reprintKey()
   const payload = { mode: 'task' }
   const route = `/inbound-tasks/${y.taskId}/reprint`
   const a = await c.request('POST', route, payload, { key })
   assert.equal(a.status, 200)
   assert.deepEqual(a.data.data.jobIds, [await completeNext(y.containerId)])
   await new Promise(r => setTimeout(r, 10100))
   const b = await c.request('POST', route, payload, { key })
   assert.equal(b.status, 200)
   assert.deepEqual(b.data.data, a.data.data)
   const changed = await c.request('POST', route, { mode: 'barcode', barcode: y.barcode }, { key })
   assert.equal(changed.status, 409)
   assert.equal(changed.data.code, 'PRINT_REPRINT_REQUEST_CONFLICT')
   const fresh = await c.request('POST', route, payload)
   assert.equal(fresh.status, 200)
   assert.notDeepEqual(fresh.data.data.jobIds, a.data.data.jobIds)
   assert.deepEqual(fresh.data.data.jobIds, [await completeNext(y.containerId)])
   return { a, b, changed, fresh }
 })

 await test('D1-legacy-events-backfill-idempotent', async () => {
   const legacy = await c.receive('legacy')
   await prepareVoid(legacy)
   const t = await transfer(legacy, c.a, c.b)
   await transfer(legacy, c.b, c.a)
   await c.pool.query("DELETE FROM inventory_logs WHERE container_id=? AND ref_type='transfer'", [legacy.containerId])
   await c.pool.query('UPDATE inventory_containers SET has_transfer_history=0 WHERE id=?', [legacy.containerId])
   const sql = fs.readFileSync(root + '/backend/src/database/285_container_transfer_history.sql', 'utf8')
   const parts = c.req('backend/src/database/sqlStatements').splitSqlStatements(sql)
   const conn = await c.pool.getConnection()
   try {
     for (let n = 0; n < 2; n++) for (const part of parts) await conn.query(part)
   } finally { conn.release() }
   assert.equal(Number((await c.one('SELECT has_transfer_history flag FROM inventory_containers WHERE id=?', [legacy.containerId])).flag), 1)
   const r = await executeVoid(legacy)
   assert.equal(r.status, 409)
   assert.equal(r.data.code, 'INBOUND_TASK_CONTAINER_TRANSFERRED')
   return { legacy, t, response: r }
 })
 await test('D2-center-fresh-concurrent-intent', async () => {
   const key = reprintKey()
   const route = '/print-jobs/barcodes/reprint'
   const count = async () => Number((await c.one("SELECT COUNT(*) n FROM print_jobs WHERE ref_type='inventory_container' AND ref_id=?", [x.containerId])).n)
   const before = await count()
   const pair = await Promise.all([c.request('POST', route, body, { key }), c.request('POST', route, body, { key })])
   for (const r of pair) assert.equal(r.status, 200)
   assert.deepEqual(pair[0].data.data, pair[1].data.data)
   assert.equal(await count(), before + 1)
   const conflict = await c.request('POST', route, { category: 'logistics', recordId: x.containerId }, { key })
   assert.equal(conflict.status, 409)
   assert.equal(conflict.data.code, 'PRINT_REPRINT_REQUEST_CONFLICT')
   assert.equal(await completeNext(x.containerId), pair[0].data.data.id)
   return { pair, conflict }
 })
 await test('D2-detail-fresh-concurrent-and-event-once', async () => {
   const key = reprintKey()
   const count = async () => Number((await c.one("SELECT COUNT(*) n FROM inbound_task_events WHERE task_id=? AND event_type='print_requeued'", [y.taskId])).n)
   const before = await count()
   const request = () => c.request('POST', `/inbound-tasks/${y.taskId}/reprint`, { mode: 'task' }, { key })
   const pair = await Promise.all([request(), request()])
   for (const r of pair) assert.equal(r.status, 200)
   assert.deepEqual(pair[0].data.data, pair[1].data.data)
   assert.equal(await count(), before + 1)
   assert.deepEqual(pair[0].data.data.jobIds, [await completeNext(y.containerId)])
   return { pair }
 })
 await test('D2-real-seven-day-cleanup-then-same-key-refuses', async () => {
   const z = await c.receive('ttl-proof')
   const p = { category: 'inbound', recordId: z.containerId }
   const route = '/print-jobs/barcodes/reprint'
   const initial = await c.ok('POST', route, p, { key: reprintKey() })
   assert.equal(await completeNext(z.containerId), initial.id)
   const firstKey = reprintKey()
   const oldKey = reprintKey(Date.now() - 7 * 86400000 - 10000)
   const first = await c.ok('POST', route, p, { key: firstKey })
   assert.notEqual(first.id, initial.id)
   await c.apiPool.query('UPDATE operation_requests SET request_key=?,created_at=DATE_ADD(DATE_SUB(NOW(),INTERVAL 7 DAY),INTERVAL 10 SECOND) WHERE request_key=?', [oldKey, firstKey])
   const op = c.req('backend/src/utils/operationRequest')
   await op.cleanupExpiredRequests()
   const within = await c.ok('POST', route, p, { key: oldKey })
   assert.deepEqual(within, first)
   await c.apiPool.query('UPDATE operation_requests SET created_at=DATE_SUB(DATE_SUB(NOW(),INTERVAL 7 DAY),INTERVAL 10 SECOND) WHERE request_key=?', [oldKey])
   await op.cleanupExpiredRequests()
   assert.equal(Number((await c.apiPool.query('SELECT COUNT(*) n FROM operation_requests WHERE request_key=?', [oldKey]))[0][0].n), 0)
   const after = await c.request('POST', route, p, { key: oldKey })
   assert.equal(after.status, 409)
   assert.equal(after.data.code, 'PRINT_REPRINT_INTENT_EXPIRED')
   const ids = await c.rows('SELECT id FROM print_jobs WHERE ref_type=? AND ref_id=? ORDER BY id', ['inventory_container', z.containerId])
   assert.deepEqual(ids.map(row => row.id), [initial.id, first.id])
   return { z, threshold: '实际东八区会话，七天前后各 10 秒，键时间对应过期意图', within, after, ids }
 })
 await test('D3-center-history-gate-detail-restoration',async()=>{const z=await c.receive('cleared');await c.pool.query('UPDATE print_jobs SET status=3,updated_at=DATE_SUB(NOW(),INTERVAL 31 DAY) WHERE ref_id=? AND ref_type=?',[z.containerId,'inventory_container']);await c.req('backend/src/modules/print-jobs/print-jobs.dispatch').purgeFinishedJobs();const before=await c.request('POST','/print-jobs/barcodes/reprint',{category:'inbound',recordId:z.containerId});assert.equal(before.status,400);assert.equal(before.data.code,'PRINT_BARCODE_NO_PRINT_RECORD');const detail=await c.request('POST',`/inbound-tasks/${z.taskId}/reprint`,{mode:'barcode',barcode:z.barcode});assert.equal(detail.status,200);const after=await c.request('POST','/print-jobs/barcodes/reprint',{category:'inbound',recordId:z.containerId});assert.equal(after.status,200);return{z,before,detail,after}})
 await test('D2-render-failure-replays-failed-job',async()=>{const key=`reprint-v2-${Date.now()}-${crypto.randomUUID()}`;c.renderFail=true;try{const a=await c.request('POST','/print-jobs/barcodes/reprint',body,{key}),b=await c.request('POST','/print-jobs/barcodes/reprint',body,{key});assert.equal(a.status,200);assert.equal(a.data.data.queued,false);assert.deepEqual(a.data.data,b.data.data);const row=await c.one('SELECT status,error_message FROM print_jobs WHERE id=?',[a.data.data.jobId]);assert.equal(Number(row.status),3);assert.match(row.error_message,/LABEL_RENDER_FAILED/);return{a,b,row}}finally{c.renderFail=false}})
 await test('D2-detail-transaction-rolls-back-event-failure',async()=>{const key=`reprint-v2-${Date.now()}-${crypto.randomUUID()}`,sql="SELECT COUNT(*) n FROM print_jobs WHERE ref_type='inventory_container' AND ref_id=?",before=Number((await c.one(sql,[y.containerId])).n),get=c.apiPool.getConnection;let response;c.apiPool.getConnection=async function(){const conn=await get.call(this),query=conn.query;conn.query=function(statement,args){if(String(statement).includes('INSERT INTO inbound_task_events')&&args?.[1]==='print_requeued')throw new Error('synthetic event failure');return query.call(this,statement,args)};const release=conn.release;conn.release=function(){conn.query=query;conn.release=release;return release.call(this)};return conn};try{response=await c.request('POST',`/inbound-tasks/${y.taskId}/reprint`,{mode:'task'},{key});assert.equal(response.status,500)}finally{c.apiPool.getConnection=get}assert.equal(Number((await c.one(sql,[y.containerId])).n),before);assert.equal(Number((await c.one('SELECT COUNT(*) n FROM operation_requests WHERE request_key=?',[key])).n),0);const retry=await c.request('POST',`/inbound-tasks/${y.taskId}/reprint`,{mode:'task'},{key});assert.equal(retry.status,200);assert.equal(Number((await c.one(sql,[y.containerId])).n),before+1);return{response,retry}})
 await test('D2-missing-key-no-side-effect',async()=>{const before=Number((await c.one('SELECT COUNT(*) n FROM print_jobs')).n);for(const [route,payload] of [['/print-jobs/barcodes/reprint',body],[`/inbound-tasks/${y.taskId}/reprint`,{mode:'task'}]]){const r=await c.request('POST',route,payload,{headers:{'X-Request-Key':''}});assert.equal(r.status,400);assert.equal(r.data.code,'REQUEST_KEY_REQUIRED')}assert.equal(Number((await c.one('SELECT COUNT(*) n FROM print_jobs')).n),before);return{before}})
 await test('D2-current-permission-and-scope-on-replay-and-receipt',async()=>{const roleId=await c.insert('INSERT INTO sys_roles(code,name) VALUES (?,?)',[c.mark+'scoped',c.mark+'scoped']),P=c.req('backend/src/constants/permissions').PERMISSIONS,perms=[P.PRINT_JOB_REPRINT,P.INBOUND_PRINT_REPRINT];await c.pool.query('INSERT INTO sys_role_permissions(role_id,permission) VALUES ?',[perms.map(p=>[roleId,p])]);const password=crypto.randomBytes(24).toString('hex'),username=c.mark+'scope',uid=await c.insert('INSERT INTO sys_users(username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,?,?,1)',[username,await c.req('backend/node_modules/bcryptjs').hash(password,10),username,roleId,username]);await c.pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)',[uid,c.a.id]);const auth=await c.ok('POST','/auth/login',{username,password}),headers={Authorization:'Bearer '+auth.token},results=[];for(const [route,payload,action,perm] of [['/print-jobs/barcodes/reprint',body,`print.barcodeReprint.${x.containerId}`,P.PRINT_JOB_REPRINT],[`/inbound-tasks/${y.taskId}/reprint`,{mode:'task'},`inbound.reprint.${y.taskId}`,P.INBOUND_PRINT_REPRINT]]){const key=`reprint-v2-${Date.now()}-${crypto.randomUUID()}`,ack=await c.request('POST',route,payload,{key,headers});assert.equal(ack.status,200);const query=`/system/request-status/${key}?action=${action}`;let receipt=await c.request('GET',query,undefined,{headers});assert.equal(receipt.status,200);assert.deepEqual(receipt.data.data.data.result,ack.data.data);await c.pool.query('DELETE FROM sys_role_permissions WHERE role_id=? AND permission=?',[roleId,perm]);try{for(const [m,p,b] of [['POST',route,payload],['GET',query,undefined]]){const denied=await c.request(m,p,b,{key,headers});assert.equal(denied.status,403);assert.equal(denied.data.code,'PERMISSION_DENIED')}}finally{await c.pool.query('INSERT INTO sys_role_permissions(role_id,permission) VALUES (?,?)',[roleId,perm])}await c.pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?',[c.b.id,uid]);try{for(const [m,p,b] of [['POST',route,payload],['GET',query,undefined]]){const denied=await c.request(m,p,b,{key,headers});assert.equal(denied.status,403);assert.equal(denied.data.code,'WAREHOUSE_SCOPE_DENIED')}}finally{await c.pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?',[c.a.id,uid])}results.push({action,ack,receipt})}return{uid,roleId,results}})
 await test('D3-void-container-never-rebuilds-label', async () => {
   const z = await c.receive('void-print')
   await voidForReprint(z)
   const n = Number((await c.one('SELECT COUNT(*) n FROM print_jobs')).n)
   const r = await c.request('POST', `/inbound-tasks/${z.taskId}/reprint`, { mode: 'task' })
   assert.equal(r.status, 400)
   assert.match(r.data.message, /没有可补打的库存条码/)
   assert.equal(Number((await c.one('SELECT COUNT(*) n FROM print_jobs')).n), n)
   return { z, r }
 })
 await test('D2-logistics-content-copy-and-original-ack',async()=>{const source=await c.insert("INSERT INTO print_jobs(printer_id,warehouse_id,job_unique_key,job_type,content_type,title,content,status,ref_type,ref_id,ref_code) VALUES (?,?,?,'waybill','zpl','SYNTHETIC WAYBILL','^XA^FDTEST-ONLY^FS^XZ',2,'waybill',1,'SYNTHETIC')",[c.printerId,c.a.id,`reprint-v2-${Date.now()}-${crypto.randomUUID()}`]),payload={category:'logistics',recordId:source},key=`reprint-v2-${Date.now()}-${crypto.randomUUID()}`,a=await c.request('POST','/print-jobs/barcodes/reprint',payload,{key}),b=await c.request('POST','/print-jobs/barcodes/reprint',payload,{key});assert.equal(a.status,200);assert.deepEqual(a.data.data,b.data.data);assert.equal(a.data.data.content,'^XA^FDTEST-ONLY^FS^XZ');return{source,a,b}})
 await test('D2-outbound-label-original-ack',async()=>{const no=c.mark+'WT',wt=await c.insert('INSERT INTO warehouse_tasks(task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,status) VALUES (?,1,?,?,?, ?,?,4)',[no,no,c.customer.id,c.customer.name,c.a.id,c.a.name]),pkg=await c.insert('INSERT INTO packages(barcode,warehouse_task_id,status) VALUES (?,?,2)',[c.mark+'BOX',wt]);await c.insert("INSERT INTO print_jobs(printer_id,warehouse_id,job_unique_key,job_type,content_type,title,content,status,ref_type,ref_id) VALUES (?,?,?,'package_label','zpl','SYNTHETIC BOX','^XA^FDTEST-ONLY^FS^XZ',2,'package',?)",[c.printerId,c.a.id,`reprint-v2-${Date.now()}-${crypto.randomUUID()}`,pkg]);const payload={category:'outbound',recordId:pkg},key=`reprint-v2-${Date.now()}-${crypto.randomUUID()}`,a=await c.request('POST','/print-jobs/barcodes/reprint',payload,{key}),b=await c.request('POST','/print-jobs/barcodes/reprint',payload,{key});assert.equal(a.status,200);assert.deepEqual(a.data.data,b.data.data);return{wt,pkg,a,b}})
 await test('D2-current-deleted-head-refuses-receipt',async()=>{const key=`reprint-v2-${Date.now()}-${crypto.randomUUID()}`,ack=await c.request('POST',`/inbound-tasks/${y.taskId}/reprint`,{mode:'task'},{key});assert.equal(ack.status,200);await c.pool.query('UPDATE inbound_tasks SET deleted_at=NOW() WHERE id=?',[y.taskId]);try{const receipt=await c.request('GET',`/system/request-status/${key}?action=inbound.reprint.${y.taskId}`);assert.equal(receipt.status,409);assert.equal(receipt.data.code,'PRINT_REPRINT_RECEIPT_INVALID');const retry=await c.request('POST',`/inbound-tasks/${y.taskId}/reprint`,{mode:'task'},{key});assert.equal(retry.status,404);return{ack,receipt,retry}}finally{await c.pool.query('UPDATE inbound_tasks SET deleted_at=NULL WHERE id=?',[y.taskId])}})
 await test('deleted-head-center-new-and-replay-and-receipt',async()=>{const x=await c.receive('deleted'),p={category:'inbound',recordId:x.containerId},k=reprintKey(),ack=await c.request('POST','/print-jobs/barcodes/reprint',p,{key:k});assert.equal(ack.status,200);const before=await c.one('SELECT COUNT(*) n FROM print_jobs WHERE ref_id=? AND ref_type=?',[x.containerId,'inventory_container']);await c.pool.query('UPDATE inbound_tasks SET deleted_at=NOW() WHERE id=?',[x.taskId]);const responses=[await c.request('POST','/print-jobs/barcodes/reprint',p,{key:reprintKey()}),await c.request('POST','/print-jobs/barcodes/reprint',p,{key:k}),await c.request('GET',`/system/request-status/${k}?action=print.barcodeReprint.${x.containerId}`)];c.record('deleted-head-observation',{x,ack,before},responses,'三入口拒绝','observed');for(const r of responses)assert.ok([404,409].includes(r.status),JSON.stringify(r));assert.deepEqual(await c.one('SELECT COUNT(*) n FROM print_jobs WHERE ref_id=? AND ref_type=?',[x.containerId,'inventory_container']),before);return responses});
 await test('expired-keys-never-recreate',async()=>{const x=await c.receive('ttl'),p={category:'inbound',recordId:x.containerId},k=reprintKey(Date.now()-7*86400000-10000),before=await c.one('SELECT COUNT(*) n FROM print_jobs WHERE ref_id=? AND ref_type=?',[x.containerId,'inventory_container']);const r=await c.request('POST','/print-jobs/barcodes/reprint',p,{key:k});c.record('expired-key-observation',{x,before},r,'过期拒绝且数量不增','observed');assert.equal(r.status,409);assert.equal(r.data.code,'PRINT_REPRINT_INTENT_EXPIRED');assert.deepEqual(await c.one('SELECT COUNT(*) n FROM print_jobs WHERE ref_id=? AND ref_type=?',[x.containerId,'inventory_container']),before);return r});
 await test('center-recovery-after-real-purge',async()=>{const x=await c.receive('recovery');await c.pool.query('UPDATE print_jobs SET status=2,updated_at=DATE_SUB(NOW(),INTERVAL 31 DAY) WHERE ref_type=? AND ref_id=?',['inventory_container',x.containerId]);await c.req('backend/src/modules/print-jobs/print-jobs.dispatch').purgeFinishedJobs();const list=await c.ok('GET',`/print-jobs/barcodes?category=inbound&recovery=1&keyword=${x.barcode}`);assert.equal(list.list.length,1,JSON.stringify(list));assert.equal(list.list[0].canRecover,true);const r=await c.request('POST','/print-jobs/barcodes/reprint',{category:'inbound',recordId:x.containerId,recovery:true},{key:reprintKey()});assert.equal(r.status,200,JSON.stringify(r));return{x,list,r}});

 await test('D3-current-item-ownership-all-paths',async()=>{const z=await c.receive('ownership'),other=await c.receive('other-owner'),payload={category:'inbound',recordId:z.containerId},centerKey=reprintKey(),detailKey=reprintKey();await c.ok('POST','/print-jobs/barcodes/reprint',payload,{key:centerKey});await c.ok('POST',`/inbound-tasks/${z.taskId}/reprint`,{mode:'task'},{key:detailKey});const before=await c.one('SELECT COUNT(*) n FROM print_jobs WHERE ref_type=? AND ref_id=?',['inventory_container',z.containerId]);const item=await c.one('SELECT id FROM inbound_task_items WHERE task_id=?',[other.taskId]);await c.pool.query('UPDATE inventory_containers SET inbound_task_item_id=? WHERE id=?',[item.id,z.containerId]);const responses=[await c.request('POST','/print-jobs/barcodes/reprint',payload,{key:reprintKey()}),await c.request('POST','/print-jobs/barcodes/reprint',payload,{key:centerKey}),await c.request('POST',`/inbound-tasks/${z.taskId}/reprint`,{mode:'task'},{key:detailKey}),await c.request('GET',`/system/request-status/${centerKey}?action=print.barcodeReprint.${z.containerId}`),await c.request('GET',`/system/request-status/${detailKey}?action=inbound.reprint.${z.taskId}`)];for(const r of responses)assert.equal(r.status,409,JSON.stringify(r));assert.deepEqual(await c.one('SELECT COUNT(*) n FROM print_jobs WHERE ref_type=? AND ref_id=?',['inventory_container',z.containerId]),before);return{z,other,responses}})
 await test('D3-VOID-blocks-existing-ack-all-paths', async () => {
   const z = await c.receive('void-ack')
   const p = { category: 'inbound', recordId: z.containerId }
   const ck = reprintKey(), dk = reprintKey()
   const detailRoute = `/inbound-tasks/${z.taskId}/reprint`
   await c.ok('POST', '/print-jobs/barcodes/reprint', p, { key: ck })
   await c.ok('POST', detailRoute, { mode: 'task' }, { key: dk })
   await voidForReprint(z)
   const jobCount = () => c.one('SELECT COUNT(*) n FROM print_jobs WHERE ref_type=? AND ref_id=?', ['inventory_container', z.containerId])
   const before = await jobCount()
   const responses = [
     await c.request('POST', '/print-jobs/barcodes/reprint', p, { key: ck }),
     await c.request('POST', detailRoute, { mode: 'task' }, { key: dk }),
     await c.request('GET', `/system/request-status/${ck}?action=print.barcodeReprint.${z.containerId}`),
     await c.request('GET', `/system/request-status/${dk}?action=inbound.reprint.${z.taskId}`),
   ]
   for (const r of responses) assert.equal(r.status, 400, JSON.stringify(r))
   assert.match(responses[1].data.message, /没有可补打的库存条码/)
   for (const r of [responses[0], responses[2], responses[3]]) assert.equal(r.data.code, 'PRINT_BARCODE_CONTAINER_VOID')
   assert.deepEqual(await jobCount(), before)
   return responses
 })
 await test('D3-non-inbound-normal-label-still-allowed',async()=>{const z=await c.receive('non-inbound');await c.pool.query("UPDATE inventory_containers SET inbound_task_id=NULL,inbound_task_item_id=NULL,source_ref_type='manual',source_type='manual',source_ref_id=NULL WHERE id=?",[z.containerId]);const ack=await c.request('POST','/print-jobs/barcodes/reprint',{category:'inbound',recordId:z.containerId},{key:reprintKey()});assert.equal(ack.status,200);const recovery=await c.request('POST','/print-jobs/barcodes/reprint',{category:'inbound',recordId:z.containerId,recovery:true},{key:reprintKey()});assert.equal(recovery.status,409);return{z,ack,recovery,fixture:'合成非收货来源行，有历史；不代表覆盖全部其它来源生命周期'}})
 await test('D3-recovery-still-bounded-by-source-and-scope',async()=>{const z=await c.receive('bounded-recovery');await c.pool.query('UPDATE print_jobs SET status=2,updated_at=DATE_SUB(NOW(),INTERVAL 31 DAY) WHERE ref_type=? AND ref_id=?',['inventory_container',z.containerId]);await c.req('backend/src/modules/print-jobs/print-jobs.dispatch').purgeFinishedJobs();const p={category:'inbound',recordId:z.containerId},normal=await c.request('POST','/print-jobs/barcodes/reprint',p,{key:reprintKey()});assert.equal(normal.status,400);assert.equal(normal.data.code,'PRINT_BARCODE_NO_PRINT_RECORD');const svc=c.req('backend/src/modules/print-jobs/print-jobs.service'),scoped=await svc.findBarcodeRecords({category:'inbound',keyword:z.barcode,recovery:true,scopeWarehouseIds:[c.b.id]});assert.equal(scoped.list.length,0);await assert.rejects(svc.reprintBarcodeRecord({...p,recovery:true,createdBy:c.userId,requestKey:reprintKey(),scopeWarehouseIds:[c.b.id]}),{code:'WAREHOUSE_SCOPE_DENIED'});const empty=await c.request('GET','/print-jobs/barcodes?category=inbound&recovery=1');assert.equal(empty.status,400);const fake=await c.request('POST','/print-jobs/barcodes/reprint',{category:'inbound',recordId:999999,recovery:true},{key:reprintKey()});assert.equal(fake.status,404);await c.pool.query('UPDATE inbound_tasks SET deleted_at=NOW() WHERE id=?',[z.taskId]);const hidden=await c.ok('GET',`/print-jobs/barcodes?category=inbound&recovery=1&keyword=${z.barcode}`);assert.equal(hidden.list.length,0);return{z,normal,scoped,empty,fake,hidden}})
 await test('D2-cleaned-legacy-key-cannot-recreate',async()=>{const z=await c.receive('legacy-key'),p={category:'inbound',recordId:z.containerId},fresh=reprintKey(),legacy=crypto.randomUUID(),first=await c.ok('POST','/print-jobs/barcodes/reprint',p,{key:fresh});await c.apiPool.query('UPDATE operation_requests SET request_key=? WHERE request_key=?',[legacy,fresh]);assert.deepEqual(await c.ok('POST','/print-jobs/barcodes/reprint',p,{key:legacy}),first);await c.apiPool.query('UPDATE operation_requests SET created_at=DATE_SUB(NOW(),INTERVAL 8 DAY) WHERE request_key=?',[legacy]);await c.req('backend/src/utils/operationRequest').cleanupExpiredRequests();const after=await c.request('POST','/print-jobs/barcodes/reprint',p,{key:legacy});assert.equal(after.status,409);assert.equal(after.data.code,'PRINT_REPRINT_INTENT_UNKNOWN');return{first,after}})
 await test('center-reprint-and-recovery-use-the-correct-history', async () => {
   const z = await c.receive('bound-history')
   const params = ['inventory_container', z.containerId]
   const svc = c.req('backend/src/modules/print-jobs/print-jobs.service')
   const invoke = (recovery, requestKey = reprintKey()) => svc.reprintBarcodeRecord({
     category: 'inbound', recordId: z.containerId, recovery, createdBy: c.userId, requestKey, scopeWarehouseIds: [c.a.id],
   })
   const count = async () => Number((await c.one('SELECT COUNT(*) n FROM print_jobs WHERE ref_type=? AND ref_id=?', params)).n)
   const initial = await count()
   assert.ok(initial > 0)
   await c.pool.query('UPDATE print_jobs SET warehouse_id=?,status=2 WHERE ref_type=? AND ref_id=?', [c.b.id, ...params])
   await assert.rejects(invoke(false), { code: 'PRINT_BARCODE_NO_PRINT_RECORD' })
   await assert.rejects(invoke(true), { code: 'PRINT_RECOVERY_HISTORY_EXISTS' })
   assert.equal(await count(), initial)
   await c.pool.query('UPDATE print_jobs SET warehouse_id=? WHERE ref_type=? AND ref_id=?', [c.a.id, ...params])
   await assert.rejects(invoke(true), { code: 'PRINT_RECOVERY_HISTORY_EXISTS' })
   await c.pool.query('UPDATE print_jobs SET updated_at=DATE_SUB(NOW(),INTERVAL 31 DAY) WHERE ref_type=? AND ref_id=?', params)
   await c.req('backend/src/modules/print-jobs/print-jobs.dispatch').purgeFinishedJobs()
   assert.equal(await count(), 0)
   const key = reprintKey()
   const restored = await invoke(true, key)
   assert.equal(await count(), 1)
   const replay = await invoke(true, key)
   assert.equal(replay.requestId, restored.requestId)
   await assert.rejects(invoke(true), { code: 'PRINT_RECOVERY_HISTORY_EXISTS' })
   assert.equal(await count(), 1)
   return { initial, recovered: 1, replayed: true }
 })
 await test('D3-center-detail-and-void-concurrency-lock-order', async () => {
   const rounds = []
   for (let i = 0; i < 3; i++) {
     const z = await c.receive('lock' + i)
     const center = () => c.request('POST', '/print-jobs/barcodes/reprint', { category: 'inbound', recordId: z.containerId }, { key: reprintKey() })
     const pair = await Promise.all([
       center(),
       c.request('POST', `/inbound-tasks/${z.taskId}/reprint`, { mode: 'task' }, { key: reprintKey() }),
     ])
     for (const r of pair) assert.equal(r.status, 200)
     // 让补打与实际作废争用同一收货单，避免把并发窗口移到申请或核箱阶段。
     await prepareVoid(z)
     const race = await Promise.all([center(), executeVoid(z)])
     assert.equal(race[1].status, 200)
     assert.equal(race[1].data.success, true)
     if (race[0].status !== 200) {
       assert.equal(race[0].status, 400)
       assert.equal(race[0].data.code, 'PRINT_BARCODE_CONTAINER_VOID')
     }
     const pending = await c.one('SELECT COUNT(*) n FROM print_jobs WHERE ref_type=? AND ref_id=? AND status IN (0,4)', ['inventory_container', z.containerId])
     assert.equal(Number(pending.n), 0)
     rounds.push({ pair, race })
   }
   return rounds
 })
 await test('过期扫码仅清理已结束任务，进行中和找不到任务的记录原样保留', async () => {
   const { assertTaskPickScanClosure } = c.req('backend/src/modules/warehouse-tasks/warehouse-tasks.helpers')
   const x = await c.receive('scanage', 1)
   const tasks = []
   for (let status = 1; status <= 8; status++) {
     const id = await c.insert(`INSERT INTO warehouse_tasks
         (task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,status,task_type)
         VALUES (?,1,?,?,?,?,?,?,'sale_out')`, [c.mark+'S'+status, c.mark, c.customer.id, c.mark, c.a.id, c.a.name, status])
     const item = await c.insert(`INSERT INTO warehouse_task_items
         (task_id,product_id,product_code,product_name,unit,required_qty,picked_qty)
         VALUES (?,?,?,?,'个',1,1)`, [id, x.product.id, x.product.code, x.product.name])
     tasks.push({ id, item })
   }
   const active = tasks[5]
   await c.pool.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [active.id,x.containerId])
   const noTask = 88005500
   assert.equal((await c.rows('SELECT id FROM warehouse_tasks WHERE id=?', [noTask])).length, 0)
   const scan = async (task, days) => {
     for (const purpose of [1,2,3]) {
       await c.pool.query(`INSERT INTO scan_logs
         (task_id,item_id,container_id,barcode,product_id,qty,scan_mode,scan_purpose,scanned_at)
         VALUES (?,?,?,?,?,1,'整件',?,DATE_SUB(NOW(), INTERVAL ? DAY))`,
         [task.id,task.item,x.containerId,x.barcode,x.product.id,purpose,days])
     }
   }
   for (const task of [...tasks,{id:noTask,item:active.item}]) await scan(task, 181)
   await scan(tasks[6], 45)
   await scan(tasks[7], 1)
   const read = async () => c.rows('SELECT id,task_id,item_id,container_id,barcode,qty,scan_purpose,scanned_at FROM scan_logs WHERE product_id=? ORDER BY id', [x.product.id])
   const before = await read()
   assert.equal(before.length, 33)
   await assertTaskPickScanClosure(c.pool, active.id)
   const config = process.env.SCAN_LOG_TTL_DAYS
   try {
     delete process.env.SCAN_LOG_TTL_DAYS
     const removed = await cleanupScans()
     const remaining = await read()
     console.log('扫码保留期', { before:before.length, removed, remaining:remaining.length,
       active:remaining.filter(row => row.task_id === active.id).length })
     assert.equal(removed, 6)
     assert.deepEqual(remaining, [...before.slice(0,18), ...before.slice(24)])
     process.env.SCAN_LOG_TTL_DAYS = '30'
     assert.equal(await cleanupScans(), 3)
     assert.deepEqual(await read(), [...before.slice(0,18), ...before.slice(24,27), ...before.slice(30)])
     assert.equal(await cleanupScans(), 0)
     // 持有进行中任务及其扫码行的排他锁，清理另一张终态任务不应等待现场作业。
     await scan(tasks[7], 90)
     const activeConn = await c.pool.getConnection()
     const sweeper = await c.apiPool.getConnection()
     const originalQuery = c.apiPool.query
     try {
       await activeConn.beginTransaction()
       await activeConn.query('SELECT id FROM warehouse_tasks WHERE id=? FOR UPDATE', [active.id])
       const locked = remaining.find(row => row.task_id === active.id && row.scan_purpose === 1)
       assert.ok(locked)
       await activeConn.query('SELECT id FROM scan_logs WHERE id=? FOR UPDATE', [locked.id])
       await sweeper.query('SET SESSION innodb_lock_wait_timeout=1')
       c.apiPool.query = sweeper.query.bind(sweeper)
       try {
         assert.equal(await cleanupScans(), 3)
       } catch (e) {
         console.log('清理过期扫码同时现场持锁', e.code)
         throw e
       }
     } finally {
       c.apiPool.query = originalQuery
       sweeper.destroy()
       try { await activeConn.rollback() } finally { activeConn.release() }
     }
     await assertTaskPickScanClosure(c.pool, active.id)
     await c.pool.query('UPDATE warehouse_tasks SET status=7 WHERE id=?', [active.id])
     await c.pool.query('UPDATE inventory_containers SET locked_by_task_id=NULL WHERE id=?', [x.containerId])
     assert.equal(await cleanupScans(), 3)
     assert.deepEqual(await read(), [...before.slice(0,15), ...before.slice(24,27), ...before.slice(30)])
     // 候选查出后若时间或归属变化，删除时仍必须再次校验。只修改本次合成行。
     await scan(tasks[7], 90)
     const stale = (await read()).slice(-3)
     let injected = false
     try {
       c.apiPool.query = async function(sql, args) {
         if (!injected && /DELETE FROM scan_logs/.test(sql)) {
           injected = true
           await c.pool.query('UPDATE scan_logs SET scanned_at=NOW() WHERE id=?', [stale[0].id])
           await c.pool.query('UPDATE scan_logs SET task_id=?,item_id=? WHERE id=?', [tasks[0].id,tasks[0].item,stale[1].id])
         }
         return originalQuery.call(this,sql,args)
       }
       assert.equal(await cleanupScans(), 1)
       assert.ok(injected)
     } finally { c.apiPool.query = originalQuery }
     assert.deepEqual((await read()).slice(-2).map(row => row.id), [stale[0].id, stale[1].id])
     // 大批过期数据仍按 500 行、每轮四条 SQL 的上限执行。
     const rows = Array.from({length:1501}, () => [tasks[7].id,tasks[7].item,x.containerId,x.barcode,x.product.id,1,'整件',2,'2010-01-01 08:00:00'])
     await c.pool.query('INSERT INTO scan_logs(task_id,item_id,container_id,barcode,product_id,qty,scan_mode,scan_purpose,scanned_at) VALUES ?', [rows])
     const writes = []
     let statements = 0
     try {
       c.apiPool.query = async function(sql,args) {
         statements++
         const result = await originalQuery.call(this,sql,args)
         if (/DELETE FROM scan_logs/.test(sql)) writes.push(result[0].affectedRows)
         return result
       }
       const removed = await cleanupScans()
       assert.ok(removed <= 1500)
       assert.ok(statements <= 4)
       assert.ok(writes.every(n => n > 0 && n <= 500))
       console.log('扫码清理批次', { statements, writes, removed })
       let total = removed
       for (let i=0; i<4 && total<1501; i++) total += await cleanupScans()
       assert.equal(total, 1501)
     } finally { c.apiPool.query = originalQuery }
     assert.equal((await read()).length, 23)
     return { original: before.length, removed, preserved: remaining.length }
   } finally {
     if (config === undefined) delete process.env.SCAN_LOG_TTL_DAYS
     else process.env.SCAN_LOG_TTL_DAYS = config
   }
 })
}finally{await c.close()}
console.log(JSON.stringify({failures:errors}));if(errors.length)process.exitCode=1
}
main().catch(e=>{console.error(e.stack);process.exitCode=1})
