import type { AssistantTask } from './types'
import { money } from '@/lib/format'

interface TableColumn {
  key: string
  label: string
  align?: 'left' | 'right'
}

interface TableBlock {
  title: string
  columns: TableColumn[]
  rows: Record<string, string | number>[]
}

function fmtMoney(v: unknown): string {
  const n = v == null ? null : Number(v)
  return money(n != null && Number.isFinite(n) ? n : 0)
}

function fmtNum(v: unknown): string {
  const n = Number(v ?? 0)
  if (!Number.isFinite(n)) return '0'
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, '')
}

function buildTableBlock(task: AssistantTask): TableBlock | null {
  const r = task.result
  if (!r || typeof r !== 'object') return null

  if (task.graph === 'Q-trade-stats') {
    const isPurchase = r.direction === 'purchase'
    const doneLabel = isPurchase ? '已收货' : '已出库'
    const partyLabel = isPurchase ? '供应商' : '客户'

    if (r.granularity === 'day' && Array.isArray(r.byDay) && r.byDay.length > 0) {
      return {
        title: `按天${isPurchase ? '采购' : '销售'}汇总（最近 ${Math.min(r.byDay.length, 10)} 天）`,
        columns: [
          { key: 'day', label: '日期' },
          { key: 'orderCount', label: '单数', align: 'right' },
          { key: 'totalQty', label: '数量', align: 'right' },
          { key: 'completedQty', label: doneLabel, align: 'right' },
          { key: 'totalAmount', label: '金额', align: 'right' },
        ],
        rows: (r.byDay as Record<string, unknown>[]).slice(0, 10).map(d => ({
          day: String(d.day ?? ''),
          orderCount: fmtNum(d.orderCount),
          totalQty: fmtNum(d.totalQty),
          completedQty: fmtNum(d.completedQty),
          totalAmount: fmtMoney(d.totalAmount),
        })),
      }
    }

    if (r.granularity === 'month' && Array.isArray(r.byMonth) && r.byMonth.length > 0) {
      return {
        title: `按月${isPurchase ? '采购' : '销售'}汇总（最近 ${Math.min(r.byMonth.length, 12)} 个月）`,
        columns: [
          { key: 'month', label: '月份' },
          { key: 'orderCount', label: '单数', align: 'right' },
          { key: 'totalQty', label: '数量', align: 'right' },
          { key: 'completedQty', label: doneLabel, align: 'right' },
          { key: 'totalAmount', label: '金额', align: 'right' },
        ],
        rows: (r.byMonth as Record<string, unknown>[]).slice(0, 12).map(m => ({
          month: String(m.month ?? ''),
          orderCount: fmtNum(m.orderCount),
          totalQty: fmtNum(m.totalQty),
          completedQty: fmtNum(m.completedQty),
          totalAmount: fmtMoney(m.totalAmount),
        })),
      }
    }

    if (Array.isArray(r.byParty) && r.byParty.length > 0) {
      return {
        title: `按${partyLabel}汇总（前 ${Math.min(r.byParty.length, 8)} 家）`,
        columns: [
          { key: 'partyName', label: partyLabel },
          { key: 'orderCount', label: '单数', align: 'right' },
          { key: 'totalQty', label: '数量', align: 'right' },
          { key: 'completedQty', label: doneLabel, align: 'right' },
          { key: 'totalAmount', label: '金额', align: 'right' },
        ],
        rows: (r.byParty as Record<string, unknown>[]).slice(0, 8).map(p => ({
          partyName: String(p.partyName || '未标注'),
          orderCount: fmtNum(p.orderCount),
          totalQty: fmtNum(p.totalQty),
          completedQty: fmtNum(p.completedQty),
          totalAmount: fmtMoney(p.totalAmount),
        })),
      }
    }

    if (Array.isArray(r.byProduct) && r.byProduct.length > 0) {
      return {
        title: `涉及商品汇总（前 ${Math.min(r.byProduct.length, 8)} 种）`,
        columns: [
          { key: 'productName', label: '商品名称' },
          { key: 'totalQty', label: '数量', align: 'right' },
          { key: 'completedQty', label: doneLabel, align: 'right' },
          { key: 'totalAmount', label: '金额', align: 'right' },
        ],
        rows: (r.byProduct as Record<string, unknown>[]).slice(0, 8).map(p => ({
          productName: String(p.productName || ''),
          totalQty: `${fmtNum(p.totalQty)}${p.unit ? ` ${p.unit}` : ''}`,
          completedQty: fmtNum(p.completedQty),
          totalAmount: fmtMoney(p.totalAmount),
        })),
      }
    }
  }

  if (task.graph === 'R-analytics') {
    if (r.kind === 'profit') {
      if (r.focus === 'slowMoving' && Array.isArray(r.slowMoving) && r.slowMoving.length > 0) {
        return {
          title: '滞销库存明细',
          columns: [
            { key: 'name', label: '商品' },
            { key: 'currentQty', label: '现存', align: 'right' },
            { key: 'outbound90d', label: '90天出库', align: 'right' },
            { key: 'stockValue', label: '占用金额', align: 'right' },
          ],
          rows: (r.slowMoving as Record<string, unknown>[]).slice(0, 8).map(item => ({
            name: String(item.name || ''),
            currentQty: `${fmtNum(item.currentQty)}${item.unit ? ` ${item.unit}` : ''}`,
            outbound90d: fmtNum(item.outbound90d),
            stockValue: fmtMoney(item.stockValue),
          })),
        }
      }
      if (Array.isArray(r.products) && r.products.length > 0) {
        return {
          title: '商品毛利排行',
          columns: [
            { key: 'name', label: '商品' },
            { key: 'totalQty', label: '销量', align: 'right' },
            { key: 'revenueAmount', label: '销售额', align: 'right' },
            { key: 'grossProfit', label: '毛利', align: 'right' },
            { key: 'marginRate', label: '毛利率', align: 'right' },
          ],
          rows: (r.products as Record<string, unknown>[]).slice(0, 8).map(item => ({
            name: String(item.name || ''),
            totalQty: `${fmtNum(item.totalQty)}${item.unit ? ` ${item.unit}` : ''}`,
            revenueAmount: fmtMoney(item.revenueAmount),
            grossProfit: fmtMoney(item.grossProfit),
            marginRate: `${Number(item.marginRate || 0).toFixed(1)}%`,
          })),
        }
      }
    }

    if (r.kind === 'aging') {
      const usePayable = r.side === 'payable' || (!Array.isArray(r.receivableTop) || r.receivableTop.length === 0)
      const list = (usePayable ? r.payableTop : r.receivableTop) as Record<string, unknown>[] | undefined
      if (Array.isArray(list) && list.length > 0) {
        return {
          title: usePayable ? '应付重点供应商' : '应收重点客户',
          columns: [
            { key: 'partyName', label: usePayable ? '供应商' : '客户' },
            { key: 'amount', label: '未结金额', align: 'right' },
            { key: 'overdueAmount', label: '已逾期', align: 'right' },
            { key: 'maxOverdueDays', label: '最长逾期', align: 'right' },
          ],
          rows: list.slice(0, 8).map(item => ({
            partyName: String(item.partyName || '未标注'),
            amount: fmtMoney(item.amount),
            overdueAmount: Number(item.overdueAmount || 0) > 0 ? fmtMoney(item.overdueAmount) : '—',
            maxOverdueDays: Number(item.maxOverdueDays || 0) > 0 ? `${item.maxOverdueDays} 天` : '—',
          })),
        }
      }
    }

    if (r.kind === 'returns' && Array.isArray(r.rows) && r.rows.length > 0) {
      const isPurchase = r.returnType === 'purchase'
      return {
        title: isPurchase ? '采购退货单明细' : '销售退货单明细',
        columns: [
          { key: 'returnNo', label: '退货单号' },
          { key: 'partyName', label: isPurchase ? '供应商' : '客户' },
          { key: 'totalAmount', label: '金额', align: 'right' },
        ],
        rows: (r.rows as Record<string, unknown>[]).slice(0, 8).map(item => ({
          returnNo: String(item.returnNo || ''),
          partyName: String(item.partyName || '未标注'),
          totalAmount: fmtMoney(item.totalAmount),
        })),
      }
    }

    if (r.kind === 'inventory-logs' && Array.isArray(r.rows) && r.rows.length > 0) {
      return {
        title: '最近库存流水',
        columns: [
          { key: 'time', label: '时间' },
          { key: 'type', label: '类型' },
          { key: 'productName', label: '商品' },
          { key: 'warehouseName', label: '仓库' },
          { key: 'quantity', label: '数量', align: 'right' },
          { key: 'change', label: '结存变动', align: 'right' },
        ],
        rows: (r.rows as Record<string, unknown>[]).slice(0, 8).map(item => ({
          time: String(item.time || ''),
          type: String(item.type || ''),
          productName: String(item.productName || ''),
          warehouseName: String(item.warehouseName || ''),
          quantity: fmtNum(item.quantity),
          change: String(item.change || ''),
        })),
      }
    }

    if (r.kind === 'price-trend' && Array.isArray(r.rows) && r.rows.length > 0) {
      return {
        title: `采购进价月度趋势${r.productName ? ` · ${String(r.productName)}` : ''}`,
        columns: [
          { key: 'month', label: '月份' },
          { key: 'avgPrice', label: '采购均价', align: 'right' },
          { key: 'orderCount', label: '明细笔数', align: 'right' },
        ],
        rows: (r.rows as Record<string, unknown>[]).slice(0, 12).map(item => ({
          month: String(item.month || ''),
          avgPrice: fmtMoney(item.avgPrice),
          orderCount: fmtNum(item.orderCount),
        })),
      }
    }
  }

  if (task.graph === 'P-profile') {
    if (Array.isArray(r.topProducts) && r.topProducts.length > 0) {
      const isSupplier = r.entityType === 'supplier'
      return {
        title: `${isSupplier ? '常采商品' : '常购商品'}（前 ${Math.min(r.topProducts.length, 10)} 项）`,
        columns: [
          { key: 'productName', label: '商品名称' },
          { key: 'orderCount', label: '下单次数', align: 'right' },
          { key: 'totalQty', label: '累计数量', align: 'right' },
          { key: 'avgQty', label: '单次均量', align: 'right' },
          { key: 'lastPrice', label: '最近单价', align: 'right' },
          { key: 'lastOrderDate', label: '最近日期', align: 'right' },
        ],
        rows: (r.topProducts as Record<string, unknown>[]).slice(0, 10).map(p => {
          const avgQtyVal = p.avgQtyPerOrder ?? p.avgQty
          const lastPriceVal = p.lastUnitPrice ?? p.lastPrice
          return {
            productName: String(p.productName || ''),
            orderCount: `${fmtNum(p.orderCount)} 次`,
            totalQty: `${fmtNum(p.totalQty)}${p.unit ? ` ${String(p.unit)}` : ''}`,
            avgQty: `${fmtNum(avgQtyVal)}${p.unit ? ` ${String(p.unit)}` : ''}`,
            lastPrice: lastPriceVal != null && Number(lastPriceVal) > 0 ? fmtMoney(lastPriceVal) : '—',
            lastOrderDate: String(p.lastOrderDate || '—'),
          }
        }),
      }
    }
  }

  if (task.graph === 'A-inventory') {
    if (Array.isArray(r.warehouses) && r.warehouses.length > 1) {
      return {
        title: `分仓库存汇总${r.product ? ` · ${String(r.product)}` : ''}`,
        columns: [
          { key: 'warehouseName', label: '仓库' },
          { key: 'onHand', label: '现存', align: 'right' },
          { key: 'reserved', label: '预占', align: 'right' },
          { key: 'available', label: '可用', align: 'right' },
        ],
        rows: (r.warehouses as Record<string, unknown>[]).slice(0, 10).map(w => ({
          warehouseName: String(w.warehouseName || ''),
          onHand: fmtNum(w.onHand),
          reserved: w.reserved == null ? '—' : fmtNum(w.reserved),
          available: w.available == null ? '—' : fmtNum(w.available),
        })),
      }
    }
    if (Array.isArray(r.containers) && r.containers.length > 0) {
      return {
        title: `在库条码分布（共 ${r.containers.length} 个）`,
        columns: [
          { key: 'barcode', label: '库存条码' },
          { key: 'location', label: '库位' },
          { key: 'remainingQty', label: '剩余数量', align: 'right' },
        ],
        rows: (r.containers as Record<string, unknown>[]).slice(0, 8).map(c => ({
          barcode: String(c.barcode || ''),
          location: String(c.location || '未上架'),
          remainingQty: fmtNum(c.remainingQty),
        })),
      }
    }
  }

  return null
}

export default function ResultDataTable({ task }: { task: AssistantTask }) {
  const block = buildTableBlock(task)
  if (!block || !block.rows.length) return null

  return (
    <div className="xiaoman-data-table-wrap" role="region" aria-label={block.title}>
      <div className="xiaoman-data-table-title">{block.title}</div>
      <div className="xiaoman-data-table-scroll">
        <table className="xiaoman-data-table">
          <thead>
            <tr>
              {block.columns.map(col => (
                <th key={col.key} className={col.align === 'right' ? 'is-num' : undefined}>
                  {col.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, idx) => (
              <tr key={idx}>
                {block.columns.map(col => (
                  <td key={col.key} className={col.align === 'right' ? 'is-num' : undefined}>
                    {row[col.key]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
