'use strict'

// 出厂模板以毫米为单位。每次生成新对象，编辑器、数据库种子和无模板时的热敏标签共用同一套字段。
// 修改时同步生成前端副本，已发出的 SQL 快照只能另加条件式迁移。
const documentTitles = { 1: '销售订单', 2: '采购订单', 3: '退货单', 4: '仓库任务单' }
const labelTitles = { 5: '货架', 6: '库存', 7: '箱贴', 8: '商品', 9: '散件盒', 10: '库位', 11: '取货' }

function documentLayout(type) {
  const sale = type === 1
  const task = type === 4
  const tableY = sale ? 74 : 52
  const bottom = tableY + 60
  const field = (fieldKey, label, x, y, width, height, fontSize = 10, align = 'left', bold = false) => ({
    id: `doc${type}_${fieldKey}`, type: 'text', fieldKey, label, x, y, width, height, fontSize,
    fontWeight: bold ? 'bold' : 'normal', textAlign: align, border: false, printStyle: 'document',
  })
  const party = type === 2 ? ['supplierName', '供应商'] : type === 3 ? ['returnParty', '往来单位'] : ['customerName', '客户']
  const columns = task
    ? { '#': 12, code: 43, name: 89, unit: 16, qty: 26 }
    : { '#': 12, code: 32, name: 55, unit: 13, qty: 17, price: 26, amount: 31 }
  const elements = [
    { ...field('title', documentTitles[type], 12, 8, 78, 12, 20, 'left', true), type: 'title' },
    field('orderNo', task ? '任务号' : '单号', 92, 8, 106, 12, 13, 'right', true),
    { ...field('divider', '分隔线', 12, 21, 186, 3), type: 'divider' },
    field(...party, 12, 26, 116, 12, 11, 'left', true),
    field('orderDate', '日期', 130, 26, 68, 12, 10, 'right'),
    field('warehouseName', '仓库', 12, 39, 116, 10),
    field('operator', task ? '作业人' : '经办人', 130, 39, 68, 10, 10, 'right'),
  ]
  if (sale) {
    elements.push(
      field('receiverName', '收货人', 12, 50, 98, 9),
      field('receiverPhone', '电话', 112, 50, 86, 9, 10, 'right'),
      field('receiverAddress', '收货地址', 12, 60, 186, 12),
    )
  }
  elements.push({
    ...field('itemsTable', '商品明细', 12, tableY, 186, 60, 9.5),
    type: 'table', tableColumns: Object.keys(columns).slice(1), tableColumnWidths: columns,
    nameAttrs: ['spec', 'color'], tableRowWrap: true, tableMinRowHeightMm: 9,
  })
  elements.push(field('remark', '备注', 12, bottom + 4, task ? 186 : 100, sale ? 31 : 19, 9.5))
  if (!task) elements.push(field('totalAmount', sale ? '商品金额' : type === 3 ? '退货金额' : '合计金额',
    116, bottom + 4, 82, sale ? 8 : 14, sale ? 10 : 14, 'right', !sale))
  if (sale) elements.push(
    field('discountAmount', '折扣金额', 116, bottom + 13, 82, 8, 10, 'right'),
    field('netAmount', '订单金额', 116, bottom + 22, 82, 13, 14, 'right', true),
  )
  const captions = { 1: ['制单', '复核', '客户确认'], 2: ['采购', '复核', '供应商确认'], 3: ['经办', '复核', '对方确认'], 4: ['作业', '复核', '交接'] }
  captions[type].forEach((text, i) => elements.push({
    ...field(`signature${i + 1}`, text, 12 + i * 65, bottom + (sale ? 42 : 30), 56, 11, 9),
    printStyle: 'signature',
  }))
  return { elements, margins: { top: 8, bottom: 8, left: 0, right: 0 } }
}

function labelLayout(type) {
  const title = labelTitles[type]
  const code = { 5: 'rack_barcode', 6: 'container_code', 7: 'box_code', 8: 'product_code',
    9: 'container_code', 10: 'location_barcode', 11: 'container_code' }[type]
  const text = (fieldKey, label, x, y, width, height, fontHeightMm, textAlign = 'left', printStyle = 'detail', showLabel = false) => ({
    id: `lb${type}_${fieldKey}`, type: 'text', fieldKey, label, x, y, width, height,
    fontSize: 10, fontHeightMm, fontWeight: 'normal', textAlign, border: false, printStyle, showLabel,
  })
  const elements = [{
    id: `lb${type}_bc`, type: 'barcode', fieldKey: code, label: type === 11 ? '取货码' : title + '条码',
    x: 2, y: 33, width: 71, height: 15, fontSize: 10, fontWeight: 'normal', textAlign: 'center',
    border: false, barcodeSymbology: 'code128', barcodeHRI: true,
  }]
  const header = (key, caption, size = 3.5) => text(key, caption, 20, 2, 52, 6.5, size, 'right')
  const lead = (key, caption, size = 5) => text(key, caption, 3, 10, 69, 10.5, size, 'left', 'headline')
  if (type === 5 || type === 10) {
    elements.push(
      type === 5 ? lead('rack_code', '货架编码', 8.5) : lead('location_code', '库位编码', 8),
      header('warehouse_name', '仓库'),
      text('zone', '库区', 3, 22, 22, 8.5, 3.8),
      text('name', '名称', 26, 22, 46, 8.5, 3.5, 'right'),
    )
  } else if (type === 7) {
    elements.push(
      lead('customer_name', '客户'), header('summary', '装箱汇总'),
      text('task_no', '任务号', 3, 21, 69, 5, 3.3),
      text('carrier_name', '承运商', 3, 26.5, 49, 4.5, 3.2),
      text('freight_type_name', '运费', 53, 26.5, 19, 4.5, 3.2, 'right'),
    )
  } else {
    elements.push(lead('product_name', '品名'))
    if (type === 6 || type === 11) {
      elements.push(
        text('qty', type === 11 ? '取货数量' : '数量', 20, 2, 43, 6.5, 5.2, 'right', 'headline'),
        text('unit', '单位', 64, 2, 8, 6.5, 3.4),
        text('product_code', '商品编码', 3, 21, 69, 5, 3.5),
      )
    }
    if (type === 11) {
      elements.push(text('sale_order_no', '销售单号', 3, 26.5, 69, 4.5, 3.2, 'left', 'detail', true))
    } else {
      // 散件盒反复周转，不固化余量。商品标签不自动暴露售价。
      if (type === 8) elements.push({ ...header('unit', '单位'), showLabel: true })
      if (type === 9) elements.push(header('product_code', '商品编码'))
      const top = type === 6 ? 26.5 : 22
      const height = type === 6 ? 4.5 : 8.5
      elements.push(
        text('spec', '型号', 3, top, 49, height, 3.4),
        text('color', '颜色', 53, top, 19, height, 3.4, 'right'),
      )
    }
  }
  elements.push({ ...text('labelTitle', title, 3, 2, 15.5, 6.5, 3.4, 'center', 'badge'), type: 'title' })
  return { elements, canvasWidthMm: 75, canvasHeightMm: 50, dpi: 203 }
}

function builtinLayout(type) {
  if (!Number.isInteger(type) || type < 1 || type > 11) throw new Error('未知打印模板类型')
  return type < 5 ? documentLayout(type) : labelLayout(type)
}

module.exports = { builtinLayout }
