/**
 * 打印模板字段单一事实源。
 *
 * 收敛散落在 editor.tsx / labelZplDefaults.ts 里的字段元数据：
 *   - 编辑器「字段面板」可拖拽字段
 *   - 编辑器预览示例数据
 *   - 新建标签模板的默认画布元素
 *   - 单据明细表格的列选项
 *
 * 新增变量需同步后端共享取值与本文件，字段面板、示例值和真实打印保持一致。
 * 标签取值来源：backend/src/modules/print-jobs/labelVariables.js。
 */

import { PRINT_DEFAULTS } from '@/generated/printDefaults'
import type { TemplateElement, TemplateType } from '@/types/print-template'

/** 可拖拽字段定义：编辑器字段面板 + 拖入画布时的默认尺寸（图标由编辑器按 type 映射） */
export interface PrintFieldDef {
  key: string
  label: string
  type: 'text' | 'table' | 'divider' | 'title' | 'barcode' | 'image'
  defaultW?: number // mm
  defaultH?: number // mm
  defaultColumns?: string[]
}

/** 单据类字段（type 1–3）——标题 / 分隔线 / 文本字段 / 明细表格 */
const DOC_FIELD_DEFS: PrintFieldDef[] = [
  // 标题 / 分隔
  { key: 'title', label: '大标题', type: 'title', defaultW: 160, defaultH: 10 },
  { key: 'divider', label: '分隔线', type: 'divider', defaultW: 160, defaultH: 4 },
  // 公司 Logo（image）：src 固定取自系统设置 → 品牌标识（字段键 companyLogo）
  { key: 'companyLogo', label: '公司 Logo', type: 'image', defaultW: 40, defaultH: 12 },
  { key: 'companyName', label: '本公司名称', type: 'text', defaultW: 98, defaultH: 10 },
  { key: 'companyContactLine', label: '本公司联系人及电话', type: 'text', defaultW: 98, defaultH: 7 },
  { key: 'companyAddress', label: '本公司地址', type: 'text', defaultW: 98, defaultH: 10 },
  // 文本字段
  { key: 'orderNo', label: '单据编号', type: 'text', defaultW: 80, defaultH: 7 },
  { key: 'customerName', label: '客户名称', type: 'text', defaultW: 80, defaultH: 7 },
  { key: 'supplierName', label: '供应商', type: 'text', defaultW: 80, defaultH: 7 },
  { key: 'returnParty', label: '往来单位', type: 'text', defaultW: 90, defaultH: 8 },
  { key: 'orderDate', label: '单据日期', type: 'text', defaultW: 60, defaultH: 7 },
  { key: 'expectedDate', label: '预计到货', type: 'text', defaultW: 70, defaultH: 7 },
  { key: 'warehouseName', label: '仓库', type: 'text', defaultW: 60, defaultH: 7 },
  { key: 'receiverName', label: '收货人', type: 'text', defaultW: 60, defaultH: 7 },
  { key: 'receiverPhone', label: '联系电话', type: 'text', defaultW: 70, defaultH: 7 },
  { key: 'receiverAddress', label: '收货地址', type: 'text', defaultW: 130, defaultH: 7 },
  { key: 'totalAmount', label: '金额合计', type: 'text', defaultW: 70, defaultH: 7 },
  { key: 'discountAmount', label: '折扣金额', type: 'text', defaultW: 83, defaultH: 8 },
  { key: 'netAmount', label: '订单金额', type: 'text', defaultW: 83, defaultH: 8 },
  { key: 'remark', label: '备注', type: 'text', defaultW: 130, defaultH: 12 },
  { key: 'operator', label: '经办人', type: 'text', defaultW: 50, defaultH: 7 },
  { key: 'printDate', label: '打印日期', type: 'text', defaultW: 60, defaultH: 7 },
  // 表格
  { key: 'itemsTable', label: '商品明细', type: 'table', defaultW: 170, defaultH: 50 },
]

