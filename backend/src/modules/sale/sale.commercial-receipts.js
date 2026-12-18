'use strict'
const {assertInScope}=require('../../utils/warehouseScope')
const AppError=require('../../utils/AppError')
const createName=action=>typeof action==='string'&&/^sale\.create(?:\.|$)/.test(action)
const createAction=action=>typeof action==='string'&&/^sale\.create(?:\.[a-f0-9]{16})?$/.test(action)
const invalidCreate=()=>{throw new AppError('原创建结果与销售单不一致，请保留原请求并人工核对',409,'SALE_CREATE_RECEIPT_INVALID')}
const invalidAdjustment = () => new AppError('改单结果与原单或任务不一致，请保留原操作记录并人工核对', 409, 'SALE_ADJUSTMENT_RECEIPT_INVALID')
function adjustmentId(value) {
  if (typeof value !== 'number' && typeof value !== 'string') throw invalidAdjustment()
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw invalidAdjustment()
  return Number(value)
}
async function assertAdjustmentRequestScope(conn, receipt, scope, action) {
  if (receipt.status !== 'success') return
  const match = /^sale\.adjustment-request\.(create|confirm|cancel)(?:\.([1-9]\d*))?$/.exec(action)
  if (!match) throw invalidAdjustment()
  // 申请按销售单占键，确认与撤回按申请占键。旧撤回结果未保存 saleOrderId。
  const create = match[1] === 'create'
  const data = receipt.data
  const requestId = adjustmentId(data?.id)
  const resourceId = adjustmentId(receipt.resourceId)
  if (receipt.resourceType !== (create ? 'sale_order' : 'sale_order_adjustment_request')
    || (match[2] && adjustmentId(match[2]) !== resourceId)
    || (create ? adjustmentId(data.saleOrderId) : requestId) !== resourceId) throw invalidAdjustment()

  const [rows] = await conn.query(
    `SELECT r.id,r.request_no,r.sale_order_id,r.warehouse_task_id,r.warehouse_id,
            wt.warehouse_id AS task_warehouse_id,s.warehouse_id AS head_warehouse_id,i.warehouse_id AS item_warehouse_id
       FROM sale_order_adjustment_requests r
       JOIN warehouse_tasks wt ON wt.id=r.warehouse_task_id AND wt.sale_order_id=r.sale_order_id
       JOIN sale_orders s ON s.id=r.sale_order_id
       LEFT JOIN sale_order_items i ON i.order_id=s.id
      WHERE r.id=?`, [requestId],
  )
  if (!rows.length) throw invalidAdjustment()
  if (create || data.warehouseId != null) assertInScope(scope, adjustmentId(data.warehouseId), '原改单申请')
  for (const row of rows) {
    if (adjustmentId(row.id) !== requestId || adjustmentId(row.warehouse_task_id) !== adjustmentId(data.warehouseTaskId)
      || (data.requestNo != null && row.request_no !== data.requestNo)
      || ((match[1] !== 'cancel' || data.saleOrderId != null) && adjustmentId(row.sale_order_id) !== adjustmentId(data.saleOrderId))) throw invalidAdjustment()
    assertInScope(scope, adjustmentId(row.warehouse_id), '改单申请')
    assertInScope(scope, adjustmentId(row.task_warehouse_id), '原仓库任务')
    assertInScope(scope, adjustmentId(row.head_warehouse_id), '销售单')
    assertInScope(scope, adjustmentId(row.item_warehouse_id ?? row.head_warehouse_id), '销售单')
  }
}
async function assertReceiptScope(conn,receipt,scope,context={}) {
  if (/^sale\.adjustment-request\.(create|confirm|cancel)(?:[.:]|$)/.test(context.matchedAction ?? '')) {
    return assertAdjustmentRequestScope(conn, receipt, scope, context.matchedAction)
  }
  const create=createName(context.requestedAction)||createName(context.matchedAction)
  if(create&&receipt.status!=='success')return
  if(create){
    if(!createAction(context.requestedAction)||!createAction(context.matchedAction)||(context.requestedAction!=='sale.create'&&context.requestedAction!==context.matchedAction))invalidCreate()
    if(receipt.resourceType!=='sale_order'||!Number.isSafeInteger(receipt.resourceId)||receipt.resourceId<=0||receipt.data?.id!==receipt.resourceId)invalidCreate()
  }
  if(!receipt.resourceId)return
  let rows=[]
  if(receipt.resourceType==='sale_order'){
    ;[rows]=await conn.query('SELECT s.id,s.commercial_model,s.warehouse_id AS head_warehouse_id,i.warehouse_id FROM sale_orders s LEFT JOIN sale_order_items i ON i.order_id=s.id WHERE s.id=?',[receipt.resourceId])
  }else if(receipt.resourceType==='sale_return'){
    ;[rows]=await conn.query('SELECT s.commercial_model,r.warehouse_id,s.warehouse_id AS head_warehouse_id FROM sale_returns r JOIN sale_orders s ON s.id=r.sale_order_id WHERE r.id=?',[receipt.resourceId])
  }else if(receipt.resourceType==='warehouse_task'){
    ;[rows]=await conn.query('SELECT s.commercial_model,t.task_type,t.warehouse_id,s.warehouse_id AS head_warehouse_id FROM warehouse_tasks t JOIN sale_orders s ON s.id=t.sale_order_id WHERE t.id=?',[receipt.resourceId])
  }else if(receipt.resourceType==='return_task'){
    ;[rows]=await conn.query('SELECT s.commercial_model,t.warehouse_id,s.warehouse_id AS head_warehouse_id FROM return_tasks t JOIN sale_returns r ON r.id=t.return_id AND t.return_type=\'sale\' JOIN sale_orders s ON s.id=r.sale_order_id WHERE t.id=?',[receipt.resourceId])
  }
  if(create){
    if(!rows.length||rows.some(r=>Number(r.id)!==receipt.resourceId))invalidCreate()
    for(const r of rows)if(r.commercial_model!=='kit-v1'){
      assertInScope(scope,r.head_warehouse_id,'销售创建回执')
      assertInScope(scope,r.warehouse_id??r.head_warehouse_id,'销售创建回执')
    }
  }
  const isReturnAction = action => action === 'scan-log.cancel-return' || action === `scan-log.cancel-return.${Number(receipt.resourceId)}`
  const taskReturnReceipt = receipt.resourceType === 'warehouse_task' && isReturnAction(context.matchedAction) && isReturnAction(context.requestedAction)
  for(const r of rows)if(r.commercial_model==='kit-v1'){
    if(!taskReturnReceipt || r.task_type!=='sale_out')assertInScope(scope,r.head_warehouse_id,'套单操作回执')
    assertInScope(scope,r.warehouse_id ?? r.head_warehouse_id,'套单操作回执')
  }
  if(receipt.status==='success' && receipt.resourceType==='sale_order'
    && context.matchedAction===`sale.reserve.${receipt.resourceId}` && receipt.data?.releaseEventId != null){
    const {assertReserveEvent}=require('./sale.ordinary-receipt')
    await assertReserveEvent(conn,receipt,scope)
  }
}
module.exports={assertReceiptScope}
