import type { AgentProposal } from './types'

export function needsIssuePreview(card: AgentProposal) {
  return card.toolName === 'stockcheck.create_draft' && card.preview?.issueToPda !== true
}

export function canBatchApprove(card: AgentProposal) {
  return card.status === 'pending_confirm' && !card.redacted && !card.preview?.replacementFor
    && !['sale.reserve', 'stockcheck.create_draft'].includes(card.toolName)
}

export function batchApprovalLabel(cards: AgentProposal[]) {
  const issues = cards.filter(p => p.preview?.issueToPda).length
  if (cards.some(p => p.preview?.similarInBatch)) {
    return `分别确认 ${cards.length} 项` + (issues ? `，含 ${issues} 项盘点下发` : '')
  }
  return issues ? `确认 ${cards.length} 项，含 ${issues} 项盘点下发` : `批量确认（${cards.length} 项）`
}

export function batchApprovalNote(cards: AgentProposal[]) {
  return cards.some(p => p.preview?.similarInBatch)
    ? '本批有内容相同的卡片，确认后将分别执行。只办一次请取消多余项。'
    : `请逐张核对这 ${cards.length} 项操作，确认后将依次执行。`
}

export function batchApprovalItems(cards: AgentProposal[]) {
  return cards.map(p => ({
    proposalId: p.id,
    revision: p.revision,
    ...(p.preview?.similarInBatch ? { acknowledgeRepeat: true } : {}),
  }))
}
