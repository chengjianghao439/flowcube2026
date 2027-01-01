import { useState } from 'react'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { getAbcListApi } from '@/api/stockcheck'
import type { AbcClassRow } from '@/types/stockcheck'
import type { StatusTone } from '@/lib/statusTone'

export const ABC_TONE: Record<string, StatusTone> = { A: 'warning', B: 'info', C: 'draft' }

export const validPositiveInt = (value: string) => /^[1-9]\d*$/.test(value) && Number(value) <= 4294967295

export function useAbcResults(warehouseId: number, enabled: boolean) {
  const [abcClass, setAbcClass] = useState('')
  const [keyword, setKeyword] = useState('')
  const filters = { ...(abcClass && { abcClass }), ...(keyword && { keyword }) }
  const query = useVisibleQuery({
    queryKey: ['abc-classes', warehouseId, filters],
    queryFn: async ({ signal }) => {
      const result = await getAbcListApi({ warehouseId, ...filters }, signal)
      // 旧服务只支持按仓和档位读取，满 1000 行无法判断是否还有下一批。
      const legacy = Array.isArray(result)
      if (legacy && keyword) throw new Error('当前服务不支持商品查询，请清除关键词后重试')
      const rows = legacy ? result : result.list
      if (rows.some(row => row.warehouseId !== warehouseId || (abcClass && row.abcClass !== abcClass))) {
        throw new Error('分档结果与当前仓库或档位不符，请重新查询')
      }
      if (!legacy && !result.snapshotId) throw new Error('缺少分档结果版本，请重新查询')
      return {
        rows, total: legacy ? rows.length : result.pagination.total,
        truncated: !legacy && result.truncated, uncertain: legacy && rows.length >= 1000,
        snapshotId: legacy ? undefined : result.snapshotId,
      }
    },
    enabled: enabled && warehouseId > 0,
  })
  const { data } = query
  const canExport = enabled && warehouseId > 0 && !!data?.total && !data.uncertain && !query.isFetching && !query.isError
  return { query, abcClass, setAbcClass, keyword, setKeyword, filters, canExport }
}

export function metricLabel(row: AbcClassRow) {
  switch (row.metricType) {
    case 'stock_value': return '库存占用金额'
    case 'sold_value': return '出库消耗金额'
    case 'sold_qty': return '销量'
    default: return '其他指标'
  }
}

export function sameBasis(a: AbcClassRow, b: AbcClassRow) {
  return a.metricType === b.metricType && (a.metricType === 'stock_value' || a.windowDays === b.windowDays)
    && a.computedAt === b.computedAt
}
