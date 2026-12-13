/**
 * OrderPrintOverlay — 通用订单打印预览遮罩
 *
 * 从数据库加载指定类型的打印模板，渲染预览，支持浏览器打印。
 * 替代原有的 SaleOrderPrintTemplate / PrintOrderDialog，统一四种订单的打印体验。
 */

import { createPortal, flushSync } from 'react-dom'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { useQuery } from '@tanstack/react-query'
import { Printer, X, ChevronDown, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PrintPreviewZoomControls } from '@/components/shared/PrintPreviewZoomControls'
import { getPrintCompanyInfoApi, getPrintTemplateListApi } from '@/api/print-templates'
import { getLogoApi } from '@/api/settings'
import TemplateRenderer from './TemplateRenderer'
import type { PrintItem } from './TemplateRenderer'
import type { PrintTemplate } from '@/types/print-template'
import { hasDocumentContent } from '@/lib/printTemplatePreview'
import { isZplTemplateLayout } from '@/types/print-template'
import { PARTY_PRINT_FIT_EVENT, refreshPartyPrintFields } from './partyPrintFit'
import { continuationCss, layoutMargins, letterheadCss } from './printPaper'

const PRINT_STYLE_ID = 'fc-order-print-style'

/** Chromium 不接受 @page 的 A6 关键字，须明确指定物理尺寸。 */
function paperCssSize(paperSize: PrintTemplate['paperSize']): string {
  if (paperSize === 'A6') return '105mm 148mm'
  return paperSize === 'A5' ? 'A5' : 'A4'
}

function buildPrintCss(t: PrintTemplate | null, rootId: string, orderNo?: string): string {
  const m = layoutMargins(t?.layout)
  const withNumber = t && !isZplTemplateLayout(t.layout) && m.bottom >= 8
    && t.layout.elements?.some(el => el.printStyle === 'document' && el.fieldKey === 'orderNo')
  return `
@media print {
  html, body { background: white !important; color-scheme: light; }
  body > *:not(#${rootId}) { display: none !important; }
  #${rootId}   { position: static !important; overflow: visible !important; background: #fff !important; }
  #${rootId}-tb     { display: none !important; }
  #${rootId}-canvas { display: block !important; padding: 0 !important; overflow: visible !important; }
  #${rootId}-page [data-print-sheet] { min-height: 0 !important; }
  #${rootId}-page   { box-shadow: none !important; margin: 0 !important; width: 100% !important; height: auto !important; overflow: visible !important; transform: none !important; }
  /* 页边距读模板 layout.margins（编辑器「页边距」可调）：避免边缘裁切、续页不贴顶；左右边距参与避免 210mm 内容溢出 */
  @page            { size: ${paperCssSize(t?.paperSize ?? 'A4')}; margin: ${m.top}mm ${m.right}mm ${m.bottom}mm ${m.left}mm; }
  ${letterheadCss(rootId)}
  ${withNumber ? continuationCss(orderNo, t.paperSize === 'A6' ? 6 : t.paperSize === 'A5' ? 8 : 14) : ''}
}
`
}

interface OrderPrintOverlayProps {
  templateType: number
  title: string
  data: Record<string, string>
  items: PrintItem[]
  onClose: () => void
}

