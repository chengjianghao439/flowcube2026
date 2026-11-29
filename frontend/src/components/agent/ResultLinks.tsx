import { useState } from 'react'
import { ArrowUpRight, Download } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { toast } from '@/lib/toast'
import { usePermission } from '@/hooks/usePermission'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { resolveRoutePermission, resolveRouteTitle } from '@/router/routeRegistry'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { downloadExport } from '@/lib/exportDownload'
import type { PermissionCode } from '@/lib/permission-codes'
import type { AssistantTask } from './types'
import ResultDataTable from './ResultDataTable'

interface ExportAction {
  label: string
  path: string
  params?: Record<string, string>
  permission?: string
}

const positiveId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function readExports(result: Record<string, unknown>): ExportAction[] {
  if (!Array.isArray(result.exports)) return []
  return (result.exports as unknown[]).filter((item): item is ExportAction => (
    Boolean(item) && typeof item === 'object'
    && typeof (item as ExportAction).label === 'string'
    && typeof (item as ExportAction).path === 'string'
    && (item as ExportAction).path.startsWith('/export/')
  ))
}

export default function ResultLinks({ task }: { task: AssistantTask }) {
  const navigate = useNavigate()
  const { can } = usePermission()
  const addTab = useWorkspaceStore(s => s.addTab)
  const [exportingKey, setExportingKey] = useState<string | null>(null)
  if (task.state !== 'DONE' || !task.result) return null
  const links: { path: string; label: string }[] = []
  const result = task.result
  if (task.graph === 'B-sale-draft' && positiveId(result.orderId)) links.push({ path: `/sale/${result.orderId}`, label: '查看销售单' })
  const reservationOrderId = task.preview?.orderId ?? result.orderId
  if (task.graph === 'B2-reserve' && positiveId(reservationOrderId)) links.push({ path: `/sale/${reservationOrderId}`, label: '查看销售单' })
  if (task.graph === 'L-sale-handoff' && positiveId(result.orderId)) links.push({ path: `/sale/${result.orderId}`, label: '查看销售原单' })
  if (task.graph === 'L-sale-handoff' && positiveId(result.returnId)) links.push({ path: `/returns/sale/${result.returnId}`, label: '查看退货原单' })
  if (['C-purchase-draft', 'C2-manual-purchase-draft'].includes(task.graph) && Array.isArray(result.orders)) {
    for (const order of result.orders as Record<string, unknown>[]) if (positiveId(order.orderId)) links.push({ path: `/purchase/${order.orderId}`, label: `查看采购单${typeof order.orderNo === 'string' ? ` ${order.orderNo}` : ''}` })
  }
  if (task.graph === 'S-sale-orders' && Array.isArray(result.orders)) {
    for (const order of (result.orders as Record<string, unknown>[]).slice(0, 5)) if (positiveId(order.orderId)) links.push({ path: `/sale/${order.orderId}`, label: `查看销售单${typeof order.orderNo === 'string' ? ` ${order.orderNo}` : ''}` })
  }
  if (task.graph === 'P-purchase-orders' && Array.isArray(result.orders)) {
    for (const order of (result.orders as Record<string, unknown>[]).slice(0, 5)) if (positiveId(order.orderId)) links.push({ path: `/purchase/${order.orderId}`, label: `查看采购单${typeof order.orderNo === 'string' ? ` ${order.orderNo}` : ''}` })
  }
  if (task.graph === 'Q-trade-stats' && Array.isArray(result.orders)) {
    const base = result.direction === 'purchase' ? '/purchase' : '/sale'
    const prefix = result.direction === 'purchase' ? '查看采购单' : '查看销售单'
    for (const order of (result.orders as Record<string, unknown>[]).slice(0, 5)) if (positiveId(order.orderId)) links.push({ path: `${base}/${order.orderId}`, label: `${prefix}${typeof order.orderNo === 'string' ? ` ${order.orderNo}` : ''}` })
  }
  if (['D-receipt', 'D-settle'].includes(task.graph) && positiveId(result.receiptId)) links.push({ path: '/payments/receivable', label: '查看客户往来' })
  if (task.graph === 'A-inventory') links.push({ path: '/inventory', label: '打开库存管理' })
  if (task.graph === 'C-replenishment') links.push({ path: '/reports/replenishment', label: '打开补货建议' })
  if (task.graph === 'P-profile') {
    const isSupplier = result.entityType === 'supplier' || result.kind === 'supplier'
    links.push({ path: isSupplier ? '/suppliers' : '/customers', label: isSupplier ? '打开供应商列表' : '打开客户列表' })
  }
  const visible = links.filter(link => { const permission = resolveRoutePermission(link.path); return permission && can(permission) })
  const visibleExports = readExports(result).filter(exp => !exp.permission || can(exp.permission as PermissionCode))

  async function handleExport(exp: ExportAction, key: string) {
    setExportingKey(key)
    try {
      await downloadExport(exp.path, exp.params)
      toast.success(`已导出：${exp.label}`)
    } catch (e) {
      toast.error((e as Error)?.message || '导出失败，请稍后重试')
    } finally {
      setExportingKey(null)
    }
  }

  const hasActions = visible.length > 0 || visibleExports.length > 0

  return (
    <>
      <ResultDataTable task={task} />
      {hasActions && (
        <div className="xiaoman-result-links">
          {visibleExports.map((exp, idx) => {
            const key = `${exp.path}:${idx}`
            const busy = exportingKey === key
            return (
              <button
                key={key}
                type="button"
                disabled={exportingKey !== null}
                onClick={() => void handleExport(exp, key)}
              >
                <Download size={14} aria-hidden="true" />
                {busy ? '导出中…' : exp.label}
              </button>
            )
          })}
          {visible.map(link => (
            <button key={link.path} type="button" onClick={() => {
              const tab = { ...buildWorkspaceTabRegistrationFromPath(link.path), title: resolveRouteTitle(link.path) || link.label }
              if (addTab(tab)) navigate(link.path)
            }}>
              {link.label}
              <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
    </>
  )
}
