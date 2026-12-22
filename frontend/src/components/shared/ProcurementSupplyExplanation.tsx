import { ReportTable } from '@/components/shared/ReportTable'
import { SectionCard } from '@/components/shared/SectionCard'
import { SummaryStrip } from '@/components/shared/SummaryStrip'
import { qty as formatQty } from '@/lib/format'
import { Fragment, type ReactNode } from 'react'
import type { ProcurementSupply } from '@/api/procurement-supply'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'

// 数量统一走 lib/format 的 qty（整数不补零、小数保留有效位），这里只负责拼单位
const qty = (value: number | undefined | null, unit = '') => {
  const text = formatQty(value)
  return unit && text !== '—' ? `${text} ${unit}` : text
}

type Props = {
  supply: ProcurementSupply
  snapshot?: ProcurementSupply | null
  mode?: 'plan' | 'replenishment'
  referenceCard?: ReactNode
  transferSection?: ReactNode
}

/** 只展示后端已判定的日期条件，不从总量覆盖推导按期到货。 */
export function ProcurementArrivalStatus({ supply: r }: Pick<Props, 'supply'>) {
  const unknown = r.inTransit > 0 && (r.arrivalUnconfirmedQty == null || r.lateSupplyQty == null)
  const late = (r.lateSupplyQty ?? 0) > 0
  const unconfirmed = (r.arrivalUnconfirmedQty ?? 0) > 0
  return <div className="space-y-0.5 text-xs leading-5">
    <p className="text-foreground">{r.earliestDemandDate ? `最早销售交期：${r.earliestDemandDate}` : r.confirmedDemand > 0 ? '销售交期待确认' : '暂无销售交期'}</p>
    {late && <p className="font-medium text-warning-ink">晚于需求 {qty(r.lateSupplyQty, r.unit)}</p>}
    {unconfirmed && <p className="font-medium text-warning-ink">到货日待确认 {qty(r.arrivalUnconfirmedQty, r.unit)}</p>}
    {unknown && <p className="font-medium text-warning-ink">到货信息待核对</p>}
    {!unknown && !late && !unconfirmed && <p className="text-muted-foreground">{r.inTransit > 0 ? '仍需核对实际到货' : '暂无在途采购'}</p>}
  </div>
}

function Values({ rows, unit }: { rows: [string, number | undefined][]; unit: string }) {
  return <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 text-xs">
    {rows.map(([label, value]) => (
      <Fragment key={label}>
        <dt className="leading-5 text-muted-foreground">{label}</dt>
        <dd className="text-right font-medium tabular-nums text-foreground">{qty(value, unit)}</dd>
      </Fragment>
    ))}
  </dl>
}