/** 字段跟随业务单据。仓库、打印时间仍可手动放到内部自定义模板。 */
export function documentFieldDefs(type: TemplateType): PrintFieldDef[] {
  const fields = new Map(PRINT_DEFAULTS[type].map(el => [el.fieldKey, el]))
  return DOC_FIELD_DEFS.filter(field => fields.has(field.key) || field.key === 'printDate' || field.key === 'warehouseName')
    .map(field => {
      const el = fields.get(field.key)
      if (el?.type === 'table') return { ...field, defaultColumns: el.tableColumns }
      return el && field.type === 'text' ? { ...field, label: el.label } : field
    })
}

/** 各标签类型可拖拽字段（type 5–11），与后端 enqueue*LabelJob 提供变量一致 */
export const LABEL_FIELD_DEFS_BY_TYPE: Record<number, PrintFieldDef[]> = {
  5: [
    { key: 'rack_barcode', label: '货架条码', type: 'barcode', defaultW: 72, defaultH: 14 },
    { key: 'rack_code', label: '货架编码', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'zone', label: '库区', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'name', label: '名称', type: 'text', defaultW: 72, defaultH: 8 },
    { key: 'warehouse_name', label: '仓库名称', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'warehouse_code', label: '仓库编码', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'max_levels', label: '货架层数', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'max_positions', label: '每层位置数', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'remark', label: '备注', type: 'text', defaultW: 72, defaultH: 10 },
  ],
  6: [
    { key: 'container_code', label: '库存条码', type: 'barcode', defaultW: 72, defaultH: 14 },
    { key: 'product_name', label: '品名', type: 'text', defaultW: 72, defaultH: 10 },
    { key: 'qty', label: '数量', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'product_code', label: '商品编码', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'article_number', label: '供应商型号', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'spec', label: '型号', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'color', label: '颜色', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'unit', label: '单位', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'warehouse_name', label: '仓库名称', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'warehouse_code', label: '仓库编码', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'location_code', label: '库位编码', type: 'text', defaultW: 72, defaultH: 7 },
  ],
  7: [
    { key: 'box_code', label: '物流条码', type: 'barcode', defaultW: 72, defaultH: 12 },
    { key: 'task_no', label: '任务号', type: 'text', defaultW: 72, defaultH: 6 },
    { key: 'customer_name', label: '客户', type: 'text', defaultW: 40, defaultH: 6 },
    { key: 'carrier_name', label: '快递', type: 'text', defaultW: 32, defaultH: 6 },
    { key: 'freight_type_name', label: '运费方式', type: 'text', defaultW: 32, defaultH: 6 },
    { key: 'piece_count', label: '件数', type: 'text', defaultW: 32, defaultH: 6 },
    { key: 'summary', label: '行数/件数摘要', type: 'text', defaultW: 32, defaultH: 6 },
    { key: 'item_list', label: '装箱内容', type: 'text', defaultW: 72, defaultH: 12 },
    { key: 'sale_order_no', label: '销售单号', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'warehouse_name', label: '仓库名称', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'warehouse_code', label: '仓库编码', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'remark', label: '箱子备注', type: 'text', defaultW: 72, defaultH: 10 },
  ],
  8: [
    { key: 'product_code', label: '产品条码', type: 'barcode', defaultW: 72, defaultH: 14 },
    { key: 'product_name', label: '产品名称', type: 'text', defaultW: 72, defaultH: 10 },
    { key: 'spec', label: '型号', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'unit', label: '单位', type: 'text', defaultW: 24, defaultH: 6 },
    { key: 'price', label: '售价', type: 'text', defaultW: 40, defaultH: 6 },
    { key: 'article_number', label: '供应商型号', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'color', label: '颜色', type: 'text', defaultW: 72, defaultH: 7 },
  ],
  9: [
    { key: 'container_code', label: '散件盒条码', type: 'barcode', defaultW: 72, defaultH: 16 },
    { key: 'product_name', label: '品名', type: 'text', defaultW: 72, defaultH: 12 },
    { key: 'qty', label: '数量', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'product_code', label: '商品编码', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'article_number', label: '供应商型号', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'spec', label: '型号', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'color', label: '颜色', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'unit', label: '单位', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'warehouse_name', label: '仓库名称', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'warehouse_code', label: '仓库编码', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'location_code', label: '库位编码', type: 'text', defaultW: 72, defaultH: 7 },
  ],
  10: [
    { key: 'location_barcode', label: '库位条码', type: 'barcode', defaultW: 72, defaultH: 14 },
    { key: 'location_code', label: '库位编码', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'zone', label: '库区', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'name', label: '名称', type: 'text', defaultW: 72, defaultH: 8 },
    { key: 'warehouse_name', label: '仓库名称', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'warehouse_code', label: '仓库编码', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'aisle', label: '通道', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'rack', label: '货架号', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'level', label: '层', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'position', label: '位置', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'remark', label: '备注', type: 'text', defaultW: 72, defaultH: 10 },
  ],
  // 取货标签（批 B2 type 11）：条码即取货码自身；文字聚焦「本次取货多少、来自哪张单」
  11: [
    { key: 'container_code', label: '取货码（条码）', type: 'barcode', defaultW: 72, defaultH: 16 },
    { key: 'product_name', label: '品名', type: 'text', defaultW: 72, defaultH: 12 },
    { key: 'qty', label: '取货数量', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'sale_order_no', label: '销售单号', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'customer_name', label: '客户名称', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'product_code', label: '商品编码', type: 'text', defaultW: 72, defaultH: 7 },
    { key: 'unit', label: '单位', type: 'text', defaultW: 24, defaultH: 6 },
  ],
  12: [
    { key: 'bin_barcode', label: '分拣格条码', type: 'barcode', defaultW: 71, defaultH: 15 },
    { key: 'bin_code', label: '分拣格编号', type: 'text', defaultW: 69, defaultH: 10 },
    { key: 'warehouse_name', label: '仓库名称', type: 'text', defaultW: 52, defaultH: 7 },
    { key: 'warehouse_code', label: '仓库编码', type: 'text', defaultW: 52, defaultH: 7 },
    { key: 'capacity_line', label: '容量说明', type: 'text', defaultW: 36, defaultH: 7 },
    { key: 'capacity', label: '容量阈值', type: 'text', defaultW: 24, defaultH: 7 },
    { key: 'remark', label: '备注', type: 'text', defaultW: 69, defaultH: 8 },
  ],
}

