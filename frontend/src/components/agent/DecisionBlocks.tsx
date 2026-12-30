import { Fragment, useId, useState, type ReactNode } from 'react'
import { ArrowDownLeft, ChevronDown, ChevronUp, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { qty } from '@/lib/format'
import { qtyStep } from '@/lib/qtyStep'
import type { AgentUiBlock, StockSnapshot } from './types'

type FillDraft = { onDraft?: (text: string) => void }
type Products = Extract<AgentUiBlock, { type: 'product_choices' }>
type Table = Extract<AgentUiBlock, { type: 'data_table' }>
type WarehouseRow = {
  warehouseId: number
  warehouseName: string
  onHand: number
  reservedQty: number
  available: number
  expectedQty: number
  atp: number
  pickableQty: number
}
type StockTable = Table & { stock: StockSnapshot; rows: WarehouseRow[] }

// 档案文本只用于展示，拼进下一轮的只有受限格式的货号。所有操作都先放入输入框。
const usableCode = (code?: string) => !!code && /^[A-Za-z0-9][A-Za-z0-9._/-]{1,63}$/.test(code)
const small = 'h-8 shrink-0 gap-1 px-2 text-xs'

export function ProductChoices({ block, onDraft }: FillDraft & { block: Products }) {
  const [expanded, setExpanded] = useState(false)
  const count = block.items.length
  return (
    <section aria-label="核对商品规格" className="overflow-hidden divide-y divide-border rounded-lg border border-border text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1 bg-muted/30 px-3 py-2 text-muted-foreground">
        <strong className="font-medium text-foreground">候选商品 · {count} 款</strong>
        <span>{block.truncated ? '仅显示部分，请核对完整货号' : '仅填入输入框，由你发送'}</span>
      </div>
      {block.items.slice(0, expanded ? count : 4).map((item, i) => (
        <div key={i} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <div className="min-w-0 flex-1 basis-32 space-y-1 break-words">
            <div className="font-medium text-foreground">{item.name} <span className="ml-1 text-primary">{item.spec}</span></div>
            <div className="text-muted-foreground">{[item.code, item.color, item.unit].filter(Boolean).join(' · ')}</div>
          </div>
          {usableCode(item.code) && (
            <Button type="button" size="sm" variant="subtle" className={small}
              disabled={!onDraft} aria-label={'填入询价 ' + item.code}
              onClick={() => onDraft?.('请查货号 ' + item.code + ' 的进价是多少？')}>
              <ArrowDownLeft aria-hidden="true" />填入询价
            </Button>
          )}
        </div>
      ))}
      {count > 4 && <div className="text-center">
        <Button type="button" size="sm" variant="link" className={small} aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : '另有 ' + (count - 4) + ' 款'}</Button>
      </div>}
    </section>
  )
}

const hundredths = (n: number) => Math.round(n * 100)
const valid = (n: unknown): n is number => typeof n === 'number' && n >= 0 &&
  Number.isSafeInteger(hundredths(n)) && hundredths(n) / 100 === n

function complete(block: Table): block is StockTable {
  const { stock, rows } = block
  if (!stock || !stock.unit || !stock.productName || !Number.isFinite(Date.parse(stock.asOf)) ||
      block.truncated || !rows.length || rows.length !== block.total || new Set(rows.map(w => w.warehouseId)).size !== rows.length) return false
  return rows.every(row => Number.isSafeInteger(row.warehouseId) && typeof row.warehouseName === 'string' &&
    [row.onHand, row.reservedQty, row.available, row.expectedQty, row.atp, row.pickableQty].every(valid)) &&
    (['available', 'expectedQty', 'atp'] as const).every(key => valid(stock[key]) &&
      rows.reduce((sum, w) => sum + hundredths(Number(w[key])), 0) === hundredths(stock[key]))
}

// 只比较同一仓库内的可用量，不推断跨仓调拨、交付日期或能否直接发货。
function advice(rows: WarehouseRow[], demand: number, unit: string) {
  const ready = rows.filter(w => hundredths(w.available) >= demand)
  if (ready.length) return ready.length === 1 ? ready[0].warehouseName + '现货可满足。' : ready.length + ' 个仓库的现货可单独满足。'
  const future = rows.filter(w => hundredths(w.atp) >= demand)
  if (future.length) {
    const who = future.length === 1 ? future[0].warehouseName : future.length + ' 个仓库'
    return '单仓现货不足。' + who + '需等到货，请先核对到货日期。'
  }
  const best = rows.reduce((prev, w) => w.atp > prev.atp ? w : prev)
  const short = qty((demand - hundredths(best.atp)) / 100) + ' ' + unit
  return '计入预计到货后，单仓至少仍缺 ' + short + '。请核对补货安排。'
}