export function ProcurementSupplyExplanation({ supply: r, snapshot, mode = 'plan', referenceCard, transferSection }: Props) {
  const { can } = usePermission()
  const canSale = can(PERMISSIONS.SALE_ORDER_VIEW)
  const canPurchase = can(PERMISSIONS.PURCHASE_ORDER_VIEW)
  const bufferLabel = mode === 'replenishment' ? '目标库存（已含安全库存）' : '安全库存'
  const comparison: [string, keyof ProcurementSupply][] = [
    ['未发销售', 'confirmedDemand'], ['预测需求', 'forecastDemand'], ['实物库存', 'onHand'], ['在途采购', 'inTransit'],
    ['其他采购计划', 'planCoverage'], ['采购单草稿', 'draftCoverage'],
    [bufferLabel, mode === 'replenishment' ? 'targetStock' : 'safetyStock'],
    ['包装倍数', 'packMultiple'], ['最低起订', 'minimumOrderQty'], ['净需求', 'netRequirement'], ['建议采购', 'suggestedQty'],
  ]

  const arrivalCard = (
    <SectionCard compact title="到货条件与跨仓调拨" contentClassName="space-y-3">
      <section aria-label="到货条件" className="space-y-1.5">
        <ProcurementArrivalStatus supply={r} />
        <p className="text-xs leading-5 text-muted-foreground">总量覆盖不代表按期到货，需核对销售交期、催货或跨仓调拨。</p>
        {!!r.expectedArrivals?.length && (
          <details className="pt-1 text-xs">
            <summary className="cursor-pointer rounded py-0.5 font-medium text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              查看预计到货批次（{r.expectedArrivals.length}）
            </summary>
            <ul className="mt-1.5 space-y-1 rounded-md bg-muted/40 px-2.5 py-2 tabular-nums">
              {r.expectedArrivals.map((arrival, index) => (
                <li key={index} className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">{arrival.expectedDate || '日期待确认'}</span>
                  <span className="font-medium text-foreground">{qty(arrival.quantity, r.unit)}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
      {transferSection && <div className="border-t border-border/70 pt-3">{transferSection}</div>}
    </SectionCard>
  )

  return <div className="space-y-4 text-sm">
    {/* 顶部通用 SummaryStrip 决策汇总 */}
    <div className="space-y-1.5">
      <SummaryStrip
        items={[
          { label: '净需求 ', value: qty(r.netRequirement, r.unit) },
          { label: '建议采购 ', value: qty(r.suggestedQty, r.unit), tone: 'text-primary' },
          { label: '多购 ', value: qty(r.excessQty, r.unit), tone: (r.excessQty ?? 0) > 0 ? 'text-warning-ink' : 'text-muted-foreground' },
        ]}
      />
      <p className="px-1 text-xs leading-5 text-muted-foreground tabular-nums">
        {r.packMultiple === 0 ? '包装倍数不限' : `包装倍数 ${qty(r.packMultiple, r.unit)}`}
        {' · '}
        {r.minimumOrderQty === 0 ? '最低起订不限' : `最低起订 ${qty(r.minimumOrderQty, r.unit)}`}
        {r.entryUnit && r.entryUnit !== r.unit ? ` · 1 ${r.entryUnit} = ${r.conversionRate} ${r.unit}（上方数量均按${r.unit}展示）` : ''}
      </p>
    </div>

    {/* 中部左右双栏：复用的 SectionCard */}
    {referenceCard ? (
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {referenceCard}
        {arrivalCard}
      </div>
    ) : arrivalCard}

    {snapshot === null && <p className="text-xs text-muted-foreground">该计划缺少生成时的完整需求与覆盖数据，仅能核对原明细中已记录的数量。</p>}
    {snapshot && (
      <SectionCard compact contentClassName="py-2.5">
        <details>
          <summary className="cursor-pointer rounded text-xs font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            对照生成时与当前数据
          </summary>
          <div className="mt-3 overflow-x-auto">
            <ReportTable className="w-full text-xs">
              <caption className="pb-2 text-left text-muted-foreground">“—”表示原记录未提供，不按零处理；差异仅供核对，不自动调整采购量。</caption>
              <thead><tr className="border-b"><th scope="col" className="py-2 text-left">项目</th><th scope="col" className="py-2 text-right">生成时</th><th scope="col" className="py-2 text-right">当前</th></tr></thead>
              <tbody>{comparison.map(([label, key]) => <tr key={key} className="border-b border-border/50"><th scope="row" className="py-2 text-left font-normal">{label}</th><td className="py-2 text-right tabular-nums">{qty(snapshot[key] as number | undefined, snapshot.unit)}</td><td className="py-2 text-right tabular-nums">{qty(r[key] as number | undefined, r.unit)}</td></tr>)}</tbody>
            </ReportTable>
          </div>
        </details>
      </SectionCard>
    )}

    {/* 折叠：需求与覆盖完整拆解 */}
    <SectionCard compact contentClassName="py-2.5">
      <details>
        <summary className="cursor-pointer rounded text-xs font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          查看需求与覆盖明细
        </summary>
        <div className="mt-3 space-y-4 border-t border-border/70 pt-3">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <section className="space-y-2">
              <h3 className="text-xs font-semibold text-foreground">需求与库存缓冲</h3>
              <Values unit={r.unit} rows={[
                ['未发销售（含未占库订单）', r.confirmedDemand],
                ['其中销售草稿', r.draftSalesDemand],
                ['预测需求', r.forecastDemand],
                ['消耗销售后的剩余预测', r.residualForecast],
                ['有效预占', r.reserved],
                ['需求基数（取最大）', r.grossDemand],
                [bufferLabel, mode === 'replenishment' ? r.targetStock : r.safetyStock],
              ]} />
            </section>
            <div className="space-y-4">
              <section className="space-y-2">
                <h3 className="text-xs font-semibold text-foreground">已有实物与采购</h3>
                <Values unit={r.unit} rows={[
                  ['实物库存（含已预占）', r.onHand],
                  ['在途采购（未上架）', r.inTransit],
                  ['其中销售预计绑定', r.expectedBound],
                ]} />
              </section>
              <section className="space-y-2 border-t border-border/60 pt-3">
                <h3 className="text-xs font-semibold text-foreground">尚未转为正式采购的覆盖</h3>
                <Values unit={r.unit} rows={[
                  ['其他待处理采购计划', r.planCoverage],
                  ['采购单草稿', r.draftCoverage],
                  ['待处理覆盖合计', r.provisionalCoverage],
                ]} />
              </section>
            </div>
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            净需求 = max（0，需求基数 + {mode === 'replenishment' ? '目标库存' : '安全库存'} − 实物 − 在途采购 − 待处理覆盖）；“—”表示本次数据未提供，不按零处理。
          </p>
          {(canSale || canPurchase) && (
            <div className="flex flex-wrap gap-4 border-t border-border/60 pt-2.5 text-xs">
              {canSale && (
                <a
                  className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
                  href={`#/sale?productId=${r.productId}&warehouseId=${r.warehouseId}&range=all`}
                >
                  查看相关销售单
                </a>
              )}
              {canPurchase && (
                <a
                  className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
                  href={`#/purchase?productId=${r.productId}&warehouseId=${r.warehouseId}&range=all`}
                >
                  查看相关采购单
                </a>
              )}
            </div>
          )}
        </div>
      </details>
    </SectionCard>
  </div>
}
