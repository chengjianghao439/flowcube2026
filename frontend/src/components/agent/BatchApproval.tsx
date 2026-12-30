import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { batchApprovalLabel, batchApprovalNote } from './proposalActions'
import type { AgentProposal } from './types'

export default function BatchApproval({ cards, busy, submit }: {
  cards: AgentProposal[]
  busy: boolean
  submit: () => void
}) {
  const [confirmed, setConfirmed] = useState('')
  const key = cards.map(p => p.id + ':' + p.revision).join(',')
  const duplicate = cards.some(p => p.preview?.similarInBatch)
  return <section className="rounded-lg border border-warning/35 bg-warning/10 px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
    <p className="font-medium text-warning-ink">{batchApprovalNote(cards)}</p>
    {duplicate && <label className="flex items-center gap-2 cursor-pointer">
      <input type="checkbox" checked={key === confirmed} disabled={busy}
        onChange={e => setConfirmed(e.target.checked ? key : '')} />
      我已核对相同项，确需分别执行 {cards.length} 项独立操作
    </label>}
    <Button type="button" size="sm" disabled={busy || (duplicate && confirmed !== key)}
      onClick={() => { setConfirmed(''); submit() }}>{batchApprovalLabel(cards)}</Button>
  </section>
}
