import { ReportTable } from '@/components/shared/ReportTable'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
import { useRef, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { ProductFinder } from '@/components/finder'
import { PickerField } from '@/components/shared/PickerField'
import { EmptyState } from '@/components/shared/EmptyState'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { toast } from '@/lib/toast'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getPlasticBoxSourcesApi } from '@/api/inventory'
import { useCriticalOperationRecovery, isRecoveryEndpointCurrent, recoveryRequestConfig } from '@/hooks/useCriticalOperationRecovery'
import { ownsRecovery, ownsStoredRecovery, type RepackBody, type RepackRecoveryRecord } from '@/lib/criticalOperationRecovery'
import { useAuthStore } from '@/store/authStore'
import { KeywordQueryChips, KeywordQueryDialog } from '@/components/shared/KeywordQueryDialog'
import { Button } from '@/components/ui/button'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import type { TableColumn } from '@/types'
import type { FinderResult } from '@/types/finder'
import BaseCrudPage from '@/components/shared/BaseCrudPage'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { downloadExport } from '@/lib/exportDownload'
import {
  getPlasticBoxesApi,
  getLooseBoxReplenishAlertsApi,
  getPlasticBoxApi,
  createPlasticBoxApi,
  deletePlasticBoxApi,
  printPlasticBoxLabelApi,
  usePlasticBoxMovements,
  type PlasticBox,
} from '@/hooks/usePlasticBoxes'

