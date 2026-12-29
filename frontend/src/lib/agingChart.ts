import type { AgingBucket } from '@/api/payments'

const labels: Record<string, string> = {
  current: '未到期', d1_30: '1–30', d31_60: '31–60', d61_90: '61–90', d90p: '91天起',
}

export function agingChartRows(receivable: AgingBucket[], payable: AgingBucket[]) {
  const rows = new Map<string, { label: string; 应收: number; 应付: number }>()
  for (const b of receivable) rows.set(b.key, { label: labels[b.key] ?? b.label, 应收: b.amount, 应付: 0 })
  for (const b of payable) {
    const row = rows.get(b.key) ?? { label: labels[b.key] ?? b.label, 应收: 0, 应付: 0 }
    rows.set(b.key, { ...row, 应付: b.amount })
  }
  return [...rows.values()]
}
