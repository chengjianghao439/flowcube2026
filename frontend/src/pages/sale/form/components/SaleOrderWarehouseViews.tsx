import DataTable from '@/components/shared/DataTable'
import { EmptyState } from '@/components/shared/EmptyState'
import { SectionCard } from '@/components/shared/SectionCard'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { formatDisplayDateTime } from '@/lib/dateTime'
import type { TableColumn } from '@/types'
import type { SaleOrder, SaleOrderItem } from '@/types/sale'
import type { ScanRow } from '../validate'
import ShipPhotosGallery from '@/components/shared/ShipPhotosGallery'

export function SaleOrderScanDetails({ order }: { order: SaleOrder }) {
  const hasTask = !!(order.taskNo || order.tasks?.length || order.commercialDispatches?.length)
  return (
    <SectionCard title="拣货明细" compact noPadding>
      {hasTask ? (
        <div className="[&>.desktop-table]:rounded-none [&>.desktop-table]:border-0 [&>.desktop-table]:shadow-none">
          <DataTable
            virtualized
            columns={[
              { key: 'productCode', title: '编码', width: 130 },
              { key: 'articleNumber', title: '供应商型号', width: 110, render: v => (v as string) || '—' },
              { key: 'spec', title: '型号', width: 110, render: v => (v as string) || '—' },
              { key: 'productName', title: '名称', width: 180 },
              { key: 'color', title: '颜色', width: 100, render: v => (v as string) || '—' },
              { key: 'unit', title: '单位', width: 70 },
              { key: 'barcode', title: '条码', width: 140 },
              { key: 'qtyLabel', title: '条码数量', width: 100, align: 'right', render: v => <span className="tabular-nums">{String(v ?? '—')}</span> },
              { key: 'operatorName', title: '操作人', width: 110, render: v => (v as string) || '—' },
              { key: 'scannedAt', title: '操作时间', width: 150, render: v => v ? <span className="tabular-nums">{formatDisplayDateTime(v as string)}</span> : '—' },
            ] satisfies TableColumn<ScanRow>[]}
            data={(order.items ?? []).flatMap((item): ScanRow[] => {
              const scans = item.scans ?? []
              if (scans.length === 0) {
                return [{
                  rowKey: `${item.id}`, productCode: item.productCode, articleNumber: item.articleNumber,
                  spec: item.spec, productName: item.productName, color: item.color, unit: item.unit,
                  barcode: '—', qtyLabel: `0/${item.quantity}`, operatorName: null, scannedAt: null,
                }]
              }
              return scans.map((sc, si) => ({
                rowKey: `${item.id}-${si}`, productCode: item.productCode, articleNumber: item.articleNumber,
                spec: item.spec, productName: item.productName, color: item.color, unit: item.unit,
                barcode: sc.barcode, qtyLabel: String(sc.qty), operatorName: sc.operatorName, scannedAt: sc.scannedAt,
              }))
            })}
            rowKey="rowKey"
            emptyText="暂无扫码记录"
          />
        </div>
      ) : (
        <div className="p-4">
          <EmptyState variant="no-data" title="尚未创建仓库任务" description="" compact />
        </div>
      )}
    </SectionCard>
  )
}

