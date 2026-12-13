/**
 * PackingListOverlay — 已出库订单「发货清单（装箱单）」预览、打印与 Excel 导出浮层
 *
 * 按实际装箱数据生成面向收货人的核验清单：
 * - 醒目标明「共 N 箱」及按单位分组总件数；
 * - 逐箱列明第 X / N 箱、箱码、可选条码、快递单号与箱内商品明细、数量及空白验货勾选栏；
 * - 可选附带「商品汇总与所在箱号对照表」，方便收货人按商品反查箱号；
 * - 不显示任何单价、成本或订单金额；纸张画布保持白底黑字以匹配实际纸质打印。
 */

import { createPortal, flushSync } from 'react-dom'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Download, Loader2, PackageCheck, Printer, X } from 'lucide-react'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { PrintPreviewZoomControls } from '@/components/shared/PrintPreviewZoomControls'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { EmptyState } from '@/components/shared/EmptyState'
import BarcodePreview from './BarcodePreview'
import { continuationCss } from './printPaper'
import { getSalePackingListApi } from '@/api/sale'
import { getLogoApi } from '@/api/settings'
import { downloadExport } from '@/lib/exportDownload'
import { formatDisplayDate, formatDisplayDateTime } from '@/lib/dateTime'
import { toast } from '@/lib/toast'
import type { PackingListUnitTotal } from '@/types/packing-list'

const PRINT_STYLE_ID = 'fc-packing-list-print-style'
const PREFS_STORAGE_KEY = 'flowcube:packing-list-prefs-v1'

type PackingPaperSize = 'A4' | 'A5'

interface PackingListPrefs {
  paperSize: PackingPaperSize
  showBarcode: boolean
  showSkuSummary: boolean
  showCheckColumn: boolean
  showUnshipped: boolean
}

const DEFAULT_PREFS: PackingListPrefs = {
  paperSize: 'A4',
  showBarcode: true,
  showSkuSummary: true,
  showCheckColumn: true,
  showUnshipped: true,
}

function readPrefs(): PackingListPrefs {
  if (typeof window === 'undefined') return DEFAULT_PREFS
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY)
    if (!raw) return DEFAULT_PREFS
    const parsed = JSON.parse(raw) as Partial<PackingListPrefs>
    return {
      paperSize: parsed.paperSize === 'A5' ? 'A5' : 'A4',
      showBarcode: typeof parsed.showBarcode === 'boolean' ? parsed.showBarcode : true,
      showSkuSummary: typeof parsed.showSkuSummary === 'boolean' ? parsed.showSkuSummary : true,
      showCheckColumn: typeof parsed.showCheckColumn === 'boolean' ? parsed.showCheckColumn : true,
      showUnshipped: typeof parsed.showUnshipped === 'boolean' ? parsed.showUnshipped : true,
    }
  } catch {
    return DEFAULT_PREFS
  }
}

function savePrefs(next: PackingListPrefs) {
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 忽略本地存储写入失败
  }
}

function formatUnitTotals(list: PackingListUnitTotal[]): string {
  if (!list.length) return '0'
  return list.map(item => `${item.qty} ${item.unit}`).join(' / ')
}