function StockCard({ stock, rows, onDraft }: FillDraft & { stock: StockSnapshot; rows: WarehouseRow[] }) {
  const [input, setInput] = useState('')
  const [invalid, setInvalid] = useState<string | null>(null)
  const [detail, setDetail] = useState(false)
  const [all, setAll] = useState(false)
  const id = useId()
  const { unit, productCode, allowDecimalQty } = stock
  const scope = stock.warehouseId ? '仓库编号 ' + stock.warehouseId + ' 的库存' : '授权范围内的分仓库存'
  const requested = hundredths(Number(input))
  const error = invalid || (input && (requested <= 0 || !Number.isSafeInteger(requested)) ? '请输入大于 0 的有效数量' : null)
  const demand = !error && input ? requested : 0
  const visible = demand ? [...rows].sort((a, b) =>
    Number(b.available >= demand / 100) - Number(a.available >= demand / 100) ||
    Number(b.atp >= demand / 100) - Number(a.atp >= demand / 100) || b.atp - a.atp) : rows
  return (
    <section aria-label="分仓库存与缺口试算" className="space-y-2 rounded-lg border border-border bg-card px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <div className="min-w-0 break-words">
          <div className="font-medium text-foreground">{stock.productName} · {unit}
            <span className="ml-2 font-normal text-muted-foreground">{productCode}</span>
          </div>
          <p className="mt-0.5 text-muted-foreground">{formatDisplayDateTime(stock.asOf)} 北京时间 · {rows.length} 个仓库</p>
        </div>
        {usableCode(productCode) && <Button type="button" size="sm" className={small} variant="ghost" disabled={!onDraft}
          title="填入重新查询的消息，由你发送"
          onClick={() => onDraft?.('请按货号 ' + productCode + ' 重新核对' + scope + '，区分现货和预计到货。')}>
          <RefreshCw aria-hidden="true" />重新查询
        </Button>}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <label className="flex items-center gap-2 text-muted-foreground">
          需求量
          <Input quantity type="text" step={qtyStep(allowDecimalQty)} inputMode={allowDecimalQty ? 'decimal' : 'numeric'}
            value={input} onChange={e => setInput(e.target.value)} onQuantityError={setInvalid}
            aria-label="需求量" aria-invalid={!!error} aria-describedby={id} autoComplete="off"
            placeholder="试算缺口" className="h-8 w-24 px-2 py-1 text-xs tabular-nums md:text-xs" />
          {unit}
        </label>
        <Button type="button" variant="link" size="sm" className={small} aria-expanded={detail} onClick={() => setDetail(v => !v)}>
          实存与预占{detail ? <ChevronUp aria-hidden="true"/> : <ChevronDown aria-hidden="true"/>}
        </Button>
      </div>
      <div id={id} role="status" className={error ? 'text-destructive-ink' : demand ? 'font-medium text-foreground' : 'text-muted-foreground'}>
        {error || (demand ? advice(rows, demand, unit) : '按查询时数据逐仓试算，不占用库存。')}
      </div>
      <div className="max-w-full overflow-x-auto">
        <table className="w-full border-collapse text-right text-xs tabular-nums">
          <thead className="border-b border-border text-muted-foreground">
            <tr>{['仓库', '现货可用', '预计到货', '可承诺'].map(label => (
              <th key={label} scope="col" className="whitespace-nowrap px-1 py-1.5 font-medium first:pl-0 first:text-left last:pr-0">{label}</th>
            ))}</tr>
          </thead>
          <tbody>
            {visible.slice(0, all ? rows.length : 6).map(w => {
              const gap = demand - hundredths(w.available)
              return <Fragment key={w.warehouseId}>
                <tr className="border-b border-border/60 last:border-0">
                  <th scope="row" className="break-words py-2 pr-1 text-left font-medium">
                    {w.warehouseName}
                    {demand > 0 && <div className={gap > 0 ? 'font-normal text-warning-ink' : 'font-normal text-success-ink'}>
                      {gap > 0 ? '现货缺 ' + qty(gap / 100) : '现货够用'}
                    </div>}
                  </th>
                  <td className="px-1 font-medium">{qty(w.available)}</td>
                  <td className="px-1">{qty(w.expectedQty)}</td>
                  <td className="pl-1">{qty(w.atp)}</td>
                </tr>
                {detail && <tr><td colSpan={4} className="bg-muted/40 px-1 py-1.5 text-left text-muted-foreground">
                  实存 {qty(w.onHand)} · 预占 {qty(w.reservedQty)} · 未锁实物 {qty(w.pickableQty)}
                </td></tr>}
              </Fragment>
            })}
          </tbody>
        </table>
      </div>
      {rows.length > 6 && <Button type="button" size="sm" variant="link" className={small} aria-expanded={all} onClick={() => setAll(v => !v)}>
        {all ? '收起仓库' : '查看全部 ' + rows.length + ' 个仓库'}
      </Button>}
      <p className="text-muted-foreground">可承诺量含预计到货，实际发货需核对占库和拣货情况。</p>
    </section>
  )
}

export function StockDecision({ block, onDraft, children }: FillDraft & { block: Table; children: ReactNode }) {
  if (!complete(block)) return children
  return <StockCard key={[block.stock.productCode,block.stock.asOf].join('/')} stock={block.stock} rows={block.rows} onDraft={onDraft}/>
}
