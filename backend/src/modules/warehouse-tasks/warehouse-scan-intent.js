'use strict'

const { hasTooManyDecimals } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')

// 与实际写入的语义保持一致。分箱顺序、取货标签、显式数量和自动分配均不可互换。
// 老回执仅核对当时留下的事实。后续位置、余量和箱内现存商品不能证明原动作。
const code = value => String(value ?? '').trim().toUpperCase()
// 不替业务层放宽数量精度。只对已经满足精度的值去掉浮点计算尾差。
const quantity = value => value == null ? null : hasTooManyDecimals(value) ? Number(value) : roundQty(value)

function receiveIntent(productId, packages) {
  const quantities = packages.map(box => quantity(box.qty))
  return {
    body: { productId, quantities },
    async matchesLegacy(conn, row) {
      const boxes = row.responseData?.containers
      if (!Array.isArray(boxes) || !boxes.length || boxes.length !== quantities.length
        || !boxes.every((box, i) => box && quantity(box.qty) === quantities[i] && box.containerId && box.containerCode)) return false
      const ids = boxes.map(box => Number(box.containerId))
      if (new Set(ids).size !== ids.length) return false
      const [sources] = await conn.query(
        'SELECT id, barcode FROM inventory_containers WHERE id IN (?) AND inbound_task_id=? AND product_id=?',
        [ids, row.resource_id, productId],
      )
      const originals = new Map(sources.map(source => [Number(source.id), source.barcode]))
      return boxes.every(box => originals.get(Number(box.containerId)) === box.containerCode)
    },
  }
}

function putawayIntent({ containerId, locationId, deviatedFromSuggestion, suggestedLocationCode }) {
  const deviation = deviatedFromSuggestion ? code(suggestedLocationCode) : null
  return {
    body: { containerId, locationId, deviation },
    async matchesLegacy(conn, row) {
      const { barcode, locationCode } = row.responseData || {}
      if (!barcode || !locationCode) return false
      const [events] = await conn.query(
        `SELECT payload_json FROM inbound_task_events
          WHERE task_id=? AND event_type='putaway_recorded' AND created_by <=> ?
            AND JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.barcode'))=? LIMIT 2`,
        [row.resource_id, row.user_id, barcode],
      )
      if (events.length !== 1) return false
      let saved = events[0].payload_json
      if (typeof saved === 'string') {
        try { saved = JSON.parse(saved) } catch { return false }
      }
      return Number(saved?.containerId) === Number(containerId) && Number(saved.locationId) === Number(locationId)
        && saved.barcode === barcode && saved.locationCode === locationCode
        && (saved.deviatedFromSuggestion ? code(saved.suggestedLocationCode) : null) === deviation
    },
  }
}

function pickIntent({ itemId, containerId, barcode, productId, qty, scanMode, locationCode }, purpose) {
  const body = { itemId, containerId, barcode, productId, qty: quantity(qty), scanMode, locationCode: locationCode || null }
  return {
    body,
    async matchesLegacy(conn, row) {
      const { id, picked } = row.responseData || {}
      if (!id || !barcode) return false
      // 改单归还会删除或改小原扫码行。不能把修改后的数量误认成当初实际拣货数量。
      const [[scan]] = await conn.query(
        `SELECT s.container_id, s.source_container_id, s.barcode, s.qty, s.scan_mode, s.location_code
           FROM scan_logs s
          WHERE s.id=? AND s.task_id=? AND s.operator_id <=> ? AND s.scan_purpose=? AND s.item_id=? AND s.product_id=?
            AND NOT EXISTS (
              SELECT 1 FROM sale_order_adjustments a
                JOIN sale_order_adjustment_items i ON i.adjustment_id=a.id
                JOIN sale_order_adjustment_container_returns r ON r.adjustment_item_id=i.id
               WHERE a.warehouse_task_id=s.task_id AND r.status=2
                 AND COALESCE(r.original_container_id,r.source_container_id)=s.container_id)`,
        [id, row.resource_id, row.user_id, purpose, itemId, productId],
      )
      if (!scan || Number(scan.qty) !== body.qty || scan.scan_mode !== scanMode
        || (scan.location_code || null) !== body.locationCode) return false
      if (picked) {
        return Number(picked.source_container_id) === Number(containerId) && picked.source_barcode === barcode
          && Number(scan.source_container_id) === Number(containerId) && Number(picked.container_id) === Number(scan.container_id)
          && picked.barcode === scan.barcode && Number(picked.qty) === body.qty
      }
      return scan.source_container_id == null && Number(scan.container_id) === Number(containerId) && scan.barcode === barcode
    },
  }
}

function checkIntent(barcode, purpose) {
  const body = { barcode: code(barcode) }
  return {
    body,
    async matchesLegacy(conn, row) {
      const { id, itemId, qty } = row.responseData || {}
      if (!id || !itemId || !body.barcode) return false
      const [[scan]] = await conn.query(
        `SELECT barcode, qty FROM scan_logs
          WHERE id=? AND task_id=? AND operator_id <=> ? AND scan_purpose=? AND item_id=?`,
        [id, row.resource_id, row.user_id, purpose, itemId],
      )
      return Boolean(scan) && code(scan.barcode) === body.barcode && Number(scan.qty) === Number(qty)
    },
  }
}

function addItemIntent({ labelBarcode, productCode, qty }) {
  const body = { labelBarcode: code(labelBarcode), productCode: code(productCode), qty: quantity(qty) }
  return {
    body,
    matchesLegacy(_conn, row) {
      const data = row.responseData
      if (!data || body.qty == null || Number(data.addedQty) !== body.qty) return false
      return body.labelBarcode ? code(data.labelBarcode) === body.labelBarcode
        : !data.labelBarcode && Boolean(body.productCode) && code(data.productCode) === body.productCode
    },
  }
}

// 旧移出回执只记录剩余量，无法还原移出量。允许 GET 原结果，但不能用新正文补绑。
function removeItemIntent({ itemId, qty }) {
  return { body: { itemId, qty: quantity(qty) } }
}

// 取消归还按写入时的精确条码匹配。旧扫码只记库位编码，不能用当前容器的位置反推。
function cancelReturnIntent({ containerId, barcode, locationId }, warehouseId, purpose) {
  return {
    body: { containerId, barcode, locationId },
    async matchesLegacy(conn, row) {
      const scanId = row.responseData?.id
      if (!scanId || !barcode) return false
      const [[scan]] = await conn.query(
        `SELECT s.barcode, s.location_code, l.code
           FROM scan_logs s
           JOIN warehouse_locations l ON l.id=? AND l.warehouse_id=? AND l.updated_at < s.scanned_at
          WHERE s.id=? AND s.task_id=? AND s.operator_id <=> ? AND s.scan_purpose=? AND s.container_id=?`,
        [locationId, warehouseId, scanId, row.resource_id, row.user_id, purpose, containerId],
      )
      return scan?.barcode === barcode && Boolean(scan.location_code) && scan.location_code === scan.code
    },
  }
}

function cancelBoxIntent({ packageId, barcode }) {
  return {
    body: { packageId, barcode },
    async matchesLegacy(conn, row) {
      if (!barcode || Number(row.responseData?.id) !== packageId) return false
      const [[box]] = await conn.query(
        'SELECT barcode FROM packages WHERE id=? AND warehouse_task_id=?',
        [packageId, row.resource_id],
      )
      return box?.barcode === barcode
    },
  }
}

module.exports = { receiveIntent, putawayIntent, pickIntent, checkIntent, addItemIntent, removeItemIntent, cancelReturnIntent, cancelBoxIntent }
