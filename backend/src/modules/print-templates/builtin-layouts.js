'use strict'

// 出厂模板以毫米为单位。每次生成新对象，编辑器、数据库种子和无模板时的热敏标签共用同一套字段。
// 修改时同步生成前端副本，已发出的 SQL 快照只能另加条件式迁移。
const documentTitles = { 1: '销售订单', 2: '采购订单', 3: '退货单', 4: '仓库任务单' }
const labelTitles = { 5: '货架', 6: '库存', 7: '箱贴', 8: '商品', 9: '散件盒', 10: '库位', 11: '取货' }

function documentLayout(type) {
  const sale = type === 1
  const task = type === 4
  const tableY = sale ? 84 : 75
  const bottom = tableY + 60
  const field = (fieldKey, label, x, y, width, height, fontSize = 10, align = 'left', bold = false) => ({
    id: `doc${type}_${fieldKey}`, type: 'text', fieldKey, label, x, y, width, height, fontSize,
    fontWeight: bold ? 'bold' : 'normal', textAlign: align, border: false, printStyle: 'document',
  })
  const party = type === 2 ? ['supplierName', '供应商'] : type === 3 ? ['returnParty', '往来单位'] : ['customerName', '客户名称']
  const columns = task
    ? { '#': 10, code: 37, name: 97, unit: 14, qty: 24 }
    : { '#': 10, code: 26, name: 67, unit: 11, qty: 16, price: 25, amount: 27 }
  const inline = (...args) => ({ ...field(...args), labelStyle: 'inline' })
  const elements = sale ? [
    { ...field('title', documentTitles[type], 14, 0, 82, 13, 22, 'left', true), type: 'title' },
    inline('orderNo', '单据编号', 14, 13, 82, 8, 11, 'left', true),
    inline('orderDate', '单据日期', 14, 21, 82, 7, 10),
    inline('operator', '制单人', 14, 28, 82, 8, 10),
    { ...field('companyLogo', '公司 Logo', 154, 0, 42, 9, 10, 'right'), type: 'image' },
    { ...field('companyName', '本公司名称', 98, 10, 98, 9, 11, 'right', true), showLabel: false },
    { ...field('companyContactLine', '本公司联系人及电话', 98, 19, 98, 7, 9, 'right'), showLabel: false },
    { ...field('companyAddress', '本公司地址', 98, 26, 98, 10, 9, 'right'), showLabel: false },
    { ...field('divider', '分隔线', 14, 38, 182, 1), type: 'divider' },
    inline('customerName', '客户名称', 14, 43, 110, 10, 11.5, 'left', true),
    inline('warehouseName', '仓库', 129, 43, 67, 10),
    inline('receiverName', '收货人', 14, 53, 110, 8),
    inline('receiverPhone', '联系电话', 129, 53, 67, 8),
    inline('receiverAddress', '收货地址', 14, 61, 182, 10),
    inline('remark', '备注', 14, 71, 182, tableY - 71, 9.5),
  ] : [
    { ...field('title', documentTitles[type], 14, 3, 82, 14, 24, 'left', true), type: 'title' },
    field('orderNo', task ? '任务编号' : '单据编号', 14, 20, 82, 8, 11, 'left', true),
    field('orderDate', '单据日期', 14, 28, 82, 8, 10),
    { ...field('companyLogo', '公司 Logo', 118, 0, 78, 17, 10, 'right'), type: 'image' },
    { ...field('companyName', '本公司名称', 98, 17, 98, 10, 11, 'right', true), showLabel: false },
    { ...field('companyContactLine', '本公司联系人及电话', 98, 27, 98, 7, 9, 'right'), showLabel: false },
    { ...field('companyAddress', '本公司地址', 98, 34, 98, 10, 9, 'right'), showLabel: false },
    { ...field('divider', '分隔线', 14, 45, 182, 1), type: 'divider' },
    field(...party, 14, 50, 110, 13, 12, 'left', true),
    field('warehouseName', '仓库', 129, 50, 67, 13, 10, 'right'),
    field('operator', task ? '作业人' : '经办人', 129, 64, 67, 9, 10, 'right'),
  ]
  elements.push({
    ...field('itemsTable', '商品明细', 14, tableY, 182, 60, 9.5),
    type: 'table', tableColumns: Object.keys(columns).slice(1), tableColumnWidths: columns,
    nameAttrs: ['spec', 'color'], tableRowWrap: true, tableMinRowHeightMm: 8.5,
  })
  if (!sale) elements.push(field('remark', '备注', 14, bottom + 4, task ? 182 : 100, 20, 9.5))
  if (!task) elements.push(field('totalAmount', sale ? '商品金额' : type === 3 ? '退货金额' : '合计金额',
    121, bottom + 4, 75, sale ? 8 : 15, sale ? 10 : 15, 'right', !sale))
  if (sale) elements.push(
    field('discountAmount', '折扣金额', 121, bottom + 12, 75, 8, 10, 'right'),
    field('netAmount', '订单金额', 121, bottom + 22, 75, 14, 15, 'right', true),
  )
  const captions = { 2: ['采购', '复核', '供应商确认'], 3: ['经办', '复核', '对方确认'], 4: ['作业', '复核', '交接'] }
  captions[type]?.forEach((text, i) => elements.push({
    ...field(`signature${i + 1}`, text, 14 + i * 65, bottom + 30, 52, 13, 9),
    printStyle: 'signature',
  }))
  return { elements, margins: { top: 10, bottom: 14, left: 0, right: 0 } }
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
    // 品名独占通栏，型号与条码各有自己的空间。库存和取货还要留一行给商品编码。
    const withCode = type === 6 || type === 11
    elements.push(text('product_name', '品名', 3, 9, 69, withCode ? 14.8 : 16, 5.3, 'left', 'product'))
    if (withCode) {
      elements.push(
        text('qty', type === 11 ? '取货数量' : '数量', 20, 2, 43, 6.5, 5.2, 'right', 'headline'),
        text('unit', '单位', 64, 2, 8, 6.5, 3.4),
        text('product_code', '商品编码', 3, 24, 69, 3.8, 3.25),
      )
    }
    if (type === 11) {
      elements.push(text('sale_order_no', '销售单号', 3, 28, 69, 4, 3.1, 'left', 'detail', true))
    } else {
      // 散件盒反复周转，不固化余量。商品标签不自动暴露售价。
      if (type === 8) elements.push({ ...header('unit', '单位'), showLabel: true })
      if (type === 9) elements.push(header('product_code', '商品编码'))
      const top = type === 6 ? 28 : 25.5
      const height = 32 - top
      elements.push(
        text('spec', '型号', 3, top, 54, height, 3.25),
        text('color', '颜色', 58, top, 14, height, 3.25, 'right'),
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