export function OrderPrintOverlay({ templateType, title, data, items, onClose }: OrderPrintOverlayProps) {
  const active = useSectionActive()
  const instanceId = useId().replace(/:/g, '')
  const printRootId = `fc-print-root-${instanceId}`
  const printGeneration = useRef(0)
  const canPrint = useRef(false)
  const [pickedId, setPickedId] = useState<number | null>(null)
  const templateQuery = useQuery({
    queryKey: ['print-templates', 'order', templateType],
    queryFn: ({ signal }) => getPrintTemplateListApi({ type: templateType }, signal),
    enabled: active, retry: false, refetchOnWindowFocus: false, staleTime: 0,
  })
  const loading = !templateQuery.isPaused && templateQuery.isPending
  const failed = templateQuery.isError || templateQuery.isPaused
  const list = failed ? [] : templateQuery.data ?? []
  const templates = list.filter((t): t is PrintTemplate =>
    !t.invalidReason && t.layout != null && !isZplTemplateLayout(t.layout) && hasDocumentContent(t.layout.elements, t.paperSize))
  const selected = templates.find(t => t.id === pickedId) ?? templates.find(t => t.isDefault) ?? templates[0] ?? null
  const invalid = !selected && list.length > 0
  const [showPicker, setShowPicker] = useState(false)
  const [docZoom, setDocZoom] = useState(1)
  const [partyTextNotice, setPartyTextNotice] = useState('')
  const prePrintZoomRef = useRef(1)
  const preparedPrintRef = useRef(false)
  const docZoomRef = useRef(1)
  const printRootRef = useRef<HTMLDivElement>(null)
  docZoomRef.current = docZoom

  // 公司 Logo（image 元素数据源）：与 BrandLogo/设置页共享查询键；未上传 url='' → 模板 image 元素不渲染
  const { data: brandLogo, isFetching: loadingLogo } = useQuery({
    queryKey: ['brand-logo'],
    enabled: active,
    queryFn: () => getLogoApi({ skipGlobalError: true }),
    staleTime: 5 * 60_000,
    retry: 1,
  })
  const elements = selected && !isZplTemplateLayout(selected.layout) ? selected.layout.elements ?? [] : []
  const withCompany = elements.some(el => ['companyName', 'companyContactLine', 'companyAddress'].includes(el.fieldKey))
  const { data: company, isFetching: loadingCompany } = useQuery({
    queryKey: ['print-company-info'],
    enabled: active && withCompany,
    queryFn: ({ signal }) => getPrintCompanyInfoApi(signal),
    retry: 1,
  })
  const waitingForHeader = templateQuery.isFetching || (loadingLogo && elements.some(el => el.type === 'image' && el.fieldKey === 'companyLogo'))
    || (withCompany && loadingCompany)

  // 隐藏/卸载立即使此前等待图片解码的打印请求失效；再次显示也不能恢复旧请求。
  useLayoutEffect(() => {
    canPrint.current = active && !!selected && !loading
    return () => {
      canPrint.current = false
      printGeneration.current += 1
    }
  }, [active, selected, loading, company, brandLogo?.url])

  // 每个预览只管理自己创建的样式；隐藏预览不能影响其他页面的打印。
  useLayoutEffect(() => {
    if (!active) return
    const style = document.createElement('style')
    style.id = `${PRINT_STYLE_ID}-${instanceId}`
    style.textContent = buildPrintCss(selected, printRootId, data.orderNo)
    document.head.appendChild(style)
    return () => { style.remove() }
  }, [active, selected, instanceId, printRootId, data.orderNo])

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

  useLayoutEffect(() => {
    const root = printRootRef.current
    if (!root) return
    const update = () => {
      const boxes = Array.from(root.querySelectorAll<HTMLElement>('[data-party-print-field]'))
      const overflow = [...new Set(boxes.filter(box => box.dataset.printFit === 'overflow').map(box => box.dataset.partyPrintLabel || '资料'))]
      setPartyTextNotice(overflow.length ? `请增大打印模板中的${overflow.join('、')}文本框，当前内容超出版面。`
        : boxes.some(box => box.dataset.printFit === 'unavailable') ? '当前预览尚无法核对资料文本框，请在可见预览中核对完整内容。' : '')
    }
    root.addEventListener(PARTY_PRINT_FIT_EVENT, update)
    refreshPartyPrintFields(root)
    update()
    return () => root.removeEventListener(PARTY_PRINT_FIT_EVENT, update)
  }, [active, selected, loading, docZoom, data])

  /**
   * 打印前等待打印页内所有 <img> 完成解码（公司 Logo 等），避免首帧未解码导致打印空白。
   * decode() 失败（如 CORS/非法图片）时静默放行，不阻塞打印。
   */
  async function handlePrint() {
    if (!canPrint.current || preparedPrintRef.current || waitingForHeader) return
    const generation = ++printGeneration.current
    const root = printRootRef.current
    if (root) {
      const imgs = Array.from(root.querySelectorAll('img'))
      await Promise.all(imgs.map(img => (img.decode?.() ?? Promise.resolve()).catch(() => {})))
      await document.fonts?.ready
    }
    if (!canPrint.current || generation !== printGeneration.current || !printRootRef.current) return
    prePrintZoomRef.current = docZoomRef.current
    preparedPrintRef.current = true
    // Fixed padding and integer layout measurements do not scale perfectly.
    // Check physical paper geometry before invoking the browser print dialog.
    flushSync(() => setDocZoom(1))
    const fit = refreshPartyPrintFields(printRootRef.current)
    if (fit.overflow.length) {
      preparedPrintRef.current = false
      flushSync(() => setDocZoom(prePrintZoomRef.current))
      setPartyTextNotice(`请增大打印模板中的${fit.overflow.join('、')}文本框，实际打印尺寸下内容超出版面。`)
      return
    }
    try { window.print() } catch {
      preparedPrintRef.current = false
      flushSync(() => setDocZoom(prePrintZoomRef.current))
      setPartyTextNotice('无法打开打印窗口，请稍后重试。')
    }
  }

  const pickerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!active) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      if (showPicker) {
        setShowPicker(false)
      } else {
        printGeneration.current += 1
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, showPicker, onClose])

  useEffect(() => {
    if (!showPicker) return
    const onPointerDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setShowPicker(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [showPicker])

  function handleClose() {
    printGeneration.current += 1
    onClose()
  }

  /** 传给 TemplateRenderer 的 data：把公司 Logo URL 注入 companyLogo 键（模板 image 元素取用） */
  const printData = { ...data, ...company, companyLogo: brandLogo?.url ?? '' }

  return createPortal(
    <div
      id={printRootId}
      role="dialog"
      aria-modal="true"
      aria-label={`打印预览：${title}`}
      hidden={!active}
      ref={printRootRef}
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
      {/* 工具栏 */}
      <div
        id={`${printRootId}-tb`}
        className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-6 py-2.5 text-card-foreground shadow-sm"
      >
        <div ref={pickerRef} className="relative flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-semibold text-foreground">打印预览</span>
          <span className="text-muted-foreground" aria-hidden="true">·</span>
          <span className="text-[13px] text-foreground">{title}</span>
          <span className="text-muted-foreground" aria-hidden="true">·</span>
          {loading ? (
            <span role="status" className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" aria-hidden="true" />
              正在加载模板…
            </span>
          ) : selected ? (
            <button
              type="button"
              aria-label="选择打印模板"
              aria-expanded={templates.length > 1 ? showPicker : undefined}
              disabled={templates.length <= 1}
              onClick={() => { if (templates.length > 1) setShowPicker(p => !p) }}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-[13px] text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-90"
            >
              {selected.name}
              {templates.length > 1 && <ChevronDown className="h-3 w-3 text-muted-foreground" aria-hidden="true" />}
            </button>
          ) : (
            <span role="status" className="text-xs font-medium text-destructive-ink">{failed ? '加载失败' : invalid ? '模板不可用' : '暂无打印模板'}</span>
          )}

          {showPicker && templates.length > 1 && (
            <div
              role="menu"
              aria-label="可用打印模板"
              className="absolute left-0 top-full z-20 mt-1 min-w-[200px] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
            >
              {templates.map(t => (
                <button
                  key={t.id}
                  type="button"
                  role="menuitem"
                  onClick={() => { setPickedId(t.id); setShowPicker(false) }}
                  className={`block w-full rounded-md px-3 py-1.5 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    t.id === selected?.id
                      ? 'bg-accent font-medium text-accent-foreground'
                      : 'text-popover-foreground hover:bg-muted'
                  }`}
                >
                  {t.name}
                  {t.isDefault && <span className="ml-1.5 text-xs text-muted-foreground">默认</span>}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="shrink-0">
          <PrintPreviewZoomControls value={docZoom} onChange={setDocZoom} compact />
        </div>

        {partyTextNotice && <p role="status" className="m-0 text-xs font-medium text-destructive-ink">{partyTextNotice}</p>}

        <div className="flex items-center gap-2">
          <Button type="button" size="sm" onClick={handlePrint} disabled={loading || !selected || waitingForHeader}>
            <Printer className="mr-1.5 h-4 w-4" aria-hidden="true" />
            打印
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={handleClose}>
            <X className="mr-1.5 h-4 w-4" aria-hidden="true" />
            关闭
          </Button>
        </div>
      </div>

      {/* 纸张预览 */}
      <div id={`${printRootId}-canvas`} className="flex justify-center px-4 pb-14 pt-7">
        {loading ? (
          <div role="status" className="mt-14 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-5 w-5 motion-safe:animate-spin" aria-hidden="true" />
            <span>加载模板中…</span>
          </div>
        ) : failed || invalid ? (
          <div role="alert" className="mt-14 space-y-3 text-center text-sm text-muted-foreground">
            <p>{failed ? '打印模板加载失败，请重试。' : '此类模板暂不可用，请在「系统设置 → 打印模板」中修复。'}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void templateQuery.refetch()}>重试</Button>
          </div>
        ) : selected ? (
          <div
            id={`${printRootId}-page`}
            style={{ background: '#fff', color: '#111827', boxShadow: '0 4px 24px rgba(0,0,0,0.2)' }}
          >
            <TemplateRenderer
              layout={selected.layout}
              paperSize={selected.paperSize}
              data={printData}
              items={items}
              displayScale={docZoom}
            />
          </div>
        ) : (
          <div className="mt-14 max-w-md rounded-xl border border-border bg-card px-10 py-8 text-center text-card-foreground shadow-sm">
            <p className="mb-2 text-[15px] font-semibold text-foreground">暂无可用的打印模板</p>
            <p className="text-[13px] text-muted-foreground">
              请前往 <strong className="text-foreground">系统设置 → 打印模板</strong> 创建对应类型的模板后再打印。
            </p>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
