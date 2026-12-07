'use strict'

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')
const { lockStatusRow } = require('../../utils/statusTransition')
const { SALE_STATUS } = require('../../constants/saleOrderStatus')
const { beginOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { normalizeProduct } = require('../logistics/shipping-products')
const { isDirect, WB_STATUS, json, addressParts } = require('../logistics/logistics.direct')
const { appendSaleEvent } = require('./sale.events')
const { saleOperationAction } = require('./sale.contracts')
const { captureSaleSnapshot, appendChangeAudit, assertChangeRequest, bindChangeRequest, normalizeReason } = require('../document-activity/document-change-audit')

const ALLOWED_STATUSES = [
  SALE_STATUS.DRAFT,
  SALE_STATUS.RESERVED,
  SALE_STATUS.PICKING,
  SALE_STATUS.PARTIAL_RESERVED,
]

/**
 * 独立修改销售单未出库阶段的收货与物流信息（不改动客户、仓库、商品明细、单价与金额）。
 *
 * 运单保护：
 * - 若关联存在已提交快递平台的直连运单（direct_request 非空或 status IN (3,6)），拒绝修改并提示先在物流管理页作废原运单；
 * - 若仅存在尚未提交平台的运单（status IN (1,4) 且 direct_request 为空），同事务同步刷新运单快照（若切换为非直连则作废原未提交直连运单）。
 */
async function updateDeliveryInfo(id, input) {
  const {
    carrierId,
    shippingProduct,
    freightType,
    receiverName,
    receiverPhone,
    receiverAddress,
    changeReason,
    operator = null,
    requestKey = null,
    scopeWarehouseIds = null,
  } = input || {}

  const normalizedReason = normalizeReason(changeReason)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, {
      table: 'sale_orders',
      id,
      columns: 'id, order_no, status, warehouse_id, customer_id, carrier_id, carrier, freight_type, shipping_product, receiver_name, receiver_phone, receiver_address, remark, commercial_model, commercial_revision',
      entityName: '销售单',
    })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
    const [authRows] = await conn.query('SELECT warehouse_id FROM sale_order_items WHERE order_id = ?', [id])
    for (const r of authRows) assertInScope(scopeWarehouseIds, r.warehouse_id ?? orderRow.warehouse_id, '销售单')

    const action = saleOperationAction('delivery-info', id)
    const intent = {
      carrierId: carrierId !== undefined ? carrierId : orderRow.carrier_id,
      shippingProduct: shippingProduct !== undefined ? shippingProduct : orderRow.shipping_product,
      freightType: freightType !== undefined ? freightType : orderRow.freight_type,
      receiverName: receiverName !== undefined ? receiverName : orderRow.receiver_name,
      receiverPhone: receiverPhone !== undefined ? receiverPhone : orderRow.receiver_phone,
      receiverAddress: receiverAddress !== undefined ? receiverAddress : orderRow.receiver_address,
      changeReason: normalizedReason,
    }
    const requestFingerprint = await assertChangeRequest(conn, {
      requestKey,
      action,
      userId: operator?.userId,
      payload: intent,
    })
    const requestState = await beginOperationRequest(conn, {
      requestKey,
      action,
      userId: operator?.userId ?? null,
    })
    await bindChangeRequest(conn, requestState, requestFingerprint)
    if (requestState.replay) {
      if (operator) operator.changeAuditHandled = true
      await conn.rollback()
      return requestState.responseData
    }

    if (!ALLOWED_STATUSES.includes(Number(orderRow.status))) {
      throw new AppError('已出库或已取消的销售单不能修改收货与物流信息', 400, 'SALE_DELIVERY_INFO_TERMINAL')
    }

    const before = await captureSaleSnapshot(conn, id, orderRow)

    const nextCarrierId = carrierId !== undefined ? (carrierId == null ? null : Number(carrierId)) : (orderRow.carrier_id != null ? Number(orderRow.carrier_id) : null)
    let nextCarrierName = orderRow.carrier || null
    let nextPlatformCode = null
    let nextPlatformCarrier = null
    let nextDeliveryType = ''
    let nextShippingProduct = shippingProduct !== undefined ? (shippingProduct || null) : (orderRow.shipping_product || null)

    if (nextCarrierId != null) {
      const [[carrierRow]] = await conn.query(
        'SELECT id, name, is_active, platform_code, platform_carrier, shipping_product, shipping_delivery_type FROM carriers WHERE id = ? AND deleted_at IS NULL',
        [nextCarrierId],
      )
      if (!carrierRow) throw new AppError('承运商不存在', 404)
      if (!carrierRow.is_active) throw new AppError(`承运商「${carrierRow.name}」已停用，无法保存`, 400)
      nextCarrierName = carrierRow.name
      nextPlatformCode = carrierRow.platform_code || null
      nextPlatformCarrier = carrierRow.platform_carrier || null
      nextDeliveryType = carrierRow.shipping_delivery_type || ''
      nextShippingProduct = normalizeProduct(carrierRow.platform_code, nextShippingProduct || carrierRow.shipping_product)
    } else {
      nextCarrierName = null
      nextShippingProduct = null
    }

    const nextFreightType = freightType !== undefined
      ? (freightType == null ? null : Number(freightType))
      : (orderRow.freight_type != null ? Number(orderRow.freight_type) : null)
    const nextReceiverName = receiverName !== undefined ? (String(receiverName).trim() || null) : (orderRow.receiver_name || null)
    const nextReceiverPhone = receiverPhone !== undefined ? (String(receiverPhone).trim() || null) : (orderRow.receiver_phone || null)
    const nextReceiverAddress = receiverAddress !== undefined ? (String(receiverAddress).trim() || null) : (orderRow.receiver_address || null)

    // 同步检查并刷新关联未作废运单（锁序：sale_orders -> logistics_waybills）
    const [waybills] = await conn.query(
      `SELECT id, waybill_no, platform_code, status, direct_request, shipment_json
         FROM logistics_waybills
        WHERE sale_order_id = ? AND status <> ?
        ORDER BY id ASC FOR UPDATE`,
      [id, WB_STATUS.VOID],
    )
    let syncedWaybillCount = 0
    let voidedWaybillCount = 0
    for (const wb of waybills) {
      const wbStatus = Number(wb.status)
      const submittedDirect = isDirect(wb.platform_code) && (Boolean(wb.direct_request) || [WB_STATUS.FETCHED, WB_STATUS.UNKNOWN].includes(wbStatus))
      if (submittedDirect || wbStatus === WB_STATUS.FETCHING) {
        throw new AppError(
          `运单 ${wb.waybill_no} 已提交快递平台或正在取号中，请先在物流管理页作废原运单后再修改收货与物流信息`,
          409,
          'DELIVERY_INFO_WAYBILL_SUBMITTED',
        )
      }
      if (isDirect(wb.platform_code) && !isDirect(nextPlatformCode)) {
        await conn.query(
          `UPDATE logistics_waybills
              SET status = ?, error_message = ?
            WHERE id = ?`,
          [WB_STATUS.VOID, '销售单更换为非直连承运商，原未提交直连运单自动作废', wb.id],
        )
        voidedWaybillCount += 1
        continue
      }
      const oldShipment = json(wb.shipment_json, null)
      const nextShipmentJson = oldShipment
        ? JSON.stringify({
            ...oldShipment,
            receiver: {
              name: nextReceiverName || '',
              phone: nextReceiverPhone || '',
              ...addressParts(nextReceiverAddress),
            },
            productCode: nextShippingProduct || oldShipment.productCode || '',
            deliveryType: nextDeliveryType || oldShipment.deliveryType || '',
          })
        : null
      await conn.query(
        `UPDATE logistics_waybills
            SET carrier_id = ?, carrier_name = ?, platform_code = ?, platform_carrier = ?,
                freight_type = ?, receiver_name = ?, receiver_phone = ?, receiver_address = ?,
                shipment_json = COALESCE(?, shipment_json)
          WHERE id = ?`,
        [
          nextCarrierId, nextCarrierName, nextPlatformCode, nextPlatformCarrier,
          nextFreightType, nextReceiverName, nextReceiverPhone, nextReceiverAddress,
          nextShipmentJson, wb.id,
        ],
      )
      syncedWaybillCount += 1
    }

    await conn.query(
      `UPDATE sale_orders
          SET carrier_id = ?, carrier = ?, shipping_product = ?, freight_type = ?,
              receiver_name = ?, receiver_phone = ?, receiver_address = ?
        WHERE id = ?`,
      [
        nextCarrierId, nextCarrierName, nextShippingProduct, nextFreightType,
        nextReceiverName, nextReceiverPhone, nextReceiverAddress, id,
      ],
    )

    const summaryParts = []
    if (String(orderRow.carrier || '') !== String(nextCarrierName || '')) summaryParts.push(`承运商：${orderRow.carrier || '无'} → ${nextCarrierName || '无'}`)
    if (String(orderRow.receiver_name || '') !== String(nextReceiverName || '')) summaryParts.push(`收货人：${orderRow.receiver_name || '无'} → ${nextReceiverName || '无'}`)
    if (String(orderRow.receiver_phone || '') !== String(nextReceiverPhone || '')) summaryParts.push(`电话：${orderRow.receiver_phone || '无'} → ${nextReceiverPhone || '无'}`)
    if (String(orderRow.receiver_address || '') !== String(nextReceiverAddress || '')) summaryParts.push('收货地址已更新')
    if (Number(orderRow.freight_type || 0) !== Number(nextFreightType || 0)) summaryParts.push('运费方式已更新')
    if (syncedWaybillCount > 0) summaryParts.push(`同步刷新 ${syncedWaybillCount} 条未提交运单`)
    if (voidedWaybillCount > 0) summaryParts.push(`自动作废 ${voidedWaybillCount} 条未提交直连运单`)

    const saleEventId = await appendSaleEvent(
      conn,
      id,
      'delivery_info_updated',
      '修改收货与物流信息',
      summaryParts.length ? summaryParts.join('；') : '收货与物流信息已核对保存',
      operator,
      {
        carrierId: nextCarrierId,
        carrier: nextCarrierName,
        shippingProduct: nextShippingProduct,
        freightType: nextFreightType,
        syncedWaybillCount,
        voidedWaybillCount,
      },
    )

    const after = await captureSaleSnapshot(conn, id)
    await appendChangeAudit(conn, {
      bizType: 'sale_order',
      bizId: id,
      bizNo: orderRow.order_no,
      actionType: 'update',
      operator,
      reason: normalizedReason || '修改收货与物流信息',
      beforeSnapshot: before,
      afterSnapshot: after,
      requestKey,
      operationRequestId: requestState.id || null,
      requestFingerprint,
      extraMeta: { phase: 'delivery_info_update', saleEventId, syncedWaybillCount, voidedWaybillCount },
    })
    if (operator) operator.changeAuditHandled = true

    const result = {
      id: Number(id),
      carrierId: nextCarrierId,
      carrier: nextCarrierName,
      shippingProduct: nextShippingProduct,
      freightType: nextFreightType,
      receiverName: nextReceiverName,
      receiverPhone: nextReceiverPhone,
      receiverAddress: nextReceiverAddress,
      syncedWaybillCount,
      voidedWaybillCount,
    }
    await completeOperationRequest(conn, requestState, {
      data: result,
      message: '收货与物流信息已更新',
      resourceType: 'sale_order',
      resourceId: id,
    })
    await conn.commit()
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  updateDeliveryInfo,
}
