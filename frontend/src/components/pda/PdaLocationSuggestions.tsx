import { MapPin } from 'lucide-react'
import type { PickLocationSummary, PickSuggestionContainer } from '@/api/warehouse-tasks'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'

/**
 * 兜底聚合：后端已提供完整的 `locationSummaries`，当单测或旧响应仅提供 `suggestions` 时由此聚合。
 */
function deriveLocationSummaries(
  suggestions: PickSuggestionContainer[] = [],
  remaining = 0,
): PickLocationSummary[] {
  const byLocation = new Map<string, {
    locationCode: string | null
    recommended: boolean
    plasticBoxCount: number
    plasticBoxQty: number
    wholeCaseCount: number
    wholeCaseQty: number
    wholeCaseMap: Map<string, { qtyPerCase: number; caseCount: number; fitForPick: boolean }>
  }>()

  for (const c of suggestions) {
    if (c.locked) continue
    const qty = roundQuantity(Number(c.remainingQty) || 0)
    if (qty <= 0) continue
    const locationCode = c.locationCode || null
    const key = locationCode || '__NO_LOCATION__'
    let bucket = byLocation.get(key)
    if (!bucket) {
      bucket = {
        locationCode,
        recommended: false,
        plasticBoxCount: 0,
        plasticBoxQty: 0,
        wholeCaseCount: 0,
        wholeCaseQty: 0,
        wholeCaseMap: new Map(),
      }
      byLocation.set(key, bucket)
    }
    if (c.recommended) bucket.recommended = true
    const isBox = c.containerKind === 'plastic_box' || /^B/i.test(c.barcode)
    if (isBox) {
      bucket.plasticBoxCount += 1
      bucket.plasticBoxQty = roundQuantity(bucket.plasticBoxQty + qty)
    } else {
      bucket.wholeCaseCount += 1
      bucket.wholeCaseQty = roundQuantity(bucket.wholeCaseQty + qty)
      const specKey = String(qty)
      const prev = bucket.wholeCaseMap.get(specKey)
      if (prev) {
        prev.caseCount += 1
      } else {
        bucket.wholeCaseMap.set(specKey, {
          qtyPerCase: qty,
          caseCount: 1,
          fitForPick: remaining <= 0 || qty <= remaining,
        })
      }
    }
  }

  return Array.from(byLocation.values()).map((b) => ({
    locationCode: b.locationCode,
    recommended: b.recommended,
    plasticBoxCount: b.plasticBoxCount,
    plasticBoxQty: b.plasticBoxQty,
    wholeCaseCount: b.wholeCaseCount,
    wholeCaseQty: b.wholeCaseQty,
    wholeCaseGroups: Array.from(b.wholeCaseMap.values()).sort((a, z) => z.qtyPerCase - a.qtyPerCase),
  }))
}

interface PdaLocationSuggestionsProps {
  locationSummaries?: PickLocationSummary[]
  suggestions?: PickSuggestionContainer[]
  remaining?: number
  unit?: string | null
  hideEmptyHint?: boolean
}

/**
 * PDA 拣货取货位置常驻卡片：展示取货位置、散件盒数量（无散件盒默认不显示）、整件数量（如 2箱×20个）。
 */
export default function PdaLocationSuggestions({
  locationSummaries,
  suggestions = [],
  remaining = 0,
  unit,
  hideEmptyHint = false,
}: PdaLocationSuggestionsProps) {
  const summaries = locationSummaries !== undefined
    ? locationSummaries
    : deriveLocationSummaries(suggestions, remaining)
  const displayUnit = unit?.trim() || '个'

  if (summaries.length === 0) {
    if (hideEmptyHint) return null
    return <p className="text-xs text-muted-foreground">暂无可拣库存库位，请核对库位和库存状态后刷新</p>
  }

  return (
    <div className="space-y-2">
      {summaries.map((loc) => (
        <div
          key={loc.locationCode ?? '__NO_LOCATION__'}
          className={`rounded-xl border px-3 py-2.5 space-y-1.5 text-xs tabular-nums ${
            loc.recommended
              ? 'border-primary/35 bg-primary/5'
              : 'border-border bg-muted/25'
          }`}
        >
          {/* 1. 取货位置 */}
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
              <MapPin className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              取货位置
            </span>
            <div className="flex min-w-0 items-center justify-end gap-1.5">
              <span className="font-mono text-base font-black leading-tight text-foreground [overflow-wrap:anywhere]">
                {loc.locationCode || '无库位'}
              </span>
              {loc.recommended && (
                <span className="shrink-0 rounded-md bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-info-ink">
                  推荐
                </span>
              )}
            </div>
          </div>

          {/* 2. 散件盒数量（没有散件盒默认不显示） */}
          {loc.plasticBoxQty > 0 && (
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-muted-foreground">散件盒数量</span>
              <span className="text-right font-semibold text-warning-ink">
                {formatQty(loc.plasticBoxQty)}{displayUnit}
                {loc.plasticBoxCount > 1 && (
                  <span className="ml-1 font-normal text-muted-foreground">（{loc.plasticBoxCount}盒）</span>
                )}
              </span>
            </div>
          )}

          {/* 3. 整件数量 */}
          <div className="flex items-start justify-between gap-2">
            <span className="shrink-0 pt-0.5 text-muted-foreground">整件数量</span>
            {loc.wholeCaseGroups.length > 0 ? (
              <div className="flex flex-wrap justify-end gap-1.5 text-right">
                {loc.wholeCaseGroups.map((g) => (
                  <span
                    key={g.qtyPerCase}
                    className={`inline-flex items-baseline rounded-md px-1.5 py-0.5 font-semibold ${
                      g.fitForPick
                        ? 'border border-border/70 bg-card text-foreground'
                        : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    {g.caseCount}箱×{formatQty(g.qtyPerCase)}{displayUnit}
                    {!g.fitForPick && <span className="ml-1 font-normal">需拆箱</span>}
                  </span>
                ))}
              </div>
            ) : (
              <span className="text-right text-muted-foreground">0箱</span>
            )}
          </div>
        </div>
      ))}
    </div>
  )
}