/** 单据明细表格列选项（type 1–3），key 与后端商品行字段一致 */
interface TableColumnOption {
  key: string
  label: string
  align?: 'left' | 'center' | 'right'
}

export const TABLE_COLUMN_OPTIONS: TableColumnOption[] = [
  { key: 'articleNo', label: '供应商型号' },
  { key: 'code', label: '商品编码' },
  { key: 'name', label: '商品名称' },
  { key: 'spec', label: '型号' },
  { key: 'color', label: '颜色' },
  { key: 'unit', label: '单位' },
  { key: 'qty', label: '数量' },
  { key: 'price', label: '单价' },
  { key: 'amount', label: '金额' },
  { key: 'remark', label: '备注' },
]

/** 新建和还原使用与后端相同的出厂版本，调用方在编辑前复制。 */
export const DEFAULT_LABEL_ELEMENTS: Record<number, TemplateElement[]> = Object.fromEntries(
  Object.entries(PRINT_DEFAULTS).filter(([type]) => Number(type) >= 5),
)

/** 标签画布预览示例数据（与打印变量一致，字段面板收敛后自动跟随） */
export const LABEL_PREVIEW_SAMPLE: Record<number, Record<string, string>> = {
  5: { rack_barcode: 'H000001', rack_code: 'A-01-02', zone: 'A区', name: '主通道货架', warehouse_name: '主仓库', warehouse_code: 'WH001', max_levels: '5', max_positions: '10', remark: '主通道' },
  6: { container_code: 'I000123', product_name: '示例商品', qty: '12', product_code: 'SP0001', article_number: 'JH-1001', spec: '500g', color: '蓝色', unit: '件', warehouse_name: '主仓库', warehouse_code: 'WH001', location_code: 'A01-01-0101' },
  7: { box_code: 'L000001', task_no: 'WT202403010001', customer_name: '某某客户', carrier_name: '顺丰速运', freight_type_name: '寄付', piece_count: '3 件', summary: '2 行 / 3 件', item_list: '商品A×2, 商品B×1', sale_order_no: 'SO202609010001', warehouse_name: '主仓库', warehouse_code: 'WH001', remark: '轻拿轻放' },
  8: { product_code: 'SP0001', product_name: '示例 SKU', spec: '500g', unit: '件', price: '12.50', article_number: 'JH-1001', color: '蓝色' },
  9: { container_code: 'B000456', product_name: '零散商品', qty: '12', product_code: 'SP0001', article_number: 'JH-1001', spec: '500g', color: '蓝色', unit: '件', warehouse_name: '主仓库', warehouse_code: 'WH001', location_code: 'A01-01-0101' },
  10: { location_barcode: 'R000001', location_code: 'A01-01-0101', zone: 'A区', name: '主通道货架-1', warehouse_name: '主仓库', warehouse_code: 'WH001', aisle: '01', rack: '01', level: '1', position: '1', remark: '靠近入口' },
  11: { container_code: 'I000789', product_name: '零散商品', qty: '150', sale_order_no: 'SO202609010001', customer_name: '某某客户', product_code: 'SP0001', unit: '件' },
  12: { bin_barcode: 'A01', bin_code: 'A01', warehouse_name: '主仓库', warehouse_code: 'WH001', capacity: '20', capacity_line: '容量 20 件', remark: '打包台左侧' },
}

