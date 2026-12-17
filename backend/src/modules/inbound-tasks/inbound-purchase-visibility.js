const { scopeFilter } = require('../../utils/warehouseScope')

// 混单标记是收货单自身的汇总。单一来源的单号必须属于已授权原单，旧数据可能只有单号。
const mixedLabel = '^[1-9][0-9]* 单混合$'
const mixed = new RegExp(mixedLabel)
const isMixed = task => task.purchaseOrderId == null && typeof task.purchaseOrderNo === 'string' && mixed.test(task.purchaseOrderNo)

// 固定收货表别名 t，在计数和分页前应用同一来源限制。供应商名称仍是作业快照，
// 按供应商 ID 筛选则依赖采购关联，不能通过隐藏或错接的明细命中。
function inboundPurchaseFilter({ keyword, supplierId, scopeWarehouseIds }) {
  const conds = [], params = []
  const scope = scopeFilter(scopeWarehouseIds, 'po.warehouse_id')
  if (keyword) {
    const like = `%${keyword}%`
    conds.push(`(t.task_no LIKE ? OR (t.purchase_order_no LIKE ? AND (
      (t.purchase_order_id IS NULL AND t.purchase_order_no REGEXP '${mixedLabel}')
      OR EXISTS (SELECT 1 FROM purchase_orders po WHERE po.order_no = t.purchase_order_no
        AND (t.purchase_order_id IS NULL OR t.purchase_order_id = po.id)${scope.sql}))))`)
    params.push(like, like, ...scope.params)
  }
  if (supplierId) {
    conds.push(`EXISTS (SELECT 1 FROM inbound_task_items iti
      JOIN purchase_orders po ON po.id = iti.purchase_order_id
      LEFT JOIN purchase_order_items poi ON poi.id = iti.purchase_item_id
        AND poi.order_id = po.id AND poi.product_id = iti.product_id
      WHERE iti.task_id = t.id AND po.supplier_id = ?
        AND (iti.purchase_order_no IS NULL OR iti.purchase_order_no = po.order_no)
        AND (iti.purchase_item_id IS NULL OR poi.id IS NOT NULL)${scope.sql})`)
    params.push(supplierId, ...scope.params)
  }
  return { conds, params }
}

const purchaseCancel = new Set(['cancelled_by_purchase', 'items_removed_by_purchase_cancel'])
function eventSource({ eventType, description, payload }) {
  const { purchaseOrderId, purchaseOrderNo } = payload || {}
  if (!purchaseCancel.has(eventType)) {
    return eventType === 'created' && (purchaseOrderId != null || purchaseOrderNo != null)
      ? { purchaseOrderId, purchaseOrderNo } : null
  }
  // 采购取消时原明细已被移出，不能借当前头或余下行证明历史关联。旧事件可能仅有系统生成的摘要。
  const describedNo = /^因采购单 (\S+) 已取消，/.exec(description)?.[1]
  if (description && (!describedNo || (purchaseOrderNo != null && describedNo !== purchaseOrderNo))) return {}
  return { purchaseOrderId, purchaseOrderNo: purchaseOrderNo ?? describedNo }
}

function sourceId(id) {
  return ['number', 'string'].includes(typeof id) && /^[1-9]\d*$/.test(String(id)) && Number.isSafeInteger(Number(id)) ? Number(id) : null
}

// tasks 和 events 已格式化，items 是详情关联查询的原始行。每页或每单只补查一次；
// 旧单含已软删的来源，仍按原仓辨认历史。这里仅用于展示，不替代写入时的可用性校验。
async function filterInboundPurchaseRefs(conn, scopeWarehouseIds, { tasks = [], items = [], events = [] }) {
  const eventRefs = events.map(eventSource)
  const itemRefs = items.map(i => ({ purchaseOrderId: i.purchase_order_id, purchaseOrderNo: i.purchase_order_no }))
  const ids = new Set(), numbers = new Set()
  for (const ref of [...tasks, ...itemRefs, ...eventRefs]) {
    if (!ref || isMixed(ref)) continue
    const id = sourceId(ref.purchaseOrderId)
    if (id) ids.add(id)
    else if (typeof ref.purchaseOrderNo === 'string' && ref.purchaseOrderNo) numbers.add(ref.purchaseOrderNo)
  }
  const where = [], params = []
  if (ids.size) { where.push('po.id IN (?)'); params.push([...ids]) }
  if (numbers.size) { where.push('po.order_no IN (?)'); params.push([...numbers]) }
  const byId = new Map(), byNo = new Set()
  if (where.length) {
    const scope = scopeFilter(scopeWarehouseIds, 'po.warehouse_id')
    const [orders] = await conn.query(
      `SELECT po.id, po.order_no FROM purchase_orders po WHERE (${where.join(' OR ')})${scope.sql}`,
      [...params, ...scope.params],
    )
    for (const row of orders) {
      byId.set(Number(row.id), row.order_no)
      byNo.add(row.order_no)
    }
  }
  function visible({ purchaseOrderId, purchaseOrderNo }) {
    if (purchaseOrderId == null) return purchaseOrderNo != null && byNo.has(purchaseOrderNo)
    const id = sourceId(purchaseOrderId)
    return byId.has(id) && (purchaseOrderNo == null || byId.get(id) === purchaseOrderNo)
  }
  return {
    tasks: tasks.map(t => isMixed(t) || visible(t) ? t : { ...t, purchaseOrderId: null, purchaseOrderNo: null }),
    items: items.map((i, index) => {
      // 详情的关联查询已匹配商品，还需证明采购行属于该单。旧手工行允许没有采购行 ID。
      const ownsLine = i.purchase_item_id == null || sourceId(i.purchase_order_id) === Number(i.linked_order_id)
      if (ownsLine && visible(itemRefs[index])) return i
      return { ...i, purchase_order_id: null, purchase_order_no: null, purchase_item_id: null, unit_price: null, purchase_item_remark: null }
    }),
    events: events.map((event, index) => {
      const ref = eventRefs[index]
      if (!ref || visible(ref)) return event
      return { ...event, description: purchaseCancel.has(event.eventType) ? null : event.description, payload: null }
    }),
  }
}

module.exports = { inboundPurchaseFilter, filterInboundPurchaseRefs }