function buildPrintCss(paperSize: PackingPaperSize, rootId: string, orderNo?: string): string {
  const small = paperSize === 'A5'
  return `
#${rootId}-page {
  font-family: 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif;
  color: #141414;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  print-color-adjust: exact;
}
#${rootId} .fc-pl-table { table-layout: fixed; border-bottom: 1px solid #777; font-size: ${small ? '8.5pt' : '9.5pt'}; }
#${rootId} .fc-pl-table thead { background: #f0f1f2; border-block: 1px solid #aaa; }
#${rootId} .fc-pl-table :is(th, td) { vertical-align: middle; line-height: 1.38; padding: 0.5em 0.38em; white-space: normal; }
#${rootId} .fc-pl-table :is(th, td):first-child { width: 9%; padding-inline: 0; }
#${rootId} .fc-pl-table :is(th, td):last-child { padding-right: 0; }
#${rootId} .fc-pl-summary :is(th, td):last-child { width: 30%; padding-left: 1.3em; }
#${rootId} .fc-pl-table td { border-top: 1px solid #cecece; }
#${rootId} .fc-pl-heading { break-after: avoid; }
@media print {
  html, body { background: white !important; color-scheme: light; }
  body > *:not(#${rootId}) { display: none !important; }
  #${rootId} { position: static !important; overflow: visible !important; background: #fff !important; }
  #${rootId}-tb { display: none !important; }
  #${rootId}-canvas-wrap { padding: 0 !important; display: block !important; }
  #${rootId}-canvas-wrap > div { width: 100% !important; }
  #${rootId}-page { padding: 0 !important; box-shadow: none !important; margin: 0 !important; width: 100% !important; min-height: auto !important; transform: none !important; border: 0 !important; }
  #${rootId} .fc-pl-box { break-inside: avoid; page-break-inside: avoid; }
  #${rootId} .fc-pl-table thead { display: table-header-group; }
  #${rootId} .fc-pl-table tr { break-inside: avoid; page-break-inside: avoid; }
  #${rootId} .fc-pl-signoff { break-inside: avoid; page-break-inside: avoid; }
  #${rootId}-page > section:last-of-type { break-after: avoid; }
  @page { size: ${paperSize}; margin: ${small ? '8mm 9mm' : '11mm 12mm'}; }
  ${continuationCss(orderNo)}
}
`
}

function PackingField({ label, full, children }: { label: string; full?: boolean; children: React.ReactNode }) {
  return (
    <div className={`flex gap-2 leading-relaxed ${full ? 'col-span-2' : ''}`}>
      <span className="w-[4.3em] shrink-0 text-neutral-600">{label}</span>
      <span className="min-w-0">{children || '—'}</span>
    </div>
  )
}

export interface PackingListOverlayProps {
  saleOrderId: number
  orderNo?: string
  initialTaskId?: number | null
  onClose: () => void
}