/** 仅供模板画布排版。公司、往来单位与收货资料不能带入业务单打印。 */
export const DOC_PREVIEW_PARTIES = {
  companyName: '极序五金供应链有限公司',
  companyContactLine: '林一舟　0571-0000 6128',
  companyAddress: '云州市澄江区云川路 18 号 3 幢',
  customerName: '青禾木作设计有限公司',
  supplierName: '栖川精密五金有限公司',
  warehouseName: '云州中心仓',
  salesperson: '林一舟',
  operator: '林一舟',
  receiverName: '陈思远',
  receiverPhone: '021-0000 3056',
  receiverAddress: '云州市青禾区木棉路 66 号 2 号楼一层收货区',
  remark: '按品类分箱，五金件单独包装。',
}

/** 没有可用单据时的排版样例（type 1–3）。 */
export const DOC_PREVIEW_SAMPLE: Record<string, string> = {
  title: '销售订单',
  orderNo: 'SL-DEMO-001',
  totalAmount: '¥1,488.40',
  discountAmount: '¥88.40',
  netAmount: '¥1,400.00',
}

/** 单据画布预览示例明细（与 TemplateRenderer.PrintItem 一致） */
export const DOC_PREVIEW_ITEMS = [
  { articleNo: 'JH-1001', code: 'P001', name: '隐藏式全盖缓冲铰链，快装型，左右通用（110° 开启）', spec: '杯径 35 mm', color: '镍色', unit: '只', qty: '24', price: '¥38.60', amount: '¥926.40', remark: '' },
  { articleNo: 'JH-1002', code: 'P002', name: '拉手', spec: '孔距 192 mm', color: '哑光黑', unit: '只', qty: '12', price: '¥19.90', amount: '¥238.80', remark: '' },
  { articleNo: 'JH-1003', code: 'P003', name: '层板托', spec: 'Φ5 mm', color: '镍色', unit: '件', qty: '48', price: '¥1.50', amount: '¥72.00', remark: '' },
  { articleNo: 'JH-1004', code: 'P004', name: '反弹器', spec: '短款 15 mm', color: '石墨灰', unit: '支', qty: '20', price: '¥8.40', amount: '¥168.00', remark: '' },
  { articleNo: 'JH-1005', code: 'P005', name: '铰链底座', spec: '32 mm · 快装', color: '镍色', unit: '个', qty: '32', price: '¥2.60', amount: '¥83.20', remark: '' },
]
