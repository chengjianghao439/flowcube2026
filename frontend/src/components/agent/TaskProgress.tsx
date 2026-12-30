import { useId, useState } from 'react'
import { CheckCircle2, ChevronDown, ChevronRight, ClipboardList } from 'lucide-react'
import { formatDisplayDateTime } from '@/lib/dateTime'
import ToolTracePanel from './ToolTracePanel'
import type { AgentProposal, AgentToolTrace } from './types'

const statuses = {
  checked: '已核实', available: '已查到', done: '已办理', pending: '待确认',
  partial: '部分结果', review: '待核对', empty: '未查到', denied: '权限受限',
  skipped: '未执行', cancelled: '已取消',
}
const operations = new Map([
  ['line_totals', '逐行试算'], ['sum_cents', '按分合计'], ['diff_cents', '按分求差'], ['sum', '合计'], ['avg', '平均值'],
  ['min', '最小值'], ['max', '最大值'], ['ratio', '占比'], ['growth_rate', '增长率'],
])
type Status = keyof typeof statuses
const needsAttention = (status: Status) => ['review', 'denied', 'partial', 'empty', 'skipped', 'pending'].includes(status)
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown) => typeof value === 'string' ? value.slice(0, 100) : ''

function liveStatus(card: AgentProposal): Status {
  if (card.status === 'pending_confirm') return 'pending'
  if (card.status === 'succeeded' && card.verification?.verified) return 'done'
  if (card.status === 'rejected') return 'cancelled'
  if (card.status === 'expired') return 'skipped'
  return 'review'
}

function readItems(state: unknown, proposals: AgentProposal[]) {
  if (!isObject(state) || state.version !== 1 || !Array.isArray(state.items)) return []
  return state.items.slice(0, 24).flatMap(item => {
    if (!isObject(item) || !text(item.title) || !text(item.roleLabel) || !Object.hasOwn(statuses, text(item.status))) return []
    const card = proposals.find(p => p.id === item.proposalId)
    if (item.proposalId && (!card || card.redacted)) return []
    const status = card ? liveStatus(card) : item.status as Status
    const next = card && status !== item.status
      ? (status === 'review' ? '请先核对原操作结果，勿重复提交' : '') : text(item.next)
    const sources = Array.isArray(item.sources) ? item.sources.filter(isObject).slice(0, 6) : []
    const scope = isObject(item.scope) ? item.scope : {}
    const time = formatDisplayDateTime(sources.find(s => s.asOf)?.asOf ?? item.checkedAt, '')
    const basis = new Set(sources.map(s => text(s.metric)).filter(Boolean))
    const calculation = sources.find(s => operations.has(text(s.operation)))
    const operation = calculation && operations.get(text(calculation.operation))
    const side = scope.partyType === 'customer' ? '客户应收' : scope.partyType === 'supplier' ? '供应商应付' : ''
    const period = [text(scope.startDate), text(scope.endDate)].filter(Boolean).join(' 至 ')
    const details = [side, period, ...basis, operation,
      calculation && Number.isSafeInteger(calculation.inputCount) && String(calculation.inputCount) + ' 项输入',
    ].filter(Boolean).join(' · ')
    const title = operation || (side && basis.size) ? '' : text(item.title)
    return [{ role: text(item.roleLabel), title, status, next, details, time }]
  })
}

interface Props {
  state: unknown
  proposals: AgentProposal[]
  traces?: AgentToolTrace[]
}

export default function TaskProgress({ state, proposals, traces }: Props) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const items = readItems(state, proposals)
  if (!items.length) return <ToolTracePanel traces={traces} />
  const counts = new Map<Status, number>()
  for (const item of items) counts.set(item.status, (counts.get(item.status) || 0) + 1)
  const incomplete = isObject(state) && state.incomplete === true
  const more = isObject(state) && typeof state.more === 'number' && Number.isSafeInteger(state.more) && state.more > 0
    ? state.more : 0
  const summary = [
    incomplete && counts.has('checked') && !items.some(item => needsAttention(item.status)) && '部分结果',
    ...[...counts].map(([status, count]) => statuses[status] + ' ' + count + ' 项'),
    more && '另有 ' + more + ' 项',
  ].filter((label): label is string => typeof label === 'string')
  const attention = items.find(i => needsAttention(i.status) && i.next)
  const Icon = !incomplete && !more && items.every(i => ['checked', 'done'].includes(i.status)) ? CheckCircle2 : ClipboardList
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <div className="mb-2 min-w-0 text-xs leading-relaxed [overflow-wrap:anywhere]">
      <button type="button" aria-label={open ? '收起核对依据' : '查看核对依据'}
        aria-expanded={open} aria-controls={id} aria-describedby={id + '-summary'}
        className="flex w-full items-center gap-1.5 rounded-[var(--radius-compact)] bg-muted/50 px-2.5 py-1.5 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen(value => !value)}>
        <Icon className={'size-3.5 shrink-0 ' + (attention ? 'text-warning-ink' : 'text-foreground')} aria-hidden />
        <span id={id + '-summary'} className="flex min-w-0 flex-1 flex-wrap gap-x-3 font-medium">
          {summary.map(label => <span key={label}>{label}</span>)}
        </span>
        <span className="inline-flex shrink-0 items-center gap-0.5 text-muted-foreground">依据<Chevron className="size-3.5" aria-hidden /></span>
      </button>
      {!open && attention && <p className="mt-1.5 text-warning-ink">{attention.role} · {attention.next}</p>}
      <ul id={id} hidden={!open} className="divide-y divide-border border-b border-border">
        {open && items.map((item, index) => (
          <li key={index} className="min-w-0 space-y-0.5 px-1 py-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2">
              <span className="font-medium">{item.role}</span>
              <span className={needsAttention(item.status) ? 'text-warning-ink' : 'text-foreground'}>{statuses[item.status]}</span>
            </div>
            {item.title && item.title !== item.role && <div>{item.title}</div>}
            {(item.details || item.time) && (
              <div className="flex flex-wrap gap-x-2 text-muted-foreground tabular-nums">
                {item.details && <span>{item.details}</span>}
                {item.time && <span>{item.time} 北京时间</span>}
              </div>
            )}
            {item.next && <div className="text-warning-ink">{item.next}</div>}
          </li>
        ))}
      </ul>
    </div>
  )
}
