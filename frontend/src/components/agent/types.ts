export type AgentSessionStatus = 'idle' | 'running' | 'awaiting_approval' | 'archived'

export interface AgentSession {
  id: string
  userId: number
  title: string
  status: AgentSessionStatus
  summaryText?: string | null
  activeContext?: Record<string, unknown> | null
  pendingProposals?: number
  totalInputTokens?: number
  totalOutputTokens?: number
  lastMessageAt: string
  createdAt: string
  updatedAt: string
}

export interface AgentToolTrace {
  toolCallId: string
  toolName: string
  label: string
  riskTier?: 'R0' | 'R1' | 'R2'
  status: 'running' | 'ok' | 'denied' | 'error'
  durationMs?: number
  cached?: boolean
  error?: string | null
}

export interface AgentTableColumn {
  key: string
  label: string
  align?: 'left' | 'right' | 'center'
}

export interface StockSnapshot {
  productName: string
  productCode?: string
  warehouseId?: number | null
  unit: string
  asOf: string
  allowDecimalQty: boolean
  available: number
  expectedQty: number
  atp: number
}

export type AgentUiBlock =
  | {
      type: 'product_choices'
      items: { code: string; name: string; spec: string; color: string; unit: string }[]
      truncated: boolean
    }
  | {
      type: 'data_table'
      title?: string
      columns: AgentTableColumn[]
      rows: Record<string, unknown>[]
      total?: number
      truncated?: boolean
      asOf?: string
      stock?: StockSnapshot
    }
  | {
      type: 'kpi_cards'
      items: { label: string; value: string; subtext?: string; tone?: 'default' | 'positive' | 'warning' | 'danger' }[]
    }
  | {
      type: 'entity_links'
      items: { label: string; route: string; permission?: string; badge?: string }[]
    }
  | {
      type: 'export_actions'
      items: { label: string; url: string; format?: string; permission?: string }[]
    }
  | {
      type: 'citations'
      items: { docId?: number | null; version?: number; title: string; categoryPath?: string; snippet: string }[]
    }
  | {
      type: 'alerts'
      items: { severity: 'warning' | 'info' | 'error'; title: string; detail: string }[]
    }

export interface AgentProposalPreview {
  title: string
  actionLabel?: string
  issueToPda?: boolean
  similarInBatch?: boolean
  replacementFor?: { id: string; revision: number }
  summaryFields?: { label: string; value: string; emphasis?: boolean }[]
  table?: {
    columns: AgentTableColumn[]
    rows: Record<string, unknown>[]
  } | null
  alerts?: {
    severity: 'warning' | 'info'
    title: string
    detail: string
    kind?: 'preview_refresh' | 'preview_change'
  }[]
  totalCents?: number
  exportable?: boolean
}

export type AgentProposalStatus =
  | 'pending_confirm'
  | 'confirmed'
  | 'executing'
  | 'result_unknown'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'expired'
  | 'rejected'
  | 'escalated'

export interface AgentProposal {
  id: string
  sessionId: string
  messageId?: number | null
  toolName: string
  riskTier: 'R2'
  status: AgentProposalStatus
  revision: number
  preview: AgentProposalPreview
  purchasePriceReview?: 'available' | 'denied'
  redacted?: boolean
  expiresAt: string
  result?: Record<string, unknown> | null
  verification?: {
    verified?: boolean
    orderNo?: string | null
    returnNo?: string | null
    receiptNo?: string | null
    transferNo?: string | null
    checkNo?: string | null
    claimNo?: string | null
    refundNo?: string | null
    route?: string | null
    warning?: string | null
    recoveredFromReceipt?: boolean
    [key: string]: unknown
  } | null
  error?: { code?: string; message?: string; kind?: string } | null
  exportable?: boolean
  createdAt: string
  updatedAt: string
}

export interface AgentMessage {
  id: number | string
  sessionId?: string
  seq?: number
  role: 'user' | 'assistant' | 'tool' | 'system_event'
  content: string
  reasoningContent?: string | null
  toolCalls?: { id: string; function?: { name?: string; arguments?: string } }[] | null
  toolCallId?: string | null
  toolName?: string | null
  uiBlocks?: AgentUiBlock[]
  traces?: AgentToolTrace[]
  metadata?: Record<string, unknown> | null
  createdAt?: string
}

export interface AgentTurnResult {
  session: AgentSession
  message: AgentMessage | null
  proposal: AgentProposal | null
  proposals?: AgentProposal[]
  uiBlocks: AgentUiBlock[]
  traces: { toolName: string; status: string; durationMs: number }[]
}

export interface AgentAuditLogItem {
  id: number
  sessionId: string | null
  proposalId: string | null
  userId: number
  userName: string
  toolName: string
  riskTier: string
  status: string
  durationMs: number
  redactedArgs?: Record<string, unknown> | null
  errorCode: string | null
  errorMessage: string | null
  createdAt: string
}

export interface AgentAuditSummary {
  days: number
  totalCalls: number
  okCalls: number
  successRate: number | null
  deniedCount: number
  errorCount: number
  avgDurationMs: number
  p95DurationMs: number
  totalSessions: number
  totalInputTokens: number
  totalOutputTokens: number
  topTools: { toolName: string; calls: number; avgMs: number; errorCount: number }[]
}

export interface AgentCapabilityItem {
  actions?: string[]
  actionCount?: number
  name: string
  label: string
  domain: string
  riskTier: 'R0' | 'R1' | 'R2'
  description: string
  allowed: boolean
  missingPermissions: string[]
}

export interface AgentCapabilitiesResponse {
  purchasePrice?: boolean
  allowedCount: number
  totalCount: number
  items: AgentCapabilityItem[]
  forbidden: { key: string; label: string; reason: string }[]
}

export interface AgentMeResponse {
  id: number
  username: string
  realName: string
  roleName: string
  warehouseScope: string
}
