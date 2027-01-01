import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { VIRTUAL_LIST_THRESHOLD } from '@/components/shared/VirtualTableBody'
import {
  ArrowDown,
  Check,
  CheckCircle2,
  Copy,
  MessageSquare,
  PanelLeft,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Shield,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react'
import xiaomanLogo from '@/assets/brand/xiaoman-logo.svg'
import { useAuthStore } from '@/store/authStore'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { useXiaomanPetStore } from '@/store/xiaomanPetStore'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { resolveRouteTitle } from '@/router/routeDefinitions'
import { getApiClientBaseURL } from '@/api/client'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { UserAvatar } from '@/components/shared/UserAvatar'
import MessageText from './MessageText'
import AgentBlocks from './AgentBlocks'
import TaskProgress from './TaskProgress'
import ToolTracePanel from './ToolTracePanel'
import ApprovalCard from './ApprovalCard'
import BatchApproval from './BatchApproval'
import { canBatchApprove } from './proposalActions'
import MessageFeedbackBar from './MessageFeedbackBar'
import HabitsDrawer from './HabitsDrawer'
import AgentComposer, { type AttachedTableInfo } from './AgentComposer'
import { useAssistantSession } from './useAssistantSession'
import {
  formatImportedTableBlock,
  looksLikeTabularPaste,
  parseHtmlTableToRows,
  parseSpreadsheetFile,
  parseTsvToRows,
} from './tableImport'
import { DOMAIN_LABELS, RISK_TIER_LABELS } from '@/lib/xiaomanPermissions'
import type { AgentMessage, AgentProposal, AgentToolTrace } from './types'

import { coverage, permissionHint, starterGoals } from './capabilities'

function ReferencedLines({ context }: { context: unknown }) {
  if (!context || typeof context !== 'object' || !('unsavedLines' in context) || !Array.isArray(context.unsavedLines)) return null
  const rows = context.unsavedLines.slice(0, 30).filter(row => Number.isSafeInteger(row?.productId))
  if (!rows.length) return null
  return <details className="max-w-full text-xs text-muted-foreground">
    <summary className="cursor-pointer">提问时引用了 {rows.length} 行未保存明细</summary>
    {rows.map((row, i) => <div key={i}>商品 #{String(row.productId)} · {String(row.quantity ?? '—')} {String(row.unit || '')}</div>)}
  </details>
}

function groupVisibleMessages(rawMessages: AgentMessage[]): {
  message: AgentMessage
  traces: AgentToolTrace[]
  anchorIds: (number | string)[]
  prevUserText: string
}[] {
  const result: { message: AgentMessage; traces: AgentToolTrace[]; anchorIds: (number | string)[]; prevUserText: string }[] = []
  let pendingTraces: AgentToolTrace[] = []
  let pendingAnchors: (number | string)[] = []
  let lastUserText = ''

  for (const m of rawMessages) {
    if (m.role === 'user') {
      if (pendingAnchors.length && result.length) {
        result[result.length - 1].anchorIds.push(...pendingAnchors)
      }
      pendingTraces = []
      pendingAnchors = []
      lastUserText = m.content
      result.push({ message: m, traces: [], anchorIds: [m.id], prevUserText: '' })
    } else if (m.role === 'tool') {
      let ok = true
      let errMsg: string | null = null
      try {
        const parsed = JSON.parse(m.content || '{}') as { ok?: boolean; error?: string | { message?: unknown }; redacted?: boolean }
        if (parsed.ok === false || parsed.redacted) {
          ok = false
          const message = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message
          errMsg = parsed.redacted ? '历史明细已隐藏' : typeof message === 'string' ? message : null
        }
      } catch { /* ignore */ }
      pendingTraces.push({
        toolCallId: m.toolCallId || String(m.id),
        toolName: m.toolName || 'tool',
        label: m.toolName || '业务工具',
        status: ok ? 'ok' : 'error',
        error: errMsg,
      })
    } else if (m.role === 'assistant') {
      const hasBody = Boolean(m.content?.trim()) || Boolean(m.uiBlocks?.length)
      if (!hasBody && m.toolCalls && m.toolCalls.length > 0) {
        pendingAnchors.push(m.id)
        continue
      }
      result.push({
        message: m,
        traces: [...pendingTraces],
        anchorIds: [...pendingAnchors, m.id],
        prevUserText: lastUserText,
      })
      pendingTraces = []
      pendingAnchors = []
    }
  }
  if (pendingAnchors.length && result.length) {
    result[result.length - 1].anchorIds.push(...pendingAnchors)
  }
  return result
}

function WorkspaceInner() {
  const navigate = useNavigate()
  const openWorkspaceTab = useWorkspaceStore(s => s.addTab)
  const pendingSessionId = useXiaomanPetStore(s => s.pendingSessionId)
  const consumePendingSessionId = useXiaomanPetStore(s => s.consumePendingSessionId)

  const {
    me,
    capabilities,
    sessions,
    sessionSearch,
    setSessionSearch,
    refreshSessions,
    activeSessionId,
    activeSession,
    messages,
    proposals,
    streaming,
    proposalBusyId,
    draft,
    error,
    setError,
    openSession, loadEarlier, hasEarlier, loadingEarlier,
    startNewSession,
    sendMessage,
    stopGeneration,
    approveProposal,
    batchApproveProposals,
    rejectProposal,
    recoverProposal,
    renameSession,
    deleteSession,
  } = useAssistantSession()

  const [editing, setEditing] = useState<Pick<AgentProposal, 'id' | 'revision' | 'sessionId'> | null>(null)
  const target = editing && editing.sessionId === activeSessionId ? editing : null
  const [input, setInput] = useState('')
  const [attachedTable, setAttachedTable] = useState<AttachedTableInfo | null>(null)
  const importId = useRef(0)
  const [importingTable, setImportingTable] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deletingSession, setDeletingSession] = useState<{ id: string; title: string } | null>(null)
  const [deletingBusy, setDeletingBusy] = useState(false)
  const [copiedMsgId, setCopiedMsgId] = useState<string | number | null>(null)
  const [habitsOpen, setHabitsOpen] = useState(false)
  const [capsOpen, setCapsOpen] = useState(false)
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef(true)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  // 从桌宠跳转过来时自动打开同一会话（支持 keep-alive 已挂载时再次切入）
  useEffect(() => {
    if (!pendingSessionId) return
    const handoffSessionId = consumePendingSessionId()
    if (handoffSessionId) {
      void openSession(handoffSessionId)
      // 桌宠可能新建了对话或完成了提案，按工作台原筛选同步侧栏。
      void refreshSessions()
    }
  }, [pendingSessionId, consumePendingSessionId, openSession, refreshSessions])

  const getScrollBehavior = (preferred: ScrollBehavior): ScrollBehavior => {
    if (preferred === 'auto') return 'auto'
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return 'auto'
    }
    return preferred
  }

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    isNearBottomRef.current = true
    setShowScrollToBottom(false)
    bottomRef.current?.scrollIntoView?.({ behavior: getScrollBehavior(behavior), block: 'end' })
  }, [])

  const handleMessageScroll = useCallback(() => {
    const el = scrollContainerRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const near = distance < 80
    isNearBottomRef.current = near
    setShowScrollToBottom(!near)
  }, [])

  useEffect(() => {
    if (!isNearBottomRef.current) return
    bottomRef.current?.scrollIntoView?.({ behavior: getScrollBehavior(streaming ? 'auto' : 'smooth'), block: 'end' })
  }, [messages.length, draft.text, draft.traces.length, proposals.length, streaming])

  const openRoute = useCallback((route: string) => {
    const clean = route.startsWith('/') ? route : `/${route}`
    const title = resolveRouteTitle(clean.split(/[?#]/)[0] || '/') || clean
    openWorkspaceTab({ ...buildWorkspaceTabRegistrationFromPath(clean), title })
    navigate(clean)
  }, [navigate, openWorkspaceTab])

  useEffect(() => {
    if (editing && (editing.sessionId !== activeSessionId || !proposals.some(p =>
      p.id === editing.id && p.revision === editing.revision && p.status === 'pending_confirm' && !p.redacted))) {
      setEditing(null)
      setInput('')
    }
  }, [editing, activeSessionId, proposals])

  const handleSubmit = async (customText?: string) => {
    const baseText = (customText ?? input).trim()
    const payloadText = customText !== undefined
      ? baseText
      : (attachedTable
        ? `${baseText || `请核对下方导入的表格「${attachedTable.name}」并按业务需求处理：`}\n\n${attachedTable.blockText}`
        : baseText)
    if (!payloadText || streaming || (customText === undefined && (importingTable || attachedTable?.issues.length))) return
    const prevTable = attachedTable
    if (customText === undefined) {
      setInput('')
      setAttachedTable(null)
    }
    const ok = await sendMessage(payloadText, undefined, customText === undefined && target
      ? { id: target.id, revision: target.revision } : undefined)
    if (ok && customText === undefined) setEditing(null)
    if (!ok && customText === undefined) {
      setInput(baseText)
      setAttachedTable(prevTable)
    }
  }

  const importSpreadsheetFile = useCallback(async function loadSheet(file: File, sheetIndex = 0) {
    const token = ++importId.current
    setImportingTable(true)
    setAttachedTable(null)
    try {
      const sheets: string[] = []
      const rows = await parseSpreadsheetFile(file, sheetIndex, sheets)
      if (token !== importId.current) return
      const formatted = formatImportedTableBlock(file.name, rows.length || sheets.length < 2 ? rows : [['空工作表']])
      if (!rows.length) formatted.issues = ['工作表没有数据，请选择其他工作表']
      setAttachedTable({ name: file.name, ...formatted, sheets, sheetIndex, chooseSheet: index => void loadSheet(file, index) })
      setError(null)
      if (!formatted.issues.length) toast.success('表格已读取，请核对明细与单位')
    } catch (err) {
      const msg = err instanceof Error ? err.message : '表格解析失败，请检查文件格式'
      setError(msg)
      toast.error(msg)
    } finally {
      if (token === importId.current) setImportingTable(false)
    }
  }, [setError])

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.target
    const file = inputEl.files?.[0]
    if (!file) return
    try {
      await importSpreadsheetFile(file)
    } finally {
      inputEl.value = ''
    }
  }

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const html = e.clipboardData?.getData('text/html') || ''
    const plain = e.clipboardData?.getData('text/plain') || ''
    let rows: string[][] = []
    if (html.includes('<table')) {
      rows = parseHtmlTableToRows(html)
    } else if (looksLikeTabularPaste(plain)) {
      rows = parseTsvToRows(plain)
    }
    if (rows.length >= 2) {
      e.preventDefault()
      try {
        const formatted = formatImportedTableBlock('剪贴板表格', rows)
        setAttachedTable({ name: '剪贴板表格', ...formatted })
        setError(null)
      } catch {
        // 解析失败则回退普通文本粘贴
      }
    }
  }

  const handleReviseProposal = useCallback((proposal: AgentProposal) => {
    const title = proposal.preview?.title || proposal.toolName
    setEditing({ id: proposal.id, revision: proposal.revision, sessionId: proposal.sessionId })
    setInput(`请调整「${title}」的预览，修改要求如下\n`)
    inputRef.current?.focus()
  }, [])

  const handleCopyMessage = useCallback(async (id: string | number, content: string) => {
    try {
      await navigator.clipboard?.writeText(content)
      setCopiedMsgId(id)
      setTimeout(() => setCopiedMsgId(prev => (prev === id ? null : prev)), 1500)
    } catch { /* ignore */ }
  }, [])

  const commitRename = async () => {
    if (!renamingId) return
    const targetId = renamingId
    const nextTitle = renameDraft.trim()
    setRenamingId(null)
    if (nextTitle) {
      await renameSession(targetId, nextTitle)
    }
  }

  const visibleMessages = useMemo(() => groupVisibleMessages(messages), [messages])
  const active = useSectionActive()
  const virtual = visibleMessages.length >= VIRTUAL_LIST_THRESHOLD
  const [focusedMessage, setFocusedMessage] = useState<number | string | null>(null)
  const focusedIndex = useMemo(() => focusedMessage == null ? -1 : visibleMessages.findIndex(m =>
    m.message.id === focusedMessage), [focusedMessage, visibleMessages])
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range)
    return focusedIndex < 0 || indexes.includes(focusedIndex) ? indexes : [...indexes, focusedIndex].sort((a, b) => a - b)
  }, [focusedIndex])
  const itemKey = useCallback((index: number) => visibleMessages[index].message.id, [visibleMessages])
  const timeline = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: visibleMessages.length,
    enabled: virtual,
    getScrollElement: () => active ? scrollContainerRef.current : null,
    getItemKey: itemKey,
    rangeExtractor,
    anchorTo: 'end',
    estimateSize: () => 112,
    overscan: 8,
    gap: 20,
  })
  const measured = virtual ? timeline.getVirtualItems() : []
  // 新会话尚未测量、切换到隐藏页时只保留末段。实测高度出来后按滚动位置挂载。
  const renderIndexes = measured.length
    ? measured.map(item => item.index)
    : visibleMessages.slice(virtual ? -16 : 0).map((_, index, rows) => visibleMessages.length - rows.length + index)
  const measuredReady = measured.length > 0
  useEffect(() => { isNearBottomRef.current = true }, [activeSessionId])
  useEffect(() => {
    if (active && isNearBottomRef.current) {
      bottomRef.current?.scrollIntoView?.({ behavior: 'auto', block: 'end' })
    }
  }, [activeSessionId, active, measuredReady])

  const lastUserPrompt = useMemo(() => {
    for (let i = visibleMessages.length - 1; i >= 0; i -= 1) {
      if (visibleMessages[i].message.role === 'user' && visibleMessages[i].message.content?.trim()) {
        return visibleMessages[i].message.content
      }
    }
    return ''
  }, [visibleMessages])

  const handleConfirmDeleteSession = async () => {
    if (!deletingSession) return
    setDeletingBusy(true)
    try {
      await deleteSession(deletingSession.id)
      setDeletingSession(null)
    } finally {
      setDeletingBusy(false)
    }
  }

  const { proposalsByMsgId, trailingProposals, pendingBatch } = useMemo(() => {
    const byMsg = new Map<number | string, AgentProposal[]>()
    const validAnchors = new Set<number | string>()
    for (const g of visibleMessages) {
      for (const aid of g.anchorIds) validAnchors.add(aid)
    }
    const trailing: AgentProposal[] = []
    for (const p of proposals) {
      // 长会话的待办卡固定在末尾，早期消息卸载也能核对原操作。
      const unresolved = ['pending_confirm', 'confirmed', 'executing', 'verifying', 'result_unknown'].includes(p.status)
        || (p.status === 'succeeded' && p.verification?.verified !== true)
      if (!(virtual && unresolved) && p.messageId != null && validAnchors.has(p.messageId)) {
        const list = byMsg.get(p.messageId) || []
        list.push(p)
        byMsg.set(p.messageId, list)
      } else {
        trailing.push(p)
      }
    }
    return {
      proposalsByMsgId: byMsg,
      trailingProposals: trailing,
      pendingBatch: proposals.filter(canBatchApprove),
    }
  }, [proposals, visibleMessages, virtual])

  const renderSidebarBody = (closeMobile?: boolean) => (
    <>
      <div className="p-3 border-b border-border space-y-2.5">
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1">
          <img src={xiaomanLogo} alt="" aria-hidden="true" className="h-7 w-7 rounded-full" />
          <h1 className="text-sm font-semibold leading-tight text-foreground">小满</h1>
          <div className="col-span-2 col-start-2 row-start-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {me ? `${me.roleName} · ${me.warehouseScope}` : '极序自主业务伙伴'}
          </div>
          <button
            type="button"
            onClick={() => {
              startNewSession()
              if (closeMobile) setMobileSidebarOpen(false)
            }}
            className="col-start-3 row-start-1 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>新对话</span>
          </button>
        </div>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
          <input
            type="text"
            value={sessionSearch}
            onChange={e => {
              setSessionSearch(e.target.value)
              void refreshSessions(e.target.value)
            }}
            placeholder="搜索历史对话…"
            aria-label="搜索历史对话"
            className="w-full pl-8 pr-2.5 py-1.5 rounded-lg border border-input bg-muted/40 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:bg-card focus-visible:border-primary/60 focus-visible:ring-2 focus-visible:ring-ring/20"
          />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {sessions.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-muted-foreground">
            暂无历史对话
          </div>
        ) : (
          sessions.map(s => {
            const active = s.id === activeSessionId
            const isEditing = renamingId === s.id
            return (
              <div
                key={s.id}
                className={`group flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg transition-colors ${
                  active ? 'bg-primary text-primary-foreground' : 'hover:bg-muted text-foreground'
                }`}
              >
                {isEditing ? (
                  <div className="flex items-center gap-2 min-w-0 flex-1 px-0.5 py-0.5">
                    <MessageSquare className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-primary-foreground/80' : 'text-muted-foreground'}`} aria-hidden="true" />
                    <input
                      type="text"
                      autoFocus
                      value={renameDraft}
                      onChange={e => setRenameDraft(e.target.value)}
                      onBlur={() => void commitRename()}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                          e.preventDefault()
                          void commitRename()
                        } else if (e.key === 'Escape') {
                          setRenamingId(null)
                        }
                      }}
                      aria-label="重命名对话"
                      className="w-full px-1.5 py-0.5 rounded text-xs bg-card text-foreground border border-input focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => {
                      void openSession(s.id)
                      if (closeMobile) setMobileSidebarOpen(false)
                    }}
                    className="flex items-center gap-2 min-w-0 flex-1 text-left px-0.5 py-0.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <MessageSquare className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-primary-foreground/80' : 'text-muted-foreground'}`} aria-hidden="true" />
                    <span className="text-xs font-medium break-words">{s.title || '新对话'}</span>
                  </button>
                )}
                {!isEditing && (
                  <div className="flex items-center gap-0.5 shrink-0">
                    {(s.pendingProposals ?? 0) > 0 && (
                      <SoftStatusLabel
                        tone="warning"
                        className={`px-1.5 py-0.5 text-xs mr-0.5 ${active ? 'bg-card text-warning-ink border-transparent' : ''}`}
                      >
                        待确认
                      </SoftStatusLabel>
                    )}
                    <button
                      type="button"
                      title="重命名对话"
                      aria-label="重命名对话"
                      onClick={() => {
                        setRenamingId(s.id)
                        setRenameDraft(s.title || '')
                      }}
                      className={`p-1 rounded opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        active
                          ? 'hover:bg-primary-foreground/15 text-primary-foreground/80 hover:text-primary-foreground'
                          : 'hover:bg-muted-foreground/15 text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <Pencil className="w-3 h-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      title="删除对话"
                      aria-label="删除对话"
                      onClick={() => setDeletingSession({ id: s.id, title: s.title || '新对话' })}
                      className={`p-1 rounded opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        active
                          ? 'hover:bg-primary-foreground/15 text-primary-foreground/80 hover:text-primary-foreground'
                          : 'hover:bg-destructive/10 text-muted-foreground hover:text-destructive-ink'
                      }`}
                    >
                      <Trash2 className="w-3 h-3" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      <div className="p-2.5 border-t border-border flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => {
            setHabitsOpen(true)
            if (closeMobile) setMobileSidebarOpen(false)
          }}
          className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-border bg-card hover:bg-muted text-xs text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
          <span>我的习惯</span>
        </button>
        <button
          type="button"
          onClick={() => {
            setCapsOpen(true)
            if (closeMobile) setMobileSidebarOpen(false)
          }}
          className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-border bg-card hover:bg-muted text-xs text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Shield className="w-3.5 h-3.5" aria-hidden="true" />
          <span>我的权限</span>
        </button>
      </div>
    </>
  )

  return (
    <div className="flex h-full min-h-0 bg-background text-foreground overflow-hidden">
      {/* 左侧会话边栏（桌面常驻，窄屏通过 Sheet 唤出） */}
      <aside className="hidden md:flex w-64 shrink-0 border-r border-border bg-card flex-col min-h-0">
        {renderSidebarBody(false)}
      </aside>

      <Sheet open={mobileSidebarOpen} onOpenChange={setMobileSidebarOpen}>
        <SheetContent side="left" className="flex h-full w-72 flex-col gap-0 p-0">
          <SheetHeader className="sr-only">
            <SheetTitle>历史对话与小满菜单</SheetTitle>
            <SheetDescription>切换历史对话、管理个人习惯或查看已授权能力</SheetDescription>
          </SheetHeader>
          {renderSidebarBody(true)}
        </SheetContent>
      </Sheet>

      {/* 右侧主对话区 */}
      <section aria-label="小满对话区" className="relative flex-1 flex flex-col min-w-0 min-h-0">
        <header className={`px-4 sm:px-5 py-2.5 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0 ${activeSession ? '' : 'md:hidden'}`}>
          <div className="min-w-0 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileSidebarOpen(true)}
              aria-label="打开历史对话边栏"
              className="md:hidden inline-flex h-7 w-7 items-center justify-center rounded-md border border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <PanelLeft className="w-4 h-4" aria-hidden="true" />
            </button>
            <h2 className="text-sm font-semibold text-foreground break-words">{activeSession?.title || '小满业务伙伴'}</h2>
            {activeSession && ((activeSession.totalInputTokens ?? 0) + (activeSession.totalOutputTokens ?? 0)) > 0 && (
              <span
                title={`输入 ${activeSession.totalInputTokens ?? 0} / 输出 ${activeSession.totalOutputTokens ?? 0} tokens`}
                className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground tabular-nums shrink-0"
              >
                {(((activeSession.totalInputTokens ?? 0) + (activeSession.totalOutputTokens ?? 0)) / 1000).toFixed(1)}k tok
              </span>
            )}
          </div>
          {activeSession && (
            <div className="hidden sm:block text-xs text-muted-foreground shrink-0">
              自主规划 · 实时权限校验 · 写入须人工确认
            </div>
          )}
        </header>

        <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleMessageScroll}
          className="flex-1 overflow-y-auto px-4 sm:px-8 py-6"
        >
          <div className="max-w-3xl mx-auto space-y-5">
            {hasEarlier && <button type="button" className="mx-auto block rounded-lg border px-3 py-1.5 text-xs text-muted-foreground"
              disabled={loadingEarlier || streaming} onClick={() => void loadEarlier()}>{loadingEarlier ? '加载中…' : '加载更早的消息'}</button>}
            {visibleMessages.length === 0 && !streaming ? (
              <div className="pt-4 pb-3 space-y-4">
                <div className="text-center space-y-2">
                  <img src={xiaomanLogo} alt="" aria-hidden="true" className="w-12 h-12 mx-auto rounded-full shadow-sm" />
                  <h2 className="text-lg font-semibold text-foreground">今天先处理什么？</h2>
                  <p className="text-xs text-muted-foreground max-w-lg mx-auto leading-relaxed">
                    小满按当前账号权限和仓库范围查询，写入前由你确认。
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {sessions.slice().sort((a, b) => (b.pendingProposals ?? 0) - (a.pendingProposals ?? 0)).slice(0, 1).map(s =>
                    <button type="button" key={s.id} onClick={() => void openSession(s.id)}
                      className="sm:col-span-2 rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 min-w-0 text-left text-xs text-primary whitespace-normal [overflow-wrap:anywhere]">
                      {s.pendingProposals ? '待核对 ' + s.pendingProposals + ' 项' : '继续上次工作'} · {s.title}
                    </button>)}
                  {starterGoals(capabilities).slice(0, 4).map((g, idx) => (
                    <button
                      key={idx}
                      type="button"
                      title={g.prompt}
                      onClick={() => void handleSubmit(g.prompt)}
                      className="text-left p-3 rounded-xl border border-border bg-card hover:border-primary/50 hover:bg-muted/30 hover:shadow-sm transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <div className="text-xs font-semibold text-foreground">{g.title}</div>
                      <div className="text-xs text-muted-foreground mt-1 break-words leading-relaxed">{g.summary}</div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                <div
                  className={measured.length ? 'relative' : 'space-y-5'}
                  style={measured.length ? { height: timeline.getTotalSize() } : undefined}
                >
                {renderIndexes.map((msgIdx, position) => {
                  const { message, traces, anchorIds, prevUserText } = visibleMessages[msgIdx]
                  const item = measured[position]
                  const anchoredProposals = anchorIds.flatMap(aid => proposalsByMsgId.get(aid) || [])
                  const isLastAssistant = message.role === 'assistant' && msgIdx === visibleMessages.length - 1
                  const hasWideContent =
                    message.role === 'assistant' &&
                    (Boolean(message.uiBlocks?.some(b => b.type === 'data_table' || b.type === 'kpi_cards' || b.type === 'product_choices')) ||
                      /\n\|[\s:-]+\|/.test(message.content || ''))
                  return (
                    <div
                      key={message.id}
                      data-index={msgIdx}
                      className="space-y-2.5"
                      ref={item ? timeline.measureElement : undefined}
                      style={item ? { position: 'absolute', width: '100%', top: 0, transform: `translateY(${item.start}px)` } : undefined}
                      onFocusCapture={() => setFocusedMessage(message.id)}
                      onBlurCapture={event => {
                        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocusedMessage(null)
                      }}
                    >
                      {message.role === 'user' ? (
                        <div className="group flex items-start justify-end gap-2.5">
                          <div className="flex min-w-0 max-w-[78%] flex-col items-end gap-1">
                            <div className="rounded-2xl rounded-tr-sm bg-primary px-4 py-2.5 text-[13.5px] leading-relaxed text-primary-foreground whitespace-pre-wrap break-words shadow-sm">
                              {message.content}
                            </div>
                            <ReferencedLines context={message.metadata?.activeContext} />
                            <button
                              type="button"
                              onClick={() => void handleCopyMessage(message.id, message.content)}
                              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                                copiedMsgId === message.id ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
                              }`}
                              title="复制消息内容"
                            >
                              {copiedMsgId === message.id ? <Check className="w-3 h-3 text-success-ink" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
                              <span>{copiedMsgId === message.id ? '已复制' : '复制'}</span>
                            </button>
                          </div>
                          <UserAvatar size="base" rounded="full" className="mt-0.5 ring-1 ring-border shadow-xs" />
                        </div>
                      ) : (
                        <div className="flex items-start justify-start gap-2.5">
                          <img
                            src={xiaomanLogo}
                            alt=""
                            aria-hidden="true"
                            className="mt-0.5 size-8 shrink-0 rounded-full bg-card ring-1 ring-border shadow-xs"
                          />
                          <div className={hasWideContent ? 'min-w-0 flex-1 max-w-[92%]' : 'min-w-0 max-w-[84%]'}>
                            <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                              <span>小满</span>
                            </div>
                            <div className="rounded-2xl rounded-tl-sm bg-card border border-border px-4 py-3 shadow-xs">
                              <TaskProgress state={message.metadata?.taskState} proposals={proposals} traces={traces} />
                              <MessageText text={message.content} onNavigate={openRoute} />
                              <AgentBlocks blocks={message.uiBlocks} onNavigate={openRoute}
                                onDraft={streaming || proposalBusyId || target || attachedTable || importingTable || input ? undefined : text => {
                                  setInput(text)
                                  inputRef.current?.focus()
                                }} />
                              {Array.isArray(message.metadata?.habitReferences) && <details className="mt-2 text-xs text-muted-foreground">
                                <summary className="cursor-pointer">本轮参考了 {message.metadata.habitReferences.length} 条个人习惯</summary>
                                <ul className="list-disc pl-4">{message.metadata.habitReferences.map((v, i) => <li key={i}>{String(v)}</li>)}</ul>
                                <button type="button" className="mt-1 text-primary" onClick={() => setHabitsOpen(true)}>管理或停用习惯</button>
                              </details>}
                              <div className="mt-2 pt-2 border-t border-border/70 flex flex-wrap items-center justify-between gap-2">
                                <MessageFeedbackBar
                                  conversationId={activeSessionId}
                                  taskId={null}
                                  turnSeq={message.seq ?? msgIdx + 1}
                                  userQuery={prevUserText}
                                  replyText={message.content}
                                  showCopy={false}
                                />
                                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                                  <button
                                    type="button"
                                    onClick={() => void handleCopyMessage(message.id, message.content)}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-muted hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    title="复制回复全文"
                                  >
                                    {copiedMsgId === message.id ? <Check className="w-3 h-3 text-success-ink" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
                                    <span>{copiedMsgId === message.id ? '已复制' : '复制'}</span>
                                  </button>
                                  {isLastAssistant && prevUserText && !streaming && (
                                    <button
                                      type="button"
                                      onClick={() => void handleSubmit(prevUserText)}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-muted hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                      title="基于上一条问题重新分析"
                                    >
                                      <RotateCcw className="w-3 h-3" aria-hidden="true" />
                                      <span>重新生成</span>
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      )}
                      {anchoredProposals.length > 0 && (
                        <div className="space-y-2.5 sm:pl-10">
                          {anchoredProposals.map((p: AgentProposal) => (
                            <ApprovalCard
                              key={p.id}
                              proposal={p}
                              busy={proposalBusyId === p.id || proposalBusyId === 'batch' || streaming}
                              onApprove={prop => void approveProposal(prop)}
                              onReject={prop => void rejectProposal(prop)}
                              original={proposals.find(o => o.id === p.preview?.replacementFor?.id)} onRevise={handleReviseProposal}
                              onRecover={prop => void recoverProposal(prop)}
                              onNavigate={openRoute}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
                </div>

                {trailingProposals.length > 0 && (
                  <div className="space-y-2.5 sm:pl-10">
                    {trailingProposals.map((p: AgentProposal) => (
                      <ApprovalCard
                        key={p.id}
                        proposal={p}
                        busy={proposalBusyId === p.id || proposalBusyId === 'batch' || streaming}
                        onApprove={prop => void approveProposal(prop)}
                        onReject={prop => void rejectProposal(prop)}
                        original={proposals.find(o => o.id === p.preview?.replacementFor?.id)} onRevise={handleReviseProposal}
                        onRecover={prop => void recoverProposal(prop)}
                        onNavigate={openRoute}
                      />
                    ))}
                  </div>
                )}

                {pendingBatch.length >= 2 && <BatchApproval cards={pendingBatch}
                  busy={Boolean(proposalBusyId) || streaming} submit={() => void batchApproveProposals(pendingBatch)} />}

                {streaming && (
                  <div className="flex items-start justify-start gap-2.5">
                    <img
                      src={xiaomanLogo}
                      alt=""
                      aria-hidden="true"
                      className="mt-0.5 size-8 shrink-0 rounded-full bg-card ring-1 ring-border shadow-xs"
                    />
                    <div className="min-w-0 flex-1 max-w-[92%]">
                      <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                        <span>小满</span>
                      </div>
                      <div className="rounded-2xl rounded-tl-sm bg-card border border-primary/35 px-4 py-3 shadow-xs">
                        <ToolTracePanel
                          traces={draft.traces}
                          reasoning={draft.reasoning}
                          stepStatus={draft.stepStatus}
                          defaultOpen={true}
                        />
                        {draft.text && <MessageText text={draft.text} onNavigate={openRoute} />}
                        <AgentBlocks blocks={draft.uiBlocks} onNavigate={openRoute} />
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}

            {error && (
              <div role="alert" className="flex items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive-ink">
                <span>{error}</span>
                <button
                  type="button"
                  onClick={() => setError(null)}
                  aria-label="关闭错误提示"
                  className="rounded p-0.5 text-destructive-ink/80 hover:text-destructive-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        </div>

        {showScrollToBottom && visibleMessages.length > 0 && (
          <div className="pointer-events-none flex justify-center pb-1 sm:absolute sm:inset-x-0 sm:bottom-3 sm:z-10 sm:pb-0">
            <button
              type="button"
              // 长列表沿途测量会调整滚动位置，可能打断浏览器的平滑滚动。
              onClick={() => scrollToBottom(virtual ? 'auto' : 'smooth')}
              className="pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-border bg-card/95 px-3 py-1 text-xs font-medium text-foreground shadow-md hover:bg-muted transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
              <span>回到底部</span>
            </button>
          </div>
        )}
        </div>

        {/* 底部输入框 */}
        {!target && proposals.some(p => p.status === 'pending_confirm' && !p.redacted) &&
          <p className="mx-auto mb-1 px-4 text-xs text-muted-foreground">可以继续追问，待确认卡会保留。需要改单请点“修改这张”。</p>}
        {target && <div className="mx-4 flex justify-between gap-2 text-xs text-muted-foreground" role="status">
          正在修改原卡 v{target.revision}，生成新版后可比对，原卡暂时保留。
          <button type="button" className="text-primary" onClick={() => { setEditing(null); setInput('') }}>退出修改</button>
        </div>}
        <AgentComposer
          input={input}
          onInputChange={setInput}
          onSubmit={() => void handleSubmit()}
          onStop={stopGeneration}
          onPaste={handlePaste}
          onFileChange={e => void handleFileChange(e)}
          onFileDrop={file => void importSpreadsheetFile(file)}
          streaming={streaming}
          importingTable={importingTable}
          lastUserPrompt={lastUserPrompt}
          attachedTable={attachedTable}
          onClearAttachedTable={() => setAttachedTable(null)}
          inputRef={inputRef}
          fileInputRef={fileInputRef}
        />
      </section>

      <HabitsDrawer open={habitsOpen} onClose={() => setHabitsOpen(false)} />

      {/* 动态能力与安全红线弹窗（直接由后端 Tool Registry + 实时 RBAC 驱动） */}
      <Dialog open={capsOpen} onOpenChange={setCapsOpen}>
        <DialogContent className="max-w-2xl max-h-[82vh] flex flex-col p-0 overflow-hidden gap-0">
          <DialogHeader className="px-5 py-3.5 border-b border-border bg-card text-left">
            <DialogTitle className="text-sm font-semibold text-foreground">
              我的小满可用能力与安全边界
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground mt-0.5">
              {me ? `${me.realName}（${me.roleName} · ${me.warehouseScope}）` : ''}
              {capabilities ? ` · 当前已授权 ${capabilities.allowedCount} / ${capabilities.totalCount} 项业务工具` : ''}
            </DialogDescription>
          </DialogHeader>

          <div role="region" aria-label="小满权限明细" tabIndex={0}
            className="flex-1 overflow-y-auto p-5 space-y-4 bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            {capabilities && (
              <>
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-foreground">已授权与受限业务工具</div>
                  <p className="text-xs text-muted-foreground">{capabilities.purchasePrice
                    ? '可查看进价 · 仅在明确询问具体商品或主动查看采购确认卡时展示。' : '当前无进价查看权。'}</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {capabilities.items.map(item => (
                      <div
                        key={item.name}
                        title={permissionHint(item)}
                        className={`rounded-lg border p-2.5 text-xs ${
                          item.allowed ? 'border-border bg-card' : 'border-border/60 bg-muted/40 opacity-75'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-foreground break-words">{item.label}</span>
                          <SoftStatusLabel
                            tone={item.riskTier === 'R2' ? 'warning' : 'success'}
                            className="shrink-0 text-xs"
                          >
                            {RISK_TIER_LABELS[item.riskTier] || item.riskTier}
                          </SoftStatusLabel>
                        </div>
                        <div className="text-xs text-muted-foreground mt-1 flex items-center justify-between gap-2">
                          <span>{DOMAIN_LABELS[item.domain] || item.domain}</span>
                          {item.allowed ? (
                            <span className="inline-flex items-center gap-0.5 text-success-ink shrink-0">
                              <CheckCircle2 className="w-3 h-3" aria-hidden="true" /> {coverage(item)}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">{permissionHint(item)}</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5 pt-2 border-t border-border">
                  <div className="text-xs font-semibold text-destructive-ink">系统硬禁止（R3，永不由小满代执行）</div>
                  {capabilities.forbidden.map(f => (
                    <div key={f.key} className="rounded-lg bg-destructive/10 border border-destructive/25 px-3 py-2 text-xs">
                      <div className="font-medium text-destructive-ink">{f.label}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">{f.reason}</div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>

          <DialogFooter className="px-5 py-3 border-t border-border bg-card">
            <Button type="button" variant="outline" size="sm" onClick={() => setCapsOpen(false)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deletingSession)}
        title="确认删除该对话？"
        description={deletingSession ? `删除后将无法恢复「${deletingSession.title}」的对话记录。` : ''}
        confirmText="确认删除"
        variant="destructive"
        loading={deletingBusy}
        onConfirm={() => void handleConfirmDeleteSession()}
        onCancel={() => { if (!deletingBusy) setDeletingSession(null) }}
      />
    </div>
  )
}

export default function AgentWorkspace() {
  const generation = useAuthStore(s => JSON.stringify([s.sessionGeneration, s.user?.id, s.user?.roleId, s.user?.permissions]))
  const server = getApiClientBaseURL()
  return <WorkspaceInner key={`${generation}:${server}`} />
}