export function PackingListOverlay({
  saleOrderId,
  orderNo,
  initialTaskId = null,
  onClose,
}: PackingListOverlayProps) {
  const active = useSectionActive()
  const instanceId = useId().replace(/:/g, '')
  const printRootId = `fc-packing-list-root-${instanceId}`

  const [selectedTaskId, setSelectedTaskId] = useState<number | null>(initialTaskId)
  const [prefs, setPrefs] = useState<PackingListPrefs>(readPrefs)
  const [docZoom, setDocZoom] = useState(1)
  const [exporting, setExporting] = useState(false)

  const prePrintZoomRef = useRef(1)
  const preparedPrintRef = useRef(false)
  const docZoomRef = useRef(1)
  docZoomRef.current = docZoom

  useEffect(() => {
    setSelectedTaskId(initialTaskId)
  }, [initialTaskId, saleOrderId])

  const updatePrefs = (patch: Partial<PackingListPrefs>) => {
    setPrefs(prev => {
      const next = { ...prev, ...patch }
      savePrefs(next)
      return next
    })
  }

  const { data: packingList, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['sale-packing-list', saleOrderId, selectedTaskId],
    queryFn: () => getSalePackingListApi(saleOrderId, selectedTaskId),
    enabled: active && saleOrderId > 0,
    retry: false,
  })

  const { data: brandLogo } = useQuery({
    queryKey: ['brand-logo'],
    enabled: active,
    queryFn: () => getLogoApi({ skipGlobalError: true }),
    staleTime: 5 * 60_000,
    retry: 1,
  })

  // 打印样式仅在激活时挂载，避免 KeepAlive 后台页签影响打印
  useLayoutEffect(() => {
    if (!active) return
    const style = document.createElement('style')
    style.id = `${PRINT_STYLE_ID}-${instanceId}`
    style.textContent = buildPrintCss(prefs.paperSize, printRootId, packingList?.order.orderNo)
    document.head.appendChild(style)
    return () => { style.remove() }
  }, [active, prefs.paperSize, instanceId, printRootId, packingList?.order.orderNo])

  useLayoutEffect(() => {
    if (!active) return
    let printing = false
    const before = () => {
      printing = true
      if (!preparedPrintRef.current) prePrintZoomRef.current = docZoomRef.current
      flushSync(() => setDocZoom(1))
    }
    const after = () => {
      printing = false
      preparedPrintRef.current = false
      flushSync(() => setDocZoom(prePrintZoomRef.current))
    }
    window.addEventListener('beforeprint', before)
    window.addEventListener('afterprint', after)
    return () => {
      window.removeEventListener('beforeprint', before)
      window.removeEventListener('afterprint', after)
      if (printing || preparedPrintRef.current) {
        preparedPrintRef.current = false
        setDocZoom(prePrintZoomRef.current)
      }
    }
  }, [active])

  useEffect(() => {
    if (!active) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, onClose])

  const handlePrint = () => {
    if (!packingList || packingList.packages.length === 0) return
    prePrintZoomRef.current = docZoomRef.current
    preparedPrintRef.current = true
    flushSync(() => setDocZoom(1))
    try {
      window.print()
    } catch {
      preparedPrintRef.current = false
      flushSync(() => setDocZoom(prePrintZoomRef.current))
      toast.error('无法打开打印窗口，请稍后重试')
    }
  }

  const handleExportExcel = async () => {
    if (!packingList) return
    setExporting(true)
    try {
      await downloadExport(
        `/export/sale/${saleOrderId}/packing-list`,
        selectedTaskId ? { taskId: String(selectedTaskId) } : undefined,
      )
      toast.success('发货清单 Excel 已导出')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出发货清单失败')
    } finally {
      setExporting(false)
    }
  }

  const displayOrderNo = packingList?.order.orderNo || orderNo || `#${saleOrderId}`
  const paperWidthMm = prefs.paperSize === 'A5' ? 148 : 210
  const shippedTasks = packingList?.shippedTasks ?? []
  const batches = packingList?.batches ?? []
  const packages = packingList?.packages ?? []
  const skuSummary = packingList?.skuSummary ?? []
  const unshippedItems = packingList?.unshippedItems ?? []
  const showBatchSection = Boolean(packingList?.order.isMultiBatch || batches.length > 1 || packingList?.order.isPartialShipment)
  const canOutput = Boolean(packingList && packages.length > 0)

  return createPortal(
    <div
      id={printRootId}
      role="dialog"
      aria-modal="true"
      aria-label={`发货清单预览：${displayOrderNo}`}
      hidden={!active}
      style={{
        display: active ? undefined : 'none',
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        overflowY: 'auto',
        background: 'hsl(var(--muted))',
        color: 'hsl(var(--foreground))',
      }}
    >
      {/* 顶部工具栏（打印时隐藏） */}
      <div
        id={`${printRootId}-tb`}
        className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-4 py-2.5 text-card-foreground shadow-sm sm:px-6"
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <PackageCheck className="size-4 text-primary" aria-hidden="true" />
            发货清单
          </span>
          <span className="text-muted-foreground" aria-hidden="true">·</span>
          <span className="font-mono text-sm text-foreground">{displayOrderNo}</span>

          {shippedTasks.length > 1 && (
            <Select
              value={selectedTaskId ? String(selectedTaskId) : 'all'}
              onValueChange={(v) => setSelectedTaskId(v === 'all' ? null : Number(v))}
            >
              <SelectTrigger aria-label="筛选已出库批次" className="h-8 w-auto min-w-[200px] text-xs">
                <SelectValue placeholder="选择发货批次" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">
                  全部已出库批次（共 {shippedTasks.length} 批 / {shippedTasks.reduce((s, t) => s + t.boxCount, 0)} 箱）
                </SelectItem>
                {shippedTasks.map(task => (
                  <SelectItem key={task.taskId} value={String(task.taskId)}>
                    {task.batchLabel} · {task.taskNo} · {task.warehouseName}（{task.boxCount} 箱）
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {/* 纸张尺寸切换 */}
          <div className="inline-flex rounded-md border border-border bg-muted/50 p-0.5 text-xs" role="group" aria-label="纸张规格">
            {(['A4', 'A5'] as const).map(size => (
              <button
                key={size}
                type="button"
                aria-pressed={prefs.paperSize === size}
                onClick={() => updatePrefs({ paperSize: size })}
                className={`rounded px-2 py-1 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  prefs.paperSize === size
                    ? 'bg-card text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {size}
              </button>
            ))}
          </div>
        </div>

        {/* 显示开关 + 缩放 */}
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
            <input
              type="checkbox"
              checked={prefs.showBarcode}
              onChange={(e) => updatePrefs({ showBarcode: e.target.checked })}
              className="size-3.5 rounded border-input accent-primary"
            />
            <span>箱码条码</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
            <input
              type="checkbox"
              checked={prefs.showSkuSummary}
              onChange={(e) => updatePrefs({ showSkuSummary: e.target.checked })}
              className="size-3.5 rounded border-input accent-primary"
            />
            <span>商品反查表</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
            <input
              type="checkbox"
              checked={prefs.showCheckColumn}
              onChange={(e) => updatePrefs({ showCheckColumn: e.target.checked })}
              className="size-3.5 rounded border-input accent-primary"
            />
            <span>验货勾选栏</span>
          </label>
          {unshippedItems.length > 0 && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
              <input
                type="checkbox"
                checked={prefs.showUnshipped}
                onChange={(e) => updatePrefs({ showUnshipped: e.target.checked })}
                className="size-3.5 rounded border-input accent-primary"
              />
              <span>未发货明细</span>
            </label>
          )}
          <PrintPreviewZoomControls value={docZoom} onChange={setDocZoom} compact />
        </div>

        {/* 操作按钮 */}
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={exporting}
            disabled={!packingList}
            onClick={() => void handleExportExcel()}
          >
            {!exporting && <Download className="size-3.5" aria-hidden="true" />}
            导出 Excel
          </Button>
          <Button type="button" size="sm" onClick={handlePrint} disabled={!canOutput}>
            <Printer className="size-3.5" aria-hidden="true" />
            打印清单
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            <X className="size-3.5" aria-hidden="true" />
            关闭
          </Button>
        </div>
      </div>

      {/* 纸张预览画布（严格白底黑字，与暗色模式隔离） */}
      <div id={`${printRootId}-canvas-wrap`} className="flex justify-center px-4 pb-14 pt-6">
        {isLoading ? (
          <div role="status" className="mt-16 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-5 motion-safe:animate-spin" aria-hidden="true" />
            <span>正在生成发货清单…</span>
          </div>
        ) : isError ? (
          <div className="mt-10 w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-sm">
            <QueryErrorState
              error={error}
              onRetry={() => void refetch()}
              title="发货清单加载失败"
              description="无法读取该订单的出库装箱信息，请稍后重试。"
              compact
            />
          </div>
        ) : packingList && packages.length === 0 ? (
          <div className="mt-10 w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-sm">
            <EmptyState
              variant="no-data"
              title="该已出库订单暂无装箱记录"
              description="历史未经过装箱流程直接出库的订单没有分箱明细，可通过订单详情查看商品发货数量。"
              compact
            />
          </div>
        ) : packingList ? (
          <div
            style={{
              width: `${paperWidthMm * docZoom}mm`,
              flexShrink: 0,
            }}
          >
            <article
              id={`${printRootId}-page`}
              className="origin-top bg-white text-neutral-900 shadow-lg"
              style={{
                width: `${paperWidthMm}mm`,
                minHeight: prefs.paperSize === 'A5' ? '210mm' : '297mm',
                padding: prefs.paperSize === 'A5' ? '8mm 9mm' : '11mm 12mm',
                transform: docZoom === 1 ? undefined : `scale(${docZoom})`,
                transformOrigin: 'top left',
                colorScheme: 'light',
              }}
            >
              <header className="flex items-center justify-between gap-4 border-b-[0.65mm] border-neutral-900 pb-3">
                <div className="flex min-w-0 items-center gap-3">
                  {brandLogo?.url && (
                    <img src={brandLogo.url} alt="公司标识" className="h-11 max-w-[24mm] shrink-0 object-contain" />
                  )}
                  <div>
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <h1 className="text-[20pt] font-bold leading-tight tracking-[0.06em]">发货清单</h1>
                      <span className="text-xs text-neutral-600">收货核验联</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-700">
                      {packingList.sender.companyName && <span>{packingList.sender.companyName}</span>}
                      {showBatchSection && packingList.order.currentBatchLabel && <strong>{packingList.order.currentBatchLabel}</strong>}
                      {packingList.order.isPartialShipment && <strong className="border-l border-neutral-600 pl-2">部分发货</strong>}
                    </div>
                  </div>
                </div>
                <div className="max-w-[43%] shrink-0 text-right">
                  <div className="text-[17pt] font-bold leading-tight">共 {packingList.summary.totalBoxes} 箱</div>
                  <div className="mt-1 text-xs text-neutral-700">{formatUnitTotals(packingList.summary.qtyByUnit)}</div>
                </div>
              </header>

              <section aria-label="订单与收货信息" className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                <PackingField label="销售单号"><strong>{packingList.order.orderNo}</strong></PackingField>
                <PackingField label="出库时间">
                  {packingList.order.shippedAt ? formatDisplayDateTime(packingList.order.shippedAt) : formatDisplayDate(packingList.order.saleDate)}
                </PackingField>
                <PackingField label="客户名称"><strong>{packingList.order.customerName || '—'}</strong></PackingField>
                <PackingField label="发出仓库">{packingList.order.warehouseName}</PackingField>
                <PackingField label="收货人">{[packingList.order.receiverName, packingList.order.receiverPhone].filter(Boolean).join(' / ')}</PackingField>
                <PackingField label="物流信息">
                  {[packingList.order.carrierName, packingList.order.trackingNos.join('、')].filter(Boolean).join(' · ')}
                </PackingField>
                <PackingField label="收货地址" full>{packingList.order.receiverAddress}</PackingField>
                {packingList.order.remark && <PackingField label="订单备注" full>{packingList.order.remark}</PackingField>}
              </section>

              {/* ── 逐箱明细区（多批/部分发货时按第一批、第二批分节展示） ── */}
              <section aria-label="分箱商品明细" className="mt-4 space-y-4">
                {(showBatchSection ? batches : [{
                  taskId: 0,
                  taskNo: '',
                  batchNo: 1,
                  batchLabel: '第一批',
                  warehouseName: packingList.order.warehouseName,
                  shippedAt: packingList.order.shippedAt,
                  boxCount: packages.length,
                  qtyByUnit: packingList.summary.qtyByUnit,
                  trackingNos: packingList.order.trackingNos,
                }]).map(batch => {
                  const batchBoxes = showBatchSection
                    ? packages.filter(p => p.warehouseTaskId === batch.taskId)
                    : packages
                  if (!batchBoxes.length) return null
                  return (
                    <div key={batch.taskId} className="space-y-3">
                      {showBatchSection && (
                        <div className="fc-pl-heading flex flex-wrap items-center justify-between gap-2 border-t-2 border-neutral-900 pt-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-neutral-950">{batch.batchLabel}发货</span>
                            {batch.taskNo && <span className="text-neutral-700">任务号：{batch.taskNo}</span>}
                            {batch.warehouseName && <span className="text-neutral-700">发出仓：{batch.warehouseName}</span>}
                            {batch.shippedAt && (
                              <span className="text-neutral-700 tabular-nums">
                                出库：{formatDisplayDateTime(batch.shippedAt)}
                              </span>
                            )}
                          </div>
                          <span className="font-semibold text-neutral-950 tabular-nums">
                            本批共 {batch.boxCount} 箱 · {formatUnitTotals(batch.qtyByUnit)}
                          </span>
                        </div>
                      )}

                      {batchBoxes.map(pkg => (
                        <div key={pkg.id} className="fc-pl-box">
                          {/* 箱头 */}
                          <div className="fc-pl-heading flex items-center justify-between gap-3 border-t border-neutral-600 py-1.5">
                            <div className="min-w-0 text-xs">
                              <div className="flex flex-wrap items-center gap-x-3">
                                <span className="border-r border-neutral-500 pr-3 text-sm font-bold">
                                  {showBatchSection && `${pkg.batchLabel} · `}
                                  第 {pkg.boxNo} / {pkg.totalBoxes} 箱
                                </span>
                                <strong>本箱 {pkg.skuCount} 种 · {formatUnitTotals(pkg.qtyByUnit)}</strong>
                              </div>
                              <div className="mt-0.5 flex flex-wrap gap-x-3 text-neutral-700">
                                <span>箱码 {pkg.barcode}</span>
                                {!showBatchSection && shippedTasks.length > 1 && pkg.warehouseName && <span>发出仓 {pkg.warehouseName}</span>}
                                {pkg.trackingNos.length > 0 && <span>运单 {pkg.trackingNos.join('、')}</span>}
                              </div>
                            </div>
                            {prefs.showBarcode && pkg.barcode && (
                              <div className="h-[9mm] w-[45mm] shrink-0 bg-white px-2">
                                <BarcodePreview value={pkg.barcode} hri={false} />
                              </div>
                            )}
                          </div>

                          {/* 箱内明细表 */}
                          <table className="fc-pl-table w-full border-collapse text-xs">
                            <thead>
                              <tr className="text-neutral-800">
                                <th className="px-2 py-1.5 text-center font-semibold">序号</th>
                                <th className="px-2 py-1.5 text-left font-semibold">商品名称 / 型号</th>
                                <th className="w-[20%] px-2 py-1.5 text-left font-semibold">商品编码</th>
                                <th className="w-[17%] px-2 py-1.5 text-right font-semibold">装箱数量</th>
                                {prefs.showCheckColumn && (
                                  <th className="w-[17%] px-2 py-1.5 text-center font-semibold">实收核验</th>
                                )}
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-neutral-200">
                              {pkg.items.map((item, idx) => {
                                const attrs = [
                                  item.spec,
                                  item.articleNumber ? `货号：${item.articleNumber}` : '',
                                  item.color,
                                ].filter(Boolean)
                                return (
                                  <tr key={item.productId} className="align-top">
                                    <td className="px-2 py-1.5 text-center text-neutral-600 tabular-nums">{idx + 1}</td>
                                    <td className="px-2 py-1.5 break-words">
                                      <div className="font-medium text-neutral-950">{item.productName}</div>
                                      {attrs.length > 0 && (
                                        <div className="mt-0.5 text-xs text-neutral-600">{attrs.join(' · ')}</div>
                                      )}
                                    </td>
                                    <td className="px-2 py-1.5 text-neutral-700 break-words">
                                      {item.productCode || '—'}
                                    </td>
                                    <td className="px-2 py-1.5 text-right font-semibold text-neutral-950 tabular-nums">
                                      {item.qty} {item.unit}
                                    </td>
                                    {prefs.showCheckColumn && (
                                      <td className="px-2 py-1.5 text-center text-neutral-600">
                                        <span className="inline-block h-[3mm] w-[3mm] border border-neutral-600 align-middle" />
                                        <span className="ml-1 inline-block w-1/2 border-b border-neutral-600 align-bottom" />
                                      </td>
                                    )}
                                  </tr>
                                )
                              })}
                            </tbody>
                          </table>
                          {pkg.remark && (
                            <div className="pt-1.5 text-xs text-neutral-600">
                              箱备注：{pkg.remark}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )
                })}
              </section>

              {/* ── 商品汇总反查表 ── */}
              {prefs.showSkuSummary && skuSummary.length > 0 && (
                <section aria-label="商品汇总与箱号分布" className="fc-pl-box mt-5">
                  <div className="fc-pl-heading flex flex-wrap items-center justify-between gap-2 border-t-2 border-neutral-900 py-2 text-xs font-semibold text-neutral-900">
                    <span>商品汇总与所在箱号对照</span>
                    <span className="tabular-nums">
                      共 {packingList.summary.totalSkuCount} 种商品 · {formatUnitTotals(packingList.summary.qtyByUnit)}
                    </span>
                  </div>
                  <table className="fc-pl-table fc-pl-summary w-full border-collapse text-xs">
                    <thead>
                      <tr className="text-neutral-800">
                        <th className="px-2 py-1 text-center font-semibold">序号</th>
                        <th className="px-2 py-1 text-left font-semibold">商品名称 / 型号</th>
                        <th className="w-[17%] px-2 py-1 text-right font-semibold">实发合计</th>
                        <th className="px-2 py-1 text-left font-semibold">所在箱号及数量</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-200">
                      {skuSummary.map((sku, idx) => (
                        <tr key={sku.productId}>
                          <td className="px-2 py-1 text-center text-neutral-600 tabular-nums">{idx + 1}</td>
                          <td className="px-2 py-1 break-words">
                            <span className="font-medium text-neutral-950">{sku.productName}</span>
                            {(sku.spec || sku.color) && (
                              <span className="mt-0.5 block text-neutral-600">
                                {[sku.spec, sku.color].filter(Boolean).join(' · ')}
                              </span>
                            )}
                          </td>
                          <td className="px-2 py-1 text-right font-semibold text-neutral-950 tabular-nums">
                            {sku.totalQty} {sku.unit}
                          </td>
                          <td className="px-2 py-1 text-neutral-700 tabular-nums break-words">
                            {sku.boxes.map(b => (
                              showBatchSection
                                ? `${b.batchLabel}-第 ${b.boxNo} 箱(${b.qty})`
                                : `第 ${b.boxNo} 箱(${b.qty})`
                            )).join('、')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}

              {/* ── 未发货明细（部分发货时明确告知待补发商品与数量） ── */}
              {prefs.showUnshipped && unshippedItems.length > 0 && (
                <section aria-label="未发货明细" className="fc-pl-box mt-5">
                  <div className="fc-pl-heading flex flex-wrap items-center justify-between gap-2 border-t-2 border-neutral-900 py-2 text-xs font-semibold text-neutral-950">
                    <span>未发货明细（待后续批次补发）</span>
                    <span className="tabular-nums">
                      共 {packingList.summary.unshippedSkuCount} 种 · 剩余未发 {formatUnitTotals(packingList.summary.unshippedQtyByUnit)}
                    </span>
                  </div>
                  <table className="fc-pl-table w-full border-collapse text-xs">
                    <thead>
                      <tr className="text-neutral-800">
                        <th className="px-2 py-1 text-center font-semibold">序号</th>
                        <th className="px-2 py-1 text-left font-semibold">商品名称 / 型号</th>
                        <th className="w-[20%] px-2 py-1 text-left font-semibold">商品编码</th>
                        <th className="w-[14%] px-2 py-1 text-right font-semibold">订购数</th>
                        <th className="w-[14%] px-2 py-1 text-right font-semibold">累计已发</th>
                        <th className="w-[17%] px-2 py-1 text-right font-semibold">未发数量</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-200">
                      {unshippedItems.map((item, idx) => {
                        const attrs = [
                          item.spec,
                          item.articleNumber ? `货号：${item.articleNumber}` : '',
                          item.color,
                        ].filter(Boolean)
                        return (
                          <tr key={item.productId} className="align-top">
                            <td className="px-2 py-1.5 text-center text-neutral-600 tabular-nums">{idx + 1}</td>
                            <td className="px-2 py-1.5 break-words">
                              <div className="font-medium text-neutral-950">{item.productName}</div>
                              {attrs.length > 0 && (
                                <div className="mt-0.5 text-xs text-neutral-600">{attrs.join(' · ')}</div>
                              )}
                            </td>
                            <td className="px-2 py-1.5 text-neutral-700 break-words">
                              {item.productCode || '—'}
                            </td>
                            <td className="px-2 py-1.5 text-right text-neutral-700 tabular-nums">
                              {item.orderedQty} {item.unit}
                            </td>
                            <td className="px-2 py-1.5 text-right text-neutral-700 tabular-nums">
                              {item.shippedQty} {item.unit}
                            </td>
                            <td className="px-2 py-1.5 text-right font-bold text-neutral-950 tabular-nums">
                              {item.unshippedQty} {item.unit}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </section>
              )}

              {/* ── 收货签收栏 ── */}
              <footer className="fc-pl-signoff mt-5 text-xs text-neutral-700">
                <p className="leading-relaxed">
                  请逐箱核对品名和数量。发现破损、短少或错发，请拍照并联系发货方。
                </p>
                <div className="mb-4 mt-6 grid grid-cols-3 gap-4 text-neutral-900">
                  {['收货人签字', '签收日期', '异常说明'].map(title => (
                    <div key={title} className="flex gap-2">
                      {title}<span className="flex-1 border-b border-neutral-600" />
                    </div>
                  ))}
                </div>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-neutral-200 pt-2 text-xs text-neutral-500">
                  <span>
                    {[
                      packingList.sender.companyName ? `发货单位：${packingList.sender.companyName}` : '',
                      packingList.sender.contact ? `联系人：${packingList.sender.contact}` : '',
                      packingList.sender.phone ? `电话：${packingList.sender.phone}` : '',
                      packingList.sender.address ? `地址：${packingList.sender.address}` : '',
                    ].filter(Boolean).join(' · ') || '发货清单（收货核验联）'}
                  </span>
                  <span className="tabular-nums">打印时间：{formatDisplayDateTime(new Date().toISOString())}</span>
                </div>
              </footer>
            </article>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}