export default function PlasticBoxesPage() {
  const { can } = usePermission()
  const [keyword, setKeyword] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const [replenishOpen, setReplenishOpen] = useState(false)
  const [lowThreshold, setLowThreshold] = useState(5)
  const page = 1
  const replenishQuery = useQuery({
    queryKey: ['plastic-boxes-replenish-alerts', lowThreshold],
    queryFn: async () => {
      if (typeof getLooseBoxReplenishAlertsApi !== 'function') {
        return { lowThreshold, total: 0, emptyCount: 0, lowCount: 0, items: [] }
      }
      const res = await getLooseBoxReplenishAlertsApi({ lowThreshold })
      return res ?? { lowThreshold, total: 0, emptyCount: 0, lowCount: 0, items: [] }
    },
    staleTime: 30_000,
  })
  const replenishTotal = replenishQuery.data?.total ?? 0
  const [detailTarget, setDetailTarget] = useState<PlasticBox | null>(null)
  const detailSelectionGeneration = useRef(0)
  const boxOperationGenerations = useRef(new Map<number, number>())
  const advanceBoxOperation = (boxId: number) => {
    const generation = (boxOperationGenerations.current.get(boxId) ?? 0) + 1
    boxOperationGenerations.current.set(boxId, generation)
    return generation
  }
  const selectDetail = (box: PlasticBox | null) => {
    detailSelectionGeneration.current += 1
    setDetailTarget(box)
  }
  // 新建表单状态（散件盒不支持编辑，弹窗固定是创建态）
  const [product, setProduct] = useState<FinderResult | null>(null)
  const [warehouse, setWarehouse] = useState<FinderResult | null>(null)
  const [productFinderOpen, setProductFinderOpen] = useState(false)
  const markDirtyRef = useRef<(() => void) | null>(null)
  const qc = useQueryClient()
  // 还原整件实物执行已收口至 PDA，ERP 仅保留历史未结记录的只读核对
  const canRepack = false
  const recoveryState = useCriticalOperationRecovery({
    canExecute: canRepack,
    onFailed: record => {
      advanceBoxOperation(record.boxId)
      toast.error(`盒 #${record.boxId} 原提交已确认失败，可以重新提交`)
    },
    onConfirmed: (record, result) => {
      const operationAtConfirmation = advanceBoxOperation(record.boxId)
      if (result) {
        setDetailTarget(prev => prev?.id === record.boxId ? { ...prev, remainingQty: result.boxRemainingAfter } : prev)
        toast.success(`盒 #${record.boxId} 原提交成功：${result.created.map(c => `${c.barcode}(${c.qty})`).join('、') || '已生成整件码'}；盒内余 ${result.boxRemainingAfter}`)
        const failed = result.noPrinterCount + result.renderFailedCount
        if (failed > 0) toast.warning(`${failed} 个标签未打印，可在打印记录页补打`)
      } else {
        toast.success(`已确认盒 #${record.boxId} 原提交成功；正在重读原盒，打印状态以打印记录为准`)
        const auth = useAuthStore.getState()
        const selectionAtRead = detailSelectionGeneration.current
        const readStillCurrent = () => {
          const current = useAuthStore.getState()
          return detailSelectionGeneration.current === selectionAtRead
            && boxOperationGenerations.current.get(record.boxId) === operationAtConfirmation
            && current.user?.id === record.accountId && current.sessionGeneration === auth.sessionGeneration
            && isRecoveryEndpointCurrent(record)
        }
        void getPlasticBoxApi(record.boxId, recoveryRequestConfig(record, auth.sessionGeneration)).then(latest => {
          if (!readStillCurrent() || latest.id !== record.boxId) return
          setDetailTarget(prev => prev?.id === record.boxId ? latest : prev)
        }).catch(() => {
          if (readStillCurrent()) toast.warning('原提交已确认成功，原盒最新详情暂时无法读取，请稍后重试')
        })
      }
      // 只失效含原盒的列表和原盒独立缓存，不刷新 B 的来源/流水。
      void qc.invalidateQueries({ predicate: query => query.queryKey[0] === 'plastic-boxes' && !!(query.state.data as { list?: PlasticBox[] } | undefined)?.list?.some(box => box.id === record.boxId) })
      for (const key of ['plastic-box', 'plastic-box-sources', 'plastic-box-movements']) void qc.invalidateQueries({ queryKey: [key, record.boxId] })
    },
  })
  const recovery = {
    ...recoveryState,
    run: (boxId: number, body: RepackBody) => {
      advanceBoxOperation(boxId)
      return recoveryState.run(boxId, body)
    },
    retry: (record: RepackRecoveryRecord) => {
      advanceBoxOperation(record.boxId)
      return recoveryState.retry(record)
    },
  }
  const openOriginal = async (record: RepackRecoveryRecord) => {
    const auth = useAuthStore.getState()
    if (auth.user?.id !== record.accountId || !isRecoveryEndpointCurrent(record)) { toast.warning('请回到原服务器和账号确认原操作'); return }
    const identityCurrent = () => ownsRecovery(record) && ownsStoredRecovery(record)
    if (!identityCurrent()) return
    const selectionAtRequest = ++detailSelectionGeneration.current
    try {
      const latest = await getPlasticBoxApi(record.boxId, recoveryRequestConfig(record, auth.sessionGeneration))
      const current = useAuthStore.getState()
      if (!identityCurrent() || detailSelectionGeneration.current !== selectionAtRequest || current.user?.id !== record.accountId || current.sessionGeneration !== auth.sessionGeneration || !isRecoveryEndpointCurrent(record) || latest.id !== record.boxId) return
      setDetailTarget(latest)
    } catch {
      const current = useAuthStore.getState()
      if (identityCurrent() && detailSelectionGeneration.current === selectionAtRequest && current.user?.id === record.accountId && current.sessionGeneration === auth.sessionGeneration && isRecoveryEndpointCurrent(record)) toast.error('原盒详情加载失败，请稍后重试；恢复记录已保留')
    }
  }


  const columns: TableColumn<PlasticBox>[] = [
    { key: 'barcode', title: '条码', width: 140, render: v => <span className="text-doc-code">{String(v)}</span> },
    ...productIdentityColumns({ compact: true }),
    { key: 'warehouseName', title: '仓库', width: 140 },
    { key: 'remainingQty', title: '当前数量', width: 92, align: 'right', render: v => <span className="font-semibold tabular-nums">{String(v)}</span> },
    {
      key: 'status', title: '状态', width: 80,
      render: v => Number(v) === 1
        ? <SoftStatusLabel label="在库" tone="active" />
        : <SoftStatusLabel label="空置" tone="draft" />,
    },
    { key: 'createdAt', title: '创建时间', width: 150, render: v => <span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
  ]

  return (
    <>
      {recovery.error && <div role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/10 p-3 text-sm text-warning-ink"><span>{recovery.error}</span><Button size="sm" variant="outline" onClick={recovery.reload}>重新读取恢复记录</Button></div>}
      {recovery.records.map(record => <RecoveryNoticeView key={record.requestKey} record={record} recovery={recovery} canRepack={canRepack} onOpen={() => { void openOriginal(record) }} />)}
      <BaseCrudPage<PlasticBox>
        title="散件盒管理"
      description="核对散件盒条码、商品与占用状态。"
        notice="管理散件盒（B 条码），每个散件盒固定存放一个商品，用于零散出货。"
        canCreate={can(PERMISSIONS.INVENTORY_CONTAINER_SPLIT)}
      canEdit={can(PERMISSIONS.INVENTORY_CONTAINER_SPLIT)}
      canDelete={can(PERMISSIONS.INVENTORY_CONTAINER_SPLIT)}
      columns={columns}
        queryKey={['plastic-boxes', { page, pageSize: 20, keyword }]}
        listQuery={() => getPlasticBoxesApi({ page, pageSize: 20, keyword })}
        recordUnit="个"
        deleteApi={(id) => deletePlasticBoxApi(id, { skipGlobalError: true })}
        deleteMessage="确认删除该散件盒？"
        createLabel="新增散件盒"
        headerActions={<>
          <Button variant="outline" onClick={() => setReplenishOpen(true)}>
            待补盒提醒{replenishQuery.isError ? '（加载失败）' : replenishTotal > 0 ? `（${replenishTotal}）` : ''}
          </Button>
          <Button variant="outline" onClick={() => downloadExport('/export/plastic-boxes', {
            ...(keyword ? { keyword } : {}),
          }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
          <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
        </>}
        saveSuccessMessage={() => '散件盒已创建'}
        formWidthClass="max-w-md"
        onOpen={() => { setProduct(null); setWarehouse(null); setProductFinderOpen(false) }}
        canSubmit={() => !!product && !!warehouse}
        renderToolbar={
          <>
            <KeywordQueryChips keyword={keyword} onClear={() => setKeyword('')} />
            <KeywordQueryDialog open={queryOpen} dialogId="plastic-boxes-query" title="查询散件盒"
              label="散件盒条码或商品" placeholder="搜索条码 / 商品…" initial={keyword}
              onClose={() => setQueryOpen(false)} onApply={setKeyword} />
          </>
        }
        renderActions={(row, helpers) => (
          <TableActionsMenu
            primaryLabel="详情"
            rowLabel={row.barcode}
            primaryVariant="outline"
            onPrimaryClick={() => selectDetail(row)}
            items={[
              {
                label: '打印条码',
                // 散件盒是固定可复用码，不进补打中心；丢失/破损时在本页重复打印即可
                onClick: () => {
                  void printPlasticBoxLabelApi(row.id)
                    .then((r) => {
                      if (r?.queued) toast.success(`已加入打印队列：${row.barcode}`)
                      else toast.warning('没有可用的标签打印机，请先在「打印机管理」绑定后再试')
                    })
                    .catch((e: unknown) => toast.error((e as Error)?.message ?? '打印失败'))
                },
              },
              ...(canRepack && row.remainingQty === 0 ? [{
                label: '删除',
                destructive: true,
                afterMenuClose: true,
                onClick: () => helpers.openDelete(row),
              }] : []),
            ]}
          />
        )}
        renderForm={(_editing, _open, locked, markDirty) => (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="plastic-box-product">绑定商品 *</Label>
              <PickerField id="plastic-box-product" disabled={locked} value={product?.name ?? ''} placeholder="点击选择商品…" onOpen={() => { if (!locked) { markDirtyRef.current = markDirty; setProductFinderOpen(true) } }} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="plastic-box-warehouse">所属仓库 *</Label>
              <WarehouseSelect
                id="plastic-box-warehouse"
                disabled={locked}
                value={warehouse?.id ?? null}
                onChange={(id, name) => { if (!locked) { markDirty(); setWarehouse(id ? { id, name } : null) } }}
                placeholder="选择仓库"
              />
            </div>
          </div>
        )}
        submitForm={() => {
          setProductFinderOpen(false)
          if (!product) { toast.warning('请选择商品'); throw { response: { data: { message: '请选择商品' } } } }
          if (!warehouse) { toast.warning('请选择仓库'); throw { response: { data: { message: '请选择仓库' } } } }
          return createPlasticBoxApi({
            productId: product.id,
            productName: product.name,
            productCode: product.code,
            warehouseId: warehouse.id,
            warehouseName: warehouse.name,
            unit: (product as unknown as Record<string, unknown>).unit || '',
          }, { skipGlobalError: true })
        }}
        formTitle={() => '新建散件盒'}
      />
      <ProductFinder
        open={productFinderOpen}
        onClose={() => setProductFinderOpen(false)}
        onConfirm={(p) => { markDirtyRef.current?.(); setProduct(p); setProductFinderOpen(false) }}
      />
      <DetailDialog
        key={detailTarget?.id ?? 'none'}
        recovery={recovery}
        box={detailTarget}
        onClose={() => selectDetail(null)}
      />
      <Dialog open={replenishOpen} onOpenChange={setReplenishOpen}>
        <DialogContent className="max-w-4xl max-h-[82vh] flex flex-col">
          <DialogHeader>
            <DialogTitle>散件盒待补货提醒</DialogTitle>
          </DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>同仓有可用整件库存，且散件盒已空或剩余量低于阈值的商品清单。</span>
            <div className="flex items-center gap-2">
              <Label htmlFor="replenish-threshold" className="text-xs whitespace-nowrap">低水位阈值 ≤</Label>
              <Input
                id="replenish-threshold"
                type="number"
                min={0}
                max={1000}
                value={lowThreshold}
                onChange={(e) => {
                  const n = Number(e.target.value)
                  setLowThreshold(Number.isFinite(n) && n >= 0 ? Math.min(1000, n) : 0)
                }}
                className="h-8 w-20 text-xs tabular-nums"
              />
              <Button type="button" size="sm" variant="outline" onClick={() => { void replenishQuery.refetch() }}>
                刷新
              </Button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto mt-2">
            {replenishQuery.isLoading ? (
              <div className="py-10 text-center text-sm text-muted-foreground">正在加载待补散件盒…</div>
            ) : replenishQuery.isError ? (
              <QueryErrorState
                error={replenishQuery.error}
                title="待补散件盒加载失败"
                description="无法读取散件盒低水位提醒，请稍后重试。"
                onRetry={() => { void replenishQuery.refetch() }}
                compact
              />
            ) : (replenishQuery.data?.items ?? []).length === 0 ? (
              <EmptyState variant="no-data" title="当前无待补散件盒" description="所有有整件库存的商品散件盒余量均高于阈值。" compact />
            ) : (
              <div className="space-y-2">
                {(replenishQuery.data?.items ?? []).map((item) => (
                  <div
                    key={`${item.warehouseId}-${item.productId}`}
                    className="rounded-lg border border-border bg-card px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-sm"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-semibold">{item.productCode}</span>
                        <span className="font-medium">{item.productName}</span>
                        <SoftStatusLabel
                          label={item.alertType === 'empty_box' ? '空盒待补' : `低水位 余 ${item.looseBoxQty}${item.unit}`}
                          tone={item.alertType === 'empty_box' ? 'danger' : 'warning'}
                        />
                        <span className="text-xs text-muted-foreground">{item.warehouseName}</span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        散件盒：{[...item.emptyBoxes, ...item.activeLooseBoxes].map((b) => `${b.barcode}${b.locationCode ? `(${b.locationCode})` : ''}`).join('、')}
                      </p>
                    </div>
                    <div className="text-right text-xs">
                      <p className="font-medium tabular-nums">
                        可用整件：{item.wholeCaseCount} 箱 / {item.wholeCaseTotalQty}{item.unit}
                      </p>
                      {item.wholeCaseLocations.length > 0 && (
                        <p className="font-mono text-muted-foreground">库位：{item.wholeCaseLocations.join('、')}</p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setReplenishOpen(false)}>关闭</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

function DetailDialog({
  box, onClose, recovery,
}: {
  box: PlasticBox | null
  onClose: () => void
  recovery: ReturnType<typeof useCriticalOperationRecovery>
}) {
  const { data, isLoading, isError, error, refetch } = usePlasticBoxMovements(box?.id ?? null)
  const TYPE_NAMES: Record<number, string> = { 1: '入库', 2: '出库', 3: '调整' }
  const TYPE_TONE: Record<number, 'success' | 'danger' | 'info'> = { 1: 'success', 2: 'danger', 3: 'info' }
  // 来源贡献：**累计贡献口径**（每次放货/复装记一笔来源），不是各批次当前余量
  const sourcesQuery = useQuery({
    queryKey: ['plastic-box-sources', box?.id],
    queryFn: () => getPlasticBoxSourcesApi(box!.id),
    enabled: !!box?.id,
  })
  const record = recovery.records.find(r => r.boxId === box?.id) ?? null
  const notice = record ? recovery.notices[record.requestKey] : null
  const pending = !!notice?.busy

  return (
    <>
      <Dialog open={!!box} onOpenChange={(v) => { if (!v && !pending) onClose() }}>
        <DialogContent className="fc-form-dialog fc-order-activity max-w-5xl">
          <DialogHeader>
            <DialogTitle>散件盒详情 · {box?.barcode}</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body fc-order-activity-body min-h-0 min-w-0 space-y-4 overflow-y-auto pt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-sm text-muted-foreground tabular-nums">
                {box?.productName ? `绑定商品：${box.productName} (${box.productCode})` : '未绑定商品'}
                {box?.warehouseName ? ` · ${box.warehouseName}` : ''}
                {` · 当前数量 ${box?.remainingQty ?? 0}`}
              </div>
              <span className="text-xs text-muted-foreground">
                放货、拆合与还原整件请在 PDA「拆合与散件盒」扫码执行
              </span>
            </div>

            {/* 来源贡献：累计贡献，非当前余量 */}
            <div className="fc-container-source-section border-y border-border py-3">
              <div className="mb-2 text-xs font-medium text-muted-foreground">
                来源贡献（累计口径，非当前余量）
              </div>
              {sourcesQuery.isError ? (
                <QueryErrorState error={sourcesQuery.error} onRetry={() => { void sourcesQuery.refetch() }} title="来源贡献加载失败" compact />
              ) : sourcesQuery.isLoading ? (
                <div role="status" className="text-xs text-muted-foreground">加载中…</div>
              ) : !sourcesQuery.data?.sources?.length ? (
                <div className="text-xs text-muted-foreground">暂无来源记录</div>
              ) : (
                <div className="min-w-0 overflow-x-auto">
                  <ReportTable className="fc-table-compact w-full">
                    <thead>
                      <tr className="border-b text-left text-muted-foreground">
                        <th className="font-medium">来源条码</th>
                        <th className="font-medium text-right">累计贡献</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sourcesQuery.data.sources.map((s) => (
                        <tr key={s.sourceContainerId} className="border-b last:border-0">
                          <td className="font-mono">{s.sourceBarcode ?? `#${s.sourceContainerId}`}</td>
                          <td className="text-right tabular-nums">{s.contributedQty}</td>
                        </tr>
                      ))}
                    </tbody>
                  </ReportTable>
                </div>
              )}
            </div>

            {recovery.records.map(original => <RecoveryNoticeView key={original.requestKey} record={original} recovery={recovery} canRepack={false} />)}

            <h3 className="text-sm font-semibold">散件盒流水</h3>
            <div className="min-w-0 overflow-x-auto">
              {isError ? (
                <QueryErrorState error={error} onRetry={() => { void refetch() }} title="散件盒流水加载失败" compact />
              ) : isLoading ? (
                <div role="status" className="py-8 text-center text-sm text-muted-foreground">加载中…</div>
              ) : !data?.length ? (
                <EmptyState variant="no-data" title="暂无流水" compact />
              ) : (
                <ReportTable className="fc-table-compact w-full">
                  <thead>
                    <tr className="border-b text-left text-muted-foreground">
                      <th className="font-medium">时间</th>
                      <th className="font-medium">类型</th>
                      <th className="font-medium text-right">数量</th>
                      <th className="font-medium">备注</th>
                      <th className="font-medium">操作人</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.map((m, i) => (
                      <tr key={i} className="border-b last:border-0">
                        <td className="whitespace-nowrap tabular-nums">{formatDisplayDateTime(m.createdAt)}</td>
                        <td>
                          <SoftStatusLabel label={m.moveTypeName ?? TYPE_NAMES[m.type] ?? `类型${m.type}`} tone={TYPE_TONE[m.type] ?? 'info'} />
                        </td>
                        <td className="text-right tabular-nums">{m.qty}</td>
                        <td className="text-muted-foreground">{m.remark ?? '—'}</td>
                        <td>{m.operatorName ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </ReportTable>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>关闭</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

function RecoveryNoticeView({ record, recovery, canRepack, onOpen }: {
  record: RepackRecoveryRecord
  recovery: ReturnType<typeof useCriticalOperationRecovery>
  canRepack: boolean
  onOpen?: () => void
}) {
  const notice = recovery.notices[record.requestKey]
  const wrongEndpoint = !isRecoveryEndpointCurrent(record)
  const invoke = (fn: () => Promise<unknown> | unknown) => { void Promise.resolve().then(fn).catch(error => toast.error((error as Error).message)) }
  return <div role="status" className="mb-3 space-y-2 rounded-md border border-warning/30 bg-warning/10 p-3 text-sm text-warning-ink">
    <p>盒 #{record.boxId} 的原还原操作{notice?.confirmed ? '结果已确认' : '待确认'}：{'items' in record.body ? `逐箱 ${record.body.items!.join(' / ')}` : `每箱 ${record.body.perBoxQty} × ${record.body.boxCount} 箱`}</p>
    <p>{wrongEndpoint ? '当前服务器已改变，请回到原服务器确认；原操作记录已保留' : notice?.message ?? (canRepack ? '请查询上次结果，或明确按原内容重试。恢复不会自动提交，也不会自动补打。' : '请查询上次结果；还原整件已收口至 PDA 扫码执行。恢复不会自动提交，也不会自动补打。')}</p>
    <div className="flex flex-wrap gap-2">
      {onOpen && <Button size="sm" variant="outline" disabled={wrongEndpoint || notice?.busy} onClick={onOpen}>查看原盒</Button>}
      <Button size="sm" variant="outline" disabled={wrongEndpoint || notice?.busy || !!recovery.error} onClick={() => invoke(() => recovery.query(record))}>{notice?.busy ? '处理中…' : '查询上次结果'}</Button>
      {notice?.cleanupPending ? <Button size="sm" variant="outline" disabled={wrongEndpoint || notice?.busy} onClick={() => invoke(() => recovery.clearConfirmed(record))}>清理已确认记录</Button> : canRepack && !notice?.confirmed ? <Button size="sm" variant="outline" disabled={wrongEndpoint || notice?.busy || !!recovery.error} onClick={() => invoke(() => recovery.retry(record))}>按原内容重试</Button> : null}
    </div>
  </div>
}
