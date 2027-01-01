import { useContext, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { InlineHelp } from '@/components/shared/CompactDisclosure'
import { ContentTabs } from '@/components/shared/ContentTabs'
import PageHeader from '@/components/shared/PageHeader'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { Button } from '@/components/ui/button'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { usePermission } from '@/hooks/usePermission'
import { useWarehousesActive } from '@/hooks/useWarehouses'
import { confirmAction } from '@/lib/confirm'
import { downloadExport } from '@/lib/exportDownload'
import { PERMISSIONS } from '@/lib/permission-codes'
import { toast } from '@/lib/toast'
import { useAbcResults } from './abc.model'
import { useCycleRules } from './abc.rules'
import { AbcCoverage } from './components/AbcCoverage'
import { AbcResults } from './components/AbcResults'
import { AbcRules } from './components/AbcRules'

export default function AbcClassPage() {
  const active = useActiveWorkspaceTab()
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.STOCKCHECK_ABC_MANAGE)
  const warehouses = useWarehousesActive()
  const qc = useQueryClient()
  const [tab, setTab] = useState<'abc' | 'rules' | 'coverage'>('abc')
  // 0 在三个页签中分别表示未选仓、全局默认、全部可见仓。
  const [warehouseId, setWarehouseId] = useState(0)
  const editor = useCycleRules(warehouseId, canManage, active && tab === 'rules')
  const tabPath = useContext(TabPathContext) || ''
  useDirtyGuard(tabPath, editor.dirty || editor.saving)
  const results = useAbcResults(warehouseId, active && tab === 'abc')
  const snapshotId = results.query.data?.snapshotId
  const exportAbc = useMutation({
    mutationFn: (params: Record<string, string>) => downloadExport('/export/abc', params),
    onError: (error, submitted) => {
      toast.error(error.message || '导出失败')
      if ((error as { code?: string }).code === 'ABC_RESULTS_CHANGED') {
        void qc.invalidateQueries({ queryKey: ['abc-classes', Number(submitted.warehouseId)] })
      }
    },
  })

  function changeWarehouse(next: number) {
    if (next === warehouseId || editor.saving) return
    function apply() {
      editor.cancel()
      setWarehouseId(next)
    }
    if (editor.dirty) {
      confirmAction({
        title: '切换仓库', description: '当前规则有未保存的修改，切换仓库将丢弃这些修改。',
        confirmText: '丢弃并切换', onConfirm: apply,
      })
    } else apply()
  }

  const warehouseSelect = <WarehouseSelect
    aria-label="当前仓库" className="h-9 w-52" allowClear disabled={editor.saving}
    clearLabel={tab === 'rules' ? '全局默认（所有仓库）' : tab === 'coverage' ? '全部仓库' : '请选择仓库'}
    value={warehouseId || null} onChange={next => changeWarehouse(next ?? 0)}
  />
  function description() {
    if (tab === 'coverage') return '按期盘点率只统计已分档的在库商品。从未盘点或已超过盘点周期的商品计入到期未盘。'
    if (tab === 'abc') return <>按仓库和金额分档。<InlineHelp label="分档规则">各仓按所选金额从高到低排列，累计占比不超过 80% 为 A，超过 80% 且不超过 95% 为 B，其余为 C。单一商品占比 100% 时归 C 档。</InlineHelp></>
    if (editor.editingNow) return warehouseId
      ? '只保存改动的档位，未改动的档位保留原有设置。'
      : '编辑全局默认规则，适用于未单独设置对应档位的仓库。'
    if (warehouseId) return '未单独设置的档位继承全局默认。'
    if (editor.globalPolicy.isLoading) return '正在核对全局规则编辑权限…'
    return editor.canEdit ? '未单独设置的仓库按以下规则分批盘点。' : '全局默认只读；仅不限仓管理账号可修改。'
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="分档与盘点规则"
        description={description()}
        actions={tab === 'coverage' ? warehouseSelect : tab === 'abc' && <Button variant="outline" disabled={!results.canExport || exportAbc.isPending}
          onClick={() => exportAbc.mutate({
            warehouseId: String(warehouseId), ...results.filters, ...(snapshotId && { snapshotId }),
          })}>{exportAbc.isPending ? '导出中…' : '导出 Excel'}</Button>}
      />

      {warehouses.isError && <div role="alert"><QueryErrorState
        title={warehouses.data ? '仓库选项刷新失败，当前显示上次读取的仓库' : '仓库选项加载失败'}
        error={warehouses.error} onRetry={() => void warehouses.refetch()} compact
      /></div>}
      <ContentTabs variant="underline" label="商品分档与盘点规则" value={tab} onValueChange={setTab} tabs={[
        { value: 'abc', label: '商品分档结果', content: <AbcResults
          warehouseId={warehouseId} warehouseName={warehouses.data?.find(w => w.id === warehouseId)?.name}
          warehouseSelect={warehouseSelect} loading={warehouses.isLoading} failed={warehouses.isError}
          canManage={canManage} results={results}
        /> },
        { value: 'rules', label: '分批盘点规则', content: <AbcRules
          warehouseId={warehouseId} warehouseSelect={warehouseSelect} editor={editor}
        /> },
        { value: 'coverage', label: '按期盘点率', content: <AbcCoverage
          warehouseId={warehouseId} active={active && tab === 'coverage'}
        /> },
      ]} />
    </div>
  )
}