export function SaleOrderPackingDetails({
  order,
  onOpenPackingList,
}: {
  order: SaleOrder
  onOpenPackingList?: () => void
}) {
  const hasTask = !!(order.taskNo || order.tasks?.length || order.commercialDispatches?.length)
  return (<div className="card-base p-4">
          {hasTask ? (
            <div className="space-y-4">
              {onOpenPackingList && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-4 py-2.5 text-xs">
                  <span className="text-muted-foreground">
                    订单已存在出库装箱记录，可生成按箱核验的发货清单（支持 A4/A5 打印与 Excel 导出）。
                  </span>
                  <Button type="button" size="sm" variant="outline" onClick={onOpenPackingList}>
                    查看发货清单
                  </Button>
                </div>
              )}
              {(() => {
                const pkgs = order.packages ?? []
                const done = pkgs.filter(p => p.status === 2).length
                const totalLines = pkgs.reduce((sum, pkg) => sum + pkg.items.length, 0)
                return (
                  <div className="grid grid-cols-2 gap-y-3 rounded-lg border border-border py-3 text-sm sm:grid-cols-4 sm:divide-x sm:divide-border">
                    <div className="px-4 text-center">
                      <p className="text-2xl font-semibold tabular-nums">{pkgs.length}</p>
                      <p className="text-xs text-muted-foreground">箱子总数</p>
                    </div>
                    <div className="px-4 text-center">
                      <p className="text-2xl font-semibold tabular-nums text-success-ink">{done}</p>
                      <p className="text-xs text-muted-foreground">已完成</p>
                    </div>
                    <div className="px-4 text-center">
                      <p className="text-2xl font-semibold tabular-nums">{pkgs.length - done}</p>
                      <p className="text-xs text-muted-foreground">未完成</p>
                    </div>
                    <div className="px-4 text-center">
                      <p className="text-2xl font-semibold tabular-nums">{totalLines}</p>
                      <p className="text-xs text-muted-foreground">装箱明细行数</p>
                    </div>
                  </div>
                )
              })()}
              {(order.packages ?? []).length > 0 ? (
                (order.packages ?? []).map(pkg => (
                  <SectionCard
                    key={pkg.id}
                    title={pkg.barcode}
                    compact
                    noPadding
                    actions={<SoftStatusLabel label={pkg.status === 2 ? '已完成' : '未完成'} tone={pkg.status === 2 ? 'success' : 'active'} />}
                  >
                    <div className="[&>.desktop-table]:rounded-none [&>.desktop-table]:border-0 [&>.desktop-table]:shadow-none">
                      <DataTable
                        virtualized
                        columns={[
                          { key: 'productCode', title: '编码', width: 130 },
                          { key: 'articleNumber', title: '供应商型号', width: 110, render: v => (v as string) || '—' },
                          { key: 'spec', title: '型号', width: 110, render: v => (v as string) || '—' },
                          { key: 'productName', title: '名称', width: 180 },
                          { key: 'color', title: '颜色', width: 100, render: v => (v as string) || '—' },
                          { key: 'unit', title: '单位', width: 70 },
                          { key: 'qty', title: '数量', width: 80, align: 'right', render: v => <span className="tabular-nums">{v == null ? '—' : String(v)}</span> },
                          { key: 'packedAt', title: '操作时间', width: 150, render: v => v ? <span className="tabular-nums">{formatDisplayDateTime(v as string)}</span> : '—' },
                        ]}
                        data={pkg.items.map((it, idx) => ({ ...it, rowKey: idx }))}
                        rowKey="rowKey"
                        emptyText="暂无装箱明细"
                      />
                    </div>
                  </SectionCard>
                ))
              ) : (
                <EmptyState variant="no-data" title="暂无装箱记录" compact />
              )}
              {(() => {
                const taskList = order.tasks?.length
                  ? order.tasks
                  : order.taskId
                    ? [{ taskId: order.taskId, taskNo: order.taskNo ?? null, warehouseName: order.warehouseName ?? null }]
                    : []
                return taskList.map((t) => (
                  <ShipPhotosGallery
                    key={t.taskId}
                    taskId={t.taskId}
                    taskNo={t.taskNo}
                    warehouseName={t.warehouseName}
                  />
                ))
              })()}
            </div>
          ) : (
            <EmptyState variant="no-data" title="尚未创建仓库任务" description="" compact />
          )}
        </div>)
}

export function SaleOrderPickingProgress({ order }: { order: SaleOrder }) {
  return ((order.taskNo || order.tasks?.length || order.commercialDispatches?.length) ? <DataTable
                virtualized
                columns={[
                  { key: 'productCode', title: '编码', width: 130 },
                  { key: 'articleNumber', title: '供应商型号', width: 110, render: v => (v as string) || '—' },
                  { key: 'spec', title: '型号', width: 110, render: v => (v as string) || '—' },
                  { key: 'productName', title: '名称', width: 180 },
                  { key: 'color', title: '颜色', width: 100, render: v => (v as string) || '—' },
                  { key: 'unit', title: '单位', width: 70 },
                  { key: 'quantity', title: '订单数量', width: 90, align: 'right', render: v => <span className="tabular-nums">{v == null ? '—' : String(v)}</span> },
                  { key: 'picked', title: '取货数量', width: 90, align: 'right', render: v => <span className="tabular-nums">{Number(v ?? 0)}</span> },
                ] satisfies TableColumn<SaleOrderItem & { picked: number }>[]}
                data={(order.items ?? []).map(item => ({ ...item, picked: (item.scans ?? []).reduce((s, sc) => s + sc.qty, 0) }))}
                rowKey="id"
                emptyText="暂无商品明细"
              /> : null)
}
