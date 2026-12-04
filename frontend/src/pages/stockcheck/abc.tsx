import { ReportTable } from '@/components/shared/ReportTable'
import { ReportMeter } from '@/components/shared/ReportMeter'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { CHART_TONES } from '@/components/dashboard/chartTheme'
import { amount } from '@/lib/format'
import { ContentTabs } from '@/components/shared/ContentTabs'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { confirmAction } from '@/lib/confirm'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { useContext, useState, useEffect, useRef } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { FilterCard } from '@/components/shared/FilterCard'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { EditModeBadge, UnsavedBadge } from '@/components/shared/EditModeBadge'
import { activeTone } from '@/lib/statusTone'
import { toast } from '@/lib/toast'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { downloadExport } from '@/lib/exportDownload'
import { useWarehousesActive } from '@/hooks/useWarehouses'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { usePermission } from '@/hooks/usePermission'
import { useGlobalPolicyWriteCapability } from '@/hooks/useGlobalPolicyWriteCapability'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { PERMISSIONS } from '@/lib/permission-codes'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { getAbcListApi, recomputeAbcApi, getCycleRulesApi, saveCycleRulesApi, getCoverageApi } from '@/api/stockcheck'
import type { AbcClassRow, CycleRule, CoverageRow } from '@/types/stockcheck'
import type { StatusTone } from '@/lib/statusTone'
import type { TableColumn } from '@/types'

const ABC_TONE: Record<string, StatusTone> = { A: 'warning', B: 'info', C: 'draft' }

function sameRules(a: CycleRule[], b: CycleRule[]) {
  return a.length === b.length && a.every((r, i) => {
    const other = b[i]
    return r.abcClass === other.abcClass && Number(r.intervalDays) === Number(other.intervalDays)
      && Number(r.batchLimit) === Number(other.batchLimit) && !!r.enabled === !!other.enabled
  })
}

