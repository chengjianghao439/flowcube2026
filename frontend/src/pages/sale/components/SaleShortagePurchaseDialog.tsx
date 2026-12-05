import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Loader2, ShoppingCart } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { ReportTable } from '@/components/shared/ReportTable'
import { getProductApi } from '@/api/products'
import { createPurchaseApi } from '@/api/purchase'
import { createRequestKey } from '@/lib/requestKey'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { toast } from '@/lib/toast'
import { qty } from '@/lib/format'

export interface SaleShortagePurchaseItem {
  saleOrderItemId?: number
  productId: number
  productCode: string
  productName: string
  unit: string
  shortageQty: number
  warehouseId: number
  warehouseName: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
}

interface ResolvedLine extends SaleShortagePurchaseItem {
  supplierId: number | null
  supplierName: string
  costPrice: number
}

interface Props {
  open: boolean
  onClose: () => void
  saleOrderId: number
  saleOrderNo: string
  items: SaleShortagePurchaseItem[]
}

const PURCHASE_COPY_PREFIX = 'purchase-copy-draft:'

export default function SaleShortagePurchaseDialog({ open, onClose, saleOrderId, saleOrderNo, items }: Props) {
  const navigate = useNavigate()
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [resolved, setResolved] = useState<ResolvedLine[]>([])
  const [createdOrders, setCreatedOrders] = useState<{ id: number; orderNo: string; supplierName: string; warehouseName: string }[]>([])

  useEffect(() => {
    if (!open || !items.length) return
    let active = true
    setLoading(true)
    setCreatedOrders([])
    const uniqueIds = [...new Set(items.map(i => i.productId))]
    void Promise.all(uniqueIds.map(pid => getProductApi(pid).catch(() => null))).then(products => {
      if (!active) return
      const byId = new Map(products.filter(Boolean).map(p => [Number(p!.id), p!]))
      setResolved(items.map(it => {
        const p = byId.get(it.productId)
        return {
          ...it,
          supplierId: p?.supplierId ? Number(p.supplierId) : null,
          supplierName: p?.supplierName || '',
          costPrice: Number(p?.costPrice ?? 0) || 0,
        }
      }))
      setLoading(false)
    })
    return () => { active = false }
  }, [open, items])

  const groups = useMemo(() => {
    const map = new Map<string, { supplierId: number | null; supplierName: string; warehouseId: number; warehouseName: string; lines: ResolvedLine[] }>()
    for (const line of resolved) {
      const key = `${line.supplierId ?? 'none'}:${line.warehouseId}`
      const grp = map.get(key) ?? {
        supplierId: line.supplierId,
        supplierName: line.supplierName || '未配置默认供应商',
        warehouseId: line.warehouseId,
        warehouseName: line.warehouseName,
        lines: [],
      }
      grp.lines.push(line)
      map.set(key, grp)
    }
    return [...map.values()]
  }, [resolved])

  const allHaveSupplier = groups.length > 0 && groups.every(g => g.supplierId != null && g.supplierId > 0)

  function openPrefilledDraft(group: typeof groups[number]) {
    const key = `${PURCHASE_COPY_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const draft = {
      supplierId: group.supplierId ?? undefined,
      supplierName: group.supplierId ? group.supplierName : '',
      warehouseId: group.warehouseId,
      warehouseName: group.warehouseName,
      remark: `销售缺货直采 · ${saleOrderNo}`,
      demandLinks: group.lines.map(l => ({
        saleOrderId,
        saleOrderItemId: l.saleOrderItemId ?? null,
        productId: l.productId,
        warehouseId: l.warehouseId,
        demandQty: l.shortageQty,
      })),
      items: group.lines.map((l, idx) => ({
        id: idx + 1,
        productId: l.productId,
        productCode: l.productCode,
        productName: l.productName,
        unit: l.unit,
        entryUnit: l.unit,
        entryQty: l.shortageQty,
        conversionRate: 1,
        quantity: l.shortageQty,
        unitPrice: l.costPrice,
        amount: Math.round(l.shortageQty * l.costPrice * 100) / 100,
        articleNumber: l.articleNumber ?? null,
        spec: l.spec ?? null,
        color: l.color ?? null,
      })),
    }
    try {
      sessionStorage.setItem(key, JSON.stringify(draft))
    } catch {
      toast.error('暂存采购草稿失败，请重试')
      return
    }
    const rawPath = `/purchase/new?copy=${encodeURIComponent(key)}`
    const reg = buildWorkspaceTabRegistrationFromPath(rawPath)
    useWorkspaceStore.getState().addTab({ ...reg, title: `缺货采购 · ${saleOrderNo}` })
    onClose()
    navigate(reg.path)
  }

  async function handleBatchCreate() {
    if (!allHaveSupplier) return
    setSubmitting(true)
    const created: { id: number; orderNo: string; supplierName: string; warehouseName: string }[] = []
    try {
      for (const grp of groups) {
        const res = await createPurchaseApi({
          supplierId: grp.supplierId!,
          supplierName: grp.supplierName,
          warehouseId: grp.warehouseId,
          warehouseName: grp.warehouseName,
          remark: `销售缺货直采 · ${saleOrderNo}`,
          demandLinks: grp.lines.map(l => ({
            saleOrderId,
            saleOrderItemId: l.saleOrderItemId ?? null,
            productId: l.productId,
            warehouseId: l.warehouseId,
            demandQty: l.shortageQty,
          })),
          items: grp.lines.map(l => ({
            productId: l.productId,
            productCode: l.productCode,
            productName: l.productName,
            unit: l.unit,
            entryUnit: l.unit,
            quantity: l.shortageQty,
            unitPrice: l.costPrice,
            articleNumber: l.articleNumber ?? null,
            spec: l.spec ?? null,
            color: l.color ?? null,
          })),
        }, createRequestKey('sale-shortage-po'))
        if (res?.id) {
          created.push({ id: res.id, orderNo: res.orderNo, supplierName: grp.supplierName, warehouseName: grp.warehouseName })
        }
      }
      setCreatedOrders(created)
      toast.success(`已创建 ${created.length} 张采购草稿`)
    } catch (err) {
      toast.error((err as Error)?.message || '创建采购草稿失败')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !submitting) onClose() }}>
      <DialogContent className="fc-form-dialog max-h-[88dvh] w-[calc(100%-2rem)] max-w-2xl">
        <DialogHeader description={`按缺货商品的默认供应商与仓库自动分组，保留来源销售单 ${saleOrderNo} 溯源。`}>
          <DialogTitle className="flex items-center gap-2"><ShoppingCart className="h-5 w-5 text-primary" />缺货发起采购</DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-3">
          {loading ? (
            <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 motion-safe:animate-spin" />正在匹配商品默认供应商与参考进价…
            </div>
          ) : createdOrders.length > 0 ? (
            <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3 text-sm">
              <p className="font-medium text-success-ink">采购草稿已生成，请点击打开补充单价或预计到货日后提交：</p>
              <div className="flex flex-wrap gap-2">
                {createdOrders.map(po => (
                  <Button
                    key={po.id}
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const path = `/purchase/${po.id}`
                      useWorkspaceStore.getState().addTab({ key: path, path, title: po.orderNo })
                      onClose()
                      navigate(path)
                    }}
                  >
                    {po.orderNo}（{po.supplierName} · {po.warehouseName}）
                  </Button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {groups.map((grp, idx) => (
                <div key={idx} className="overflow-hidden rounded-md border border-border">
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/30 px-3 py-2 text-xs">
                    <span>
                      供应商：<strong className={grp.supplierId ? 'text-foreground' : 'text-warning-ink'}>{grp.supplierName}</strong>
                      {' · '}入库仓：<strong>{grp.warehouseName}</strong>
                    </span>
                    <Button size="sm" variant="link" className="h-auto p-0 text-xs" onClick={() => openPrefilledDraft(grp)}>
                      打开预填采购单
                    </Button>
                  </div>
                  <ReportTable className="w-full text-xs">
                    <thead className="border-t bg-muted/10 text-muted-foreground">
                      <tr>
                        <th className="px-3 py-1.5 text-left font-medium">商品</th>
                        <th className="px-3 py-1.5 text-right font-medium">缺口数量</th>
                        <th className="px-3 py-1.5 text-right font-medium">参考进价</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {grp.lines.map((l, i) => (
                        <tr key={`${l.productId}-${i}`}>
                          <td className="px-3 py-2">
                            <span className="mr-1.5 font-mono text-muted-foreground">{l.productCode}</span>{l.productName}
                          </td>
                          <td className="px-3 py-2 text-right font-medium tabular-nums">{qty(l.shortageQty)} {l.unit}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-muted-foreground">{l.costPrice > 0 ? `¥${l.costPrice}` : '待填'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </ReportTable>
                </div>
              ))}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={submitting} onClick={onClose}>关闭</Button>
          {!loading && !createdOrders.length && groups.length === 1 && (
            <Button onClick={() => openPrefilledDraft(groups[0])}>去填写采购单</Button>
          )}
          {!loading && !createdOrders.length && groups.length > 1 && allHaveSupplier && (
            <Button disabled={submitting} onClick={() => { void handleBatchCreate() }}>
              {submitting ? '正在创建草稿…' : `一键生成 ${groups.length} 张采购草稿`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