export default function AbcClassPage() {
  const active = useActiveWorkspaceTab()
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.STOCKCHECK_ABC_MANAGE)
  const warehouses = useWarehousesActive()
  const qc = useQueryClient()
  const [tab, setTab] = useState<'abc' | 'rules' | 'coverage'>('abc')
  // 0 = 全局默认（仅规则页有意义）；>0 = 具体仓库
  const [warehouseId, setWarehouseId] = useState(0)
  const globalPolicy = useGlobalPolicyWriteCapability(canManage && tab === 'rules' && warehouseId === 0)
  const canEditRules = canManage && (warehouseId > 0 || globalPolicy.allowed)
  const [metricType, setMetricType] = useState('sold_value')
  const [windowDays, setWindowDays] = useState(90)

  // ── 商品分档结果 ──
  const abcQ = useQuery({
    queryKey: ['abc-classes', warehouseId],
    queryFn: () => getAbcListApi({ warehouseId }),
    enabled: active && tab === 'abc' && warehouseId > 0,
  })
  const recompute = useMutation({
    mutationFn: () => recomputeAbcApi({ warehouseId, metricType, windowDays }, { skipGlobalError: true }),
    onSuccess: (r) => { toast.success(`已重算 ${r!.classified} 个商品的分档`); qc.invalidateQueries({ queryKey: ['abc-classes', warehouseId] }) },
    onError: () => toast.error('重算失败'),
  })

  // ── 分批盘点规则（可编辑草稿）──
  const rulesQ = useQuery({
    queryKey: ['cycle-rules', warehouseId],
    queryFn: () => getCycleRulesApi(warehouseId || undefined),
    enabled: active && tab === 'rules',
  })
  const [ruleDraft, setRuleDraft] = useState<{ warehouseId: number; baseline: CycleRule[]; rules: CycleRule[] }>({ warehouseId: 0, baseline: [], rules: [] })
  /** 默认态=只读查看规则；点「编辑规则」才可改，保存成功后自动回到默认态 */
  const [rulesEditing, setRulesEditing] = useState(false)
  const draft = ruleDraft.warehouseId === warehouseId ? ruleDraft.rules : []
  const hasUnsavedRules = !sameRules(ruleDraft.rules, ruleDraft.baseline)
  // 切仓重新取基线；同仓刷新只更新未编辑草稿，不能覆盖用户输入。
  useEffect(() => {
    if (!rulesQ.data?.rules) return
    setRuleDraft(prev => {
      if (prev.warehouseId === warehouseId && !sameRules(prev.rules, prev.baseline)) return prev
      return { warehouseId, baseline: rulesQ.data.rules, rules: rulesQ.data.rules.map(r => ({ ...r })) }
    })
  }, [rulesQ.data, warehouseId])
  const saveRules = useMutation({
    mutationFn: (submitted: { warehouseId: number; rules: CycleRule[] }) => {
      if (!canManage || (submitted.warehouseId === 0 && !globalPolicy.isAllowed())) throw Error('当前仅可查看全局默认规则')
      return saveCycleRulesApi({ warehouseId: submitted.warehouseId, rules: submitted.rules.map(r => ({ abcClass: r.abcClass, intervalDays: r.intervalDays, batchLimit: r.batchLimit, enabled: r.enabled })) }, { skipGlobalError: true })
    },
    onSuccess: (_result, submitted) => {
      toast.success('分批盘点规则已保存')
      // 保存成功后回到默认（只读）态——页面状态变化本身就是「已保存」的反馈；
      // 但保存期间又改过的内容不能被当成已保存，此时留在编辑态并保留关闭保护。
      if (sameRules(latestRulesRef.current, submitted.rules)) setRulesEditing(false)
      qc.setQueryData(['cycle-rules', submitted.warehouseId], { rules: submitted.rules })
      setRuleDraft(prev => prev.warehouseId === submitted.warehouseId ? { ...prev, baseline: submitted.rules } : prev)
      qc.invalidateQueries({ queryKey: ['cycle-rules', submitted.warehouseId] })
    },
    onError: (e: unknown) => toast.error((e as { message?: string })?.message || '保存失败'),
  })
  const patchDraft = (cls: string, patch: Partial<CycleRule>) =>
    setRuleDraft(prev => ({ ...prev, rules: prev.rules.map(r => r.abcClass === cls ? { ...r, ...patch } : r) }))
  /** 最新草稿（保存回执判断用） */
  const latestRulesRef = useRef(draft)
  latestRulesRef.current = draft
  /** 取消编辑：丢弃草稿回到已保存的规则 */
  function cancelRuleEdit() {
    setRuleDraft(prev => ({ ...prev, rules: prev.baseline.map(r => ({ ...r })) }))
    setRulesEditing(false)
  }

  // 未保存规则属于整个大页面，切换内部页签也保留关闭保护。
  const tabPath = useContext(TabPathContext) || ''
  const isDirty = canManage && hasUnsavedRules
  useDirtyGuard(tabPath, isDirty)

  // ── 按期盘点率看板（文档08）──
  const coverageQ = useQuery({
    queryKey: ['cycle-coverage'],
    queryFn: () => getCoverageApi({}),
    enabled: active && tab === 'coverage',
  })
  const coverageRows = (coverageQ.data ?? []).filter(r => warehouseId <= 0 || r.warehouseId === warehouseId)

  const coverageColumns: TableColumn<CoverageRow>[] = [
    { key: 'warehouseName', title: '仓库', width: 150 },
    { key: 'abcClass', title: '档位', width: 120, render: (_, r) => <SoftStatusLabel label={`${r.abcClass} 类`} tone={ABC_TONE[r.abcClass] ?? 'info'} /> },
    { key: 'totalItems', title: '应盘商品', width: 100, align: 'right', render: (v) => <span className="tabular-nums">{Number(v)}</span> },
    { key: 'dueItems', title: '到期未盘', width: 100, align: 'right', render: (_, r) => <span className={`tabular-nums ${r.dueItems > 0 ? 'text-destructive-ink font-semibold' : 'text-muted-foreground'}`}>{r.dueItems}</span> },
    {
      key: 'coverageRate',
      title: '按期盘点率',
      width: 160,
      render: (_, r) => {
        const tone = r.coverageRate >= 80 ? 'success' : (r.coverageRate >= 50 ? 'warning' : 'danger')
        return (
          <div className="flex items-center gap-2">
            <ReportMeter value={r.coverageRate} max={100} label={`${r.warehouseName} ${r.abcClass} 类按期盘点率`} valueText={`${r.coverageRate}%`} color={tone === 'success' ? CHART_TONES.success : tone === 'warning' ? CHART_TONES.warning : CHART_TONES.destructive} />
            <span className={`tabular-nums text-sm ${tone === 'success' ? 'text-success-ink' : tone === 'warning' ? 'text-warning-ink' : 'text-destructive-ink'}`}>{r.coverageRate}%</span>
          </div>
        )
      },
    },
  ]

  const abcColumns: TableColumn<AbcClassRow>[] = [
    { key: 'abcClass', title: '类别', width: 130, render: (_, r) => <SoftStatusLabel label={`${r.abcClass} 类`} tone={ABC_TONE[r.abcClass] ?? 'info'} /> },
    { key: 'productId', title: '商品', width: 248, render: (_, row) => <ProductIdentitySummary product={row} /> },
    { key: 'metricValue', title: metricType === 'stock_value' ? '库存占用金额' : '出库消耗金额', width: 150, align: 'right', render: (v) => <span className="tabular-nums">{amount(Number(v))}</span> },
    { key: 'cumulativePct', title: '累计占比', width: 110, align: 'right', render: (v) => <span className="tabular-nums">{(Number(v) * 100).toFixed(2)}%</span> },
    { key: 'windowDays', title: '统计天数', width: 80, align: 'right', render: (v) => <span className="tabular-nums">{Number(v)} 天</span> },
    { key: 'computedAt', title: '计算时间', width: 160, render: (v) => <span className="tabular-nums">{formatDisplayDateTime(String(v))}</span> },
  ]

  const warehouseSelect = (
    <WarehouseSelect
      aria-label="当前仓库"
      className="h-9 w-52"
      allowClear
      clearLabel={tab === 'rules' ? '全局默认（所有仓库）' : '请选择仓库'}
      value={warehouseId > 0 ? warehouseId : null}
      onChange={nextId => {
        const nextWarehouseId = nextId ?? 0
        if (nextWarehouseId === warehouseId) return
        const changeWarehouse = () => {
          setRuleDraft({ warehouseId: nextWarehouseId, baseline: [], rules: [] })
          setWarehouseId(nextWarehouseId)
        }
        if (hasUnsavedRules) confirmAction({ title: '切换仓库', description: '当前规则有未保存的修改，切换仓库将丢弃这些修改。', confirmText: '丢弃并切换', onConfirm: changeWarehouse })
        else changeWarehouse()
      }}
    />
  )

  return (
    <div className="space-y-4">
      <PageHeader
        title="分档与盘点规则"
        description={tab === 'rules' ? rulesEditing && canEditRules
          ? (warehouseId > 0 ? '编辑本仓覆盖规则（不填则继承全局默认）。' : '编辑全局默认规则（适用于未单独设置的所有仓库）。')
          : (warehouseId > 0 ? '查看本仓覆盖规则。' : canEditRules ? '查看全局默认规则；点「编辑规则」后可修改。' : '全局默认只读；仅不限仓管理账号可修改。')
          : '各仓按所选金额从高到低排列，累计占比不超过 80% 为 A，超过 80% 且不超过 95% 为 B，其余为 C。单一商品占比 100% 时归 C 档。'}
        actions={<Button variant="outline" onClick={() => downloadExport('/export/abc', {
          ...(warehouseId > 0 ? { warehouseId: String(warehouseId) } : {}),
        }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>}
      />


      {warehouses.isError && <div role="alert"><QueryErrorState
        title={warehouses.data ? '仓库选项刷新失败，当前显示上次读取的仓库' : '仓库选项加载失败'}
        error={warehouses.error} onRetry={() => void warehouses.refetch()} compact
      /></div>}
      <ContentTabs variant="underline" label="商品分档与盘点规则" value={tab} onValueChange={setTab} tabs={[
        { value: 'abc', label: '商品分档结果', content: <div className="space-y-4">
          <FilterCard>
            {warehouseSelect}
            <Select value={metricType} onValueChange={setMetricType}>
              <SelectTrigger aria-label="分档统计口径" className="h-9 w-44"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="sold_value">按出库消耗金额</SelectItem>
                <SelectItem value="stock_value">按库存占用金额</SelectItem>
              </SelectContent>
            </Select>
            {metricType === 'sold_value' && (
              <div className="flex items-center gap-1">
                <Input aria-label="统计天数" type="number" value={windowDays} onChange={(e) => setWindowDays(Number(e.target.value) || 90)} className="h-9 w-20 text-right tabular-nums" />
                <span className="text-sm text-muted-foreground">统计天数</span>
              </div>
            )}
            <Button size="sm" disabled={!canManage || warehouseId <= 0 || recompute.isPending} onClick={() => recompute.mutate()}>
              {recompute.isPending ? '重算中…' : '重算本仓分档'}
            </Button>
          </FilterCard>
          {warehouseId <= 0 && warehouses.isLoading && <p role="status" className="text-sm text-muted-foreground">正在加载仓库选项…</p>}
          {warehouseId <= 0 && warehouses.data && <EmptyState variant="empty-folder" title="先选择仓库" description="商品分档按仓划分，选择仓库后查看该仓结果。" className="rounded-lg border border-border bg-card" />}
          {warehouseId > 0 && (abcQ.isError
            ? <div role="alert"><QueryErrorState title="商品分档结果加载失败" error={abcQ.error} onRetry={() => void abcQ.refetch()} compact /></div>
            : <DataTable columns={abcColumns} data={abcQ.data ?? []} loading={abcQ.isLoading} isFetching={abcQ.isFetching} />)}
        </div> },
        { value: 'rules', label: '分批盘点规则', content: <div className="space-y-4">
          <FilterCard>
            {warehouseSelect}
            {warehouseId === 0 && globalPolicy.isError && <Button size="sm" variant="outline" onClick={() => void globalPolicy.refetch()}>重试权限读取</Button>}
            {rulesEditing && canEditRules && <EditModeBadge />}
            <UnsavedBadge show={hasUnsavedRules} />
          </FilterCard>
          {rulesQ.isError && <div role="alert"><QueryErrorState
            title={rulesQ.data ? '分批盘点规则刷新失败，当前保留上次读取的规则与本地修改' : '分批盘点规则加载失败'}
            error={rulesQ.error} onRetry={() => void rulesQ.refetch()} compact
          /></div>}
          {rulesQ.isLoading && <p role="status" className="text-sm text-muted-foreground">正在加载分批盘点规则…</p>}
          {rulesQ.data && <div className="overflow-x-auto rounded-lg border border-border">
            <ReportTable className="w-full text-sm">
              <thead className="text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 text-left font-medium">档位</th>
                  <th className="px-4 py-2 text-right font-medium">盘点周期（天）</th>
                  <th className="px-4 py-2 text-right font-medium">单次上限（SKU）</th>
                  <th className="px-4 py-2 text-center font-medium">启用</th>
                  <th className="px-4 py-2 text-left font-medium">来源</th>
                </tr>
              </thead>
              <tbody>
                {draft.map(r => (
                  <tr key={r.abcClass} className="border-t border-border">
                    <td className="px-4 py-3"><SoftStatusLabel label={`${r.abcClass} 类`} tone={ABC_TONE[r.abcClass] ?? 'info'} /></td>
                    <td className="px-4 py-2 text-right">
                      {rulesEditing && canEditRules
                        ? <Input aria-label={`${r.abcClass} 类盘点周期（天）`} type="number" value={r.intervalDays} onChange={(e) => patchDraft(r.abcClass, { intervalDays: Number(e.target.value) || 0 })} className="ml-auto h-9 w-28 text-right tabular-nums" />
                        : <span className="tabular-nums">{r.intervalDays}</span>}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {rulesEditing && canEditRules
                        ? <Input aria-label={`${r.abcClass} 类单次上限（SKU）`} type="number" value={r.batchLimit} onChange={(e) => patchDraft(r.abcClass, { batchLimit: Number(e.target.value) || 0 })} className="ml-auto h-9 w-28 text-right tabular-nums" />
                        : <span className="tabular-nums">{r.batchLimit}</span>}
                    </td>
                    <td className="px-4 py-3 text-center">
                      {rulesEditing && canEditRules
                        ? <input type="checkbox" checked={r.enabled} onChange={(e) => patchDraft(r.abcClass, { enabled: e.target.checked })} className="h-4 w-4 accent-primary" aria-label={`${r.abcClass} 类启用`} />
                        : <SoftStatusLabel label={r.enabled ? '启用' : '停用'} tone={activeTone(r.enabled)} />}
                    </td>
                    <td className="px-4 py-3">
                      <SoftStatusLabel label={r.isOverride ? '本仓覆盖' : '继承默认'} tone={r.isOverride ? 'success' : 'draft'} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </ReportTable>
          </div>}
          <div className="flex justify-end">
            {rulesQ.data && canEditRules && (rulesEditing ? (
              <>
                <Button variant="outline" disabled={saveRules.isPending} onClick={cancelRuleEdit}>取消编辑</Button>
                <Button className="ml-2" disabled={saveRules.isPending || !draft.length} onClick={() => saveRules.mutate({ warehouseId, rules: draft.map(r => ({ ...r })) })}>
                  {saveRules.isPending ? '保存中…' : '保存修改'}
                </Button>
              </>
            ) : (
              <Button variant="outline" disabled={!draft.length} onClick={() => setRulesEditing(true)}>编辑规则</Button>
            ))}
          </div>
        </div> },
        { value: 'coverage', label: '按期盘点率', content: <div className="space-y-4">
          <FilterCard>
            {warehouseSelect}
            <span className="text-sm text-muted-foreground">按「距上次盘点的天数超过该档位的周期」判定到期；按期盘点率 = 已按期盘 / 应盘。</span>
          </FilterCard>
          {coverageQ.isError
            ? <div role="alert"><QueryErrorState title="按期盘点率加载失败" error={coverageQ.error} onRetry={() => void coverageQ.refetch()} compact /></div>
            : <DataTable columns={coverageColumns} data={coverageRows} loading={coverageQ.isLoading} isFetching={coverageQ.isFetching} rowKey="rowKey" emptyText="暂无按期盘点数据（先运行一次分档重算）" />}
        </div> },
      ]} />
    </div>
  )
}
