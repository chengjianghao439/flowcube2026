import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  ArrowUp,
  Check,
  CheckCircle2,
  Copy,
  FileSpreadsheet,
  MessageSquare,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Shield,
  SlidersHorizontal,
  Square,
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
import MessageText from './MessageText'
import AgentBlocks from './AgentBlocks'
import ToolTracePanel from './ToolTracePanel'
import ApprovalCard from './ApprovalCard'
import MessageFeedbackBar from './MessageFeedbackBar'
import HabitsDrawer from './HabitsDrawer'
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
import './xiaoman.css'

const STARTER_GOALS = [
  { title: '跨模块经营诊断', prompt: '帮我结合今天的待审批、低库存补货建议和超期未收应收账款，梳理出最优先要处理的三件事。' },
  { title: '查库存并准备草稿', prompt: '先查一下核心畅销商品在各仓库的现存和预占情况，告诉我哪些存在缺口。' },
  { title: '客户交易与往来核查', prompt: '帮我查一下最近 30 天销售额最高的前 5 个客户，以及他们当前的未结应收余额。' },
  { title: '结合知识库做选型', prompt: '检索一下产品知识库里关于缓冲铰链选型和安装参数的说明，并顺便看看相关商品库存。' },
]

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
        const parsed = JSON.parse(m.content || '{}') as { ok?: boolean; error?: string }
        if (parsed.ok === false) {
          ok = false
          errMsg = parsed.error || null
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
    openSession,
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

  const [input, setInput] = useState('')
  const [attachedTable, setAttachedTable] = useState<{
    name: string
    blockText: string
    rowCount: number
    colCount: number
    truncated: boolean
  } | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [copiedMsgId, setCopiedMsgId] = useState<string | number | null>(null)
  const [habitsOpen, setHabitsOpen] = useState(false)
  const [capsOpen, setCapsOpen] = useState(false)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  // 从桌宠跳转过来时自动打开同一会话（支持 keep-alive 已挂载时再次切入）
  useEffect(() => {
    if (!pendingSessionId) return
    const handoffSessionId = consumePendingSessionId()
    if (handoffSessionId) {
      void openSession(handoffSessionId)
    }
  }, [pendingSessionId, consumePendingSessionId, openSession])

  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
  }, [messages.length, draft.text, draft.traces.length, proposals.length])

  const openRoute = useCallback((route: string) => {
    const clean = route.startsWith('/') ? route : `/${route}`
    const title = resolveRouteTitle(clean.split(/[?#]/)[0] || '/') || clean
    openWorkspaceTab({ ...buildWorkspaceTabRegistrationFromPath(clean), title })
    navigate(clean)
  }, [navigate, openWorkspaceTab])

  const handleSubmit = async (customText?: string) => {
    const baseText = (customText ?? input).trim()
    const payloadText = customText !== undefined
      ? baseText
      : (attachedTable
        ? `${baseText || `请核对下方导入的表格「${attachedTable.name}」并按业务需求处理：`}\n\n${attachedTable.blockText}`
        : baseText)
    if (!payloadText || streaming) return
    const prevTable = attachedTable
    if (customText === undefined) {
      setInput('')
      setAttachedTable(null)
    }
    const ok = await sendMessage(payloadText)
    if (!ok && customText === undefined) {
      setInput(baseText)
      setAttachedTable(prevTable)
    }
  }

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const rows = await parseSpreadsheetFile(file)
      const formatted = formatImportedTableBlock(file.name, rows)
      setAttachedTable({ name: file.name, ...formatted })
      setError(null)
      inputRef.current?.focus()
    } catch (err) {
      setError(err instanceof Error ? err.message : '表格解析失败，请检查文件格式')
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
    setInput(`请把上面待确认的「${title}」按以下要求重新调整：`)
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

  const { proposalsByMsgId, trailingProposals, pendingBatch } = useMemo(() => {
    const byMsg = new Map<number | string, AgentProposal[]>()
    const validAnchors = new Set<number | string>()
    for (const g of visibleMessages) {
      for (const aid of g.anchorIds) validAnchors.add(aid)
    }
    const trailing: AgentProposal[] = []
    for (const p of proposals) {
      if (p.messageId != null && validAnchors.has(p.messageId)) {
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
      pendingBatch: proposals.filter(p => p.status === 'pending_confirm'),
    }
  }, [proposals, visibleMessages])

  return (
    <div className="flex h-full min-h-0 bg-slate-50/60 text-slate-900 overflow-hidden">
      {/* 左侧会话边栏 */}
      <aside className="w-64 shrink-0 border-r border-slate-200 bg-white flex flex-col min-h-0">
        <div className="p-3 border-b border-slate-100 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <img src={xiaomanLogo} alt="小满" className="w-7 h-7 rounded-full shrink-0" />
              <div className="min-w-0">
                <h1 className="text-sm font-semibold text-slate-900 leading-tight">小满</h1>
                <div className="text-[11px] text-slate-500 break-words">
                  {me ? `${me.roleName} · ${me.warehouseScope}` : '极序自主业务伙伴'}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={startNewSession}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium shrink-0 transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新对话</span>
            </button>
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={sessionSearch}
              onChange={e => {
                setSessionSearch(e.target.value)
                void refreshSessions(e.target.value)
              }}
              placeholder="搜索历史对话…"
              className="w-full pl-8 pr-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50/70 text-xs focus:outline-none focus:bg-white focus:border-slate-400"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {sessions.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-slate-400">
              暂无历史对话，直接描述你的业务目标即可开始。
            </div>
          ) : (
            sessions.map(s => {
              const active = s.id === activeSessionId
              const isEditing = renamingId === s.id
              return (
                <div
                  key={s.id}
                  className={`group flex items-center justify-between gap-1.5 px-2.5 py-2 rounded-lg cursor-pointer transition-colors ${
                    active ? 'bg-slate-900 text-white' : 'hover:bg-slate-100 text-slate-700'
                  }`}
                  onClick={() => {
                    if (!isEditing) void openSession(s.id)
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <MessageSquare className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-slate-300' : 'text-slate-400'}`} />
                    {isEditing ? (
                      <input
                        type="text"
                        autoFocus
                        value={renameDraft}
                        onClick={e => e.stopPropagation()}
                        onChange={e => setRenameDraft(e.target.value)}
                        onBlur={() => void commitRename()}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void commitRename()
                          } else if (e.key === 'Escape') {
                            setRenamingId(null)
                          }
                        }}
                        className="w-full px-1.5 py-0.5 rounded text-xs bg-white text-slate-900 border border-slate-300 focus:outline-none"
                      />
                    ) : (
                      <span className="text-xs font-medium break-words">{s.title || '新对话'}</span>
                    )}
                  </div>
                  {!isEditing && (
                    <div className="flex items-center gap-0.5 shrink-0">
                      {(s.pendingProposals ?? 0) > 0 && (
                        <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold mr-0.5 ${
                          active ? 'bg-amber-400 text-slate-900' : 'bg-amber-100 text-amber-800'
                        }`}>
                          待确认
                        </span>
                      )}
                      <button
                        type="button"
                        title="重命名对话"
                        onClick={e => {
                          e.stopPropagation()
                          setRenamingId(s.id)
                          setRenameDraft(s.title || '')
                        }}
                        className={`p-1 rounded opacity-0 group-hover:opacity-100 transition-opacity ${
                          active ? 'hover:bg-slate-700 text-slate-300' : 'hover:bg-slate-200 text-slate-400 hover:text-slate-700'
                        }`}
                      >
                        <Pencil className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        title="删除对话"
                        onClick={e => {
                          e.stopPropagation()
                          void deleteSession(s.id)
                        }}
                        className={`p-1 rounded opacity-0 group-hover:opacity-100 transition-opacity ${
                          active ? 'hover:bg-slate-700 text-slate-300' : 'hover:bg-slate-200 text-slate-400 hover:text-rose-600'
                        }`}
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>

        <div className="p-2.5 border-t border-slate-100 flex items-center justify-between gap-1.5">
          <button
            type="button"
            onClick={() => setHabitsOpen(true)}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs text-slate-700"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>我的习惯</span>
          </button>
          <button
            type="button"
            onClick={() => setCapsOpen(true)}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs text-slate-700"
          >
            <Shield className="w-3.5 h-3.5" />
            <span>我的权限</span>
          </button>
        </div>
      </aside>

      {/* 右侧主对话区 */}
      <main className="flex-1 flex flex-col min-w-0 min-h-0">
        {activeSession && (
          <header className="px-5 py-2.5 border-b border-slate-200 bg-white/90 flex items-center justify-between gap-3 shrink-0">
            <div className="min-w-0 flex items-center gap-2">
              <h1 className="text-sm font-semibold text-slate-900 break-words">{activeSession.title}</h1>
              {((activeSession.totalInputTokens ?? 0) + (activeSession.totalOutputTokens ?? 0)) > 0 && (
                <span
                  title={`输入 ${activeSession.totalInputTokens ?? 0} / 输出 ${activeSession.totalOutputTokens ?? 0} tokens`}
                  className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 tabular-nums shrink-0"
                >
                  {(((activeSession.totalInputTokens ?? 0) + (activeSession.totalOutputTokens ?? 0)) / 1000).toFixed(1)}k tok
                </span>
              )}
            </div>
            <div className="text-[11px] text-slate-400 shrink-0">
              自主规划 · 实时权限校验 · 写入须人工确认
            </div>
          </header>
        )}

        <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6">
          <div className="max-w-3xl mx-auto space-y-5">
            {visibleMessages.length === 0 && !streaming ? (
              <div className="pt-10 pb-6 space-y-6">
                <div className="text-center space-y-2">
                  <img src={xiaomanLogo} alt="小满" className="w-12 h-12 mx-auto rounded-full shadow-sm" />
                  <h2 className="text-lg font-semibold text-slate-900">直接告诉我你想达成的业务目标</h2>
                  <p className="text-xs text-slate-500 max-w-lg mx-auto leading-relaxed">
                    小满会基于你当前账号的权限与仓库范围，自主拆解任务、跨模块查证数据、核对业务规则，并在涉及任何写入操作前生成待确认卡片由你把关。
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {STARTER_GOALS.map((g, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => void handleSubmit(g.prompt)}
                      className="text-left p-3.5 rounded-xl border border-slate-200 bg-white hover:border-slate-400 hover:shadow-sm transition-all"
                    >
                      <div className="text-xs font-semibold text-slate-900">{g.title}</div>
                      <div className="text-xs text-slate-500 mt-1 break-words leading-relaxed">{g.prompt}</div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                {visibleMessages.map(({ message, traces, anchorIds, prevUserText }, msgIdx) => {
                  const anchoredProposals = anchorIds.flatMap(aid => proposalsByMsgId.get(aid) || [])
                  const isLastAssistant = message.role === 'assistant' && msgIdx === visibleMessages.length - 1
                  return (
                    <div key={message.id} className="space-y-2.5">
                      <div className={`flex ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                        {message.role === 'user' ? (
                          <div className="max-w-[82%] rounded-2xl rounded-tr-sm bg-slate-900 text-white px-4 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap break-words shadow-sm">
                            {message.content}
                          </div>
                        ) : (
                          <div className="w-full max-w-full rounded-2xl bg-white border border-slate-200/80 px-4 py-3 shadow-xs">
                            <ToolTracePanel traces={traces} reasoning={message.reasoningContent} />
                            <MessageText text={message.content} onNavigate={openRoute} />
                            <AgentBlocks blocks={message.uiBlocks} onNavigate={openRoute} />
                            <div className="mt-2 pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                              <MessageFeedbackBar
                                conversationId={activeSessionId}
                                taskId={null}
                                turnSeq={message.seq ?? msgIdx + 1}
                                userQuery={prevUserText}
                                replyText={message.content}
                              />
                              <div className="flex items-center gap-1 text-[11px] text-slate-500">
                                <button
                                  type="button"
                                  onClick={() => void handleCopyMessage(message.id, message.content)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-100 hover:text-slate-800 transition-colors"
                                  title="复制回复全文"
                                >
                                  {copiedMsgId === message.id ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                                  <span>{copiedMsgId === message.id ? '已复制' : '复制'}</span>
                                </button>
                                {isLastAssistant && prevUserText && !streaming && (
                                  <button
                                    type="button"
                                    onClick={() => void handleSubmit(prevUserText)}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-100 hover:text-slate-800 transition-colors"
                                    title="基于上一条问题重新分析"
                                  >
                                    <RotateCcw className="w-3 h-3" />
                                    <span>重新生成</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                      {anchoredProposals.map((p: AgentProposal) => (
                        <ApprovalCard
                          key={p.id}
                          proposal={p}
                          busy={proposalBusyId === p.id || proposalBusyId === 'batch' || streaming}
                          onApprove={prop => void approveProposal(prop)}
                          onReject={prop => void rejectProposal(prop)}
                          onRevise={handleReviseProposal}
                          onRecover={prop => void recoverProposal(prop)}
                          onNavigate={openRoute}
                        />
                      ))}
                    </div>
                  )
                })}

                {trailingProposals.map((p: AgentProposal) => (
                  <ApprovalCard
                    key={p.id}
                    proposal={p}
                    busy={proposalBusyId === p.id || proposalBusyId === 'batch' || streaming}
                    onApprove={prop => void approveProposal(prop)}
                    onReject={prop => void rejectProposal(prop)}
                    onRevise={handleReviseProposal}
                    onRecover={prop => void recoverProposal(prop)}
                    onNavigate={openRoute}
                  />
                ))}

                {pendingBatch.length >= 2 && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50/90 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-amber-900">
                      当前共有 {pendingBatch.length} 项待确认业务操作，可逐张核对，或确认无误后一键批量执行
                    </span>
                    <button
                      type="button"
                      disabled={Boolean(proposalBusyId) || streaming}
                      onClick={() => void batchApproveProposals(pendingBatch)}
                      className="px-3.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-medium disabled:opacity-50"
                    >
                      一键全部确认（{pendingBatch.length} 项）
                    </button>
                  </div>
                )}

                {streaming && (
                  <div className="w-full rounded-2xl bg-white border border-blue-200/80 px-4 py-3 shadow-xs">
                    <ToolTracePanel
                      traces={draft.traces}
                      reasoning={draft.reasoning}
                      stepStatus={draft.stepStatus}
                      defaultOpen={true}
                    />
                    {draft.text && <MessageText text={draft.text} onNavigate={openRoute} />}
                    <AgentBlocks blocks={draft.uiBlocks} onNavigate={openRoute} />
                  </div>
                )}
              </>
            )}

            {error && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800">
                <span>{error}</span>
                <button type="button" onClick={() => setError(null)} className="text-rose-500 hover:text-rose-700">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        </div>

        {/* 底部输入框 */}
        <div className="px-4 sm:px-8 pb-4 pt-2 bg-gradient-to-t from-slate-50 via-slate-50/95 to-transparent shrink-0">
          <div className="max-w-3xl mx-auto space-y-2">
            {attachedTable && (
              <div className="inline-flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50/80 px-3 py-1.5 text-xs text-blue-900">
                <FileSpreadsheet className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                <span className="font-medium break-words max-w-[220px]">{attachedTable.name}</span>
                <span className="text-blue-700/80">
                  {attachedTable.rowCount} 行 × {attachedTable.colCount} 列
                  {attachedTable.truncated ? '（已按长度截取）' : ''}
                </span>
                <button
                  type="button"
                  onClick={() => setAttachedTable(null)}
                  className="p-0.5 rounded hover:bg-blue-100 text-blue-600"
                  title="移除导入表格"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
            <div className="rounded-2xl border border-slate-300 bg-white shadow-sm focus-within:border-slate-500 transition-colors p-2 flex items-end gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.csv,.tsv,.txt"
                className="hidden"
                onChange={e => void handleFileChange(e)}
              />
              <button
                type="button"
                disabled={streaming}
                onClick={() => fileInputRef.current?.click()}
                title="导入 Excel (.xlsx) 或 CSV 表格（也可直接从 Excel 复制粘贴）"
                className="p-2.5 rounded-xl border border-slate-200 hover:bg-slate-100 text-slate-600 disabled:opacity-40 transition-colors shrink-0"
              >
                <FileSpreadsheet className="w-4 h-4" />
              </button>
              <textarea
                ref={inputRef}
                rows={2}
                value={input}
                onChange={e => setInput(e.target.value)}
                onPaste={handlePaste}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void handleSubmit()
                  }
                }}
                placeholder="描述你的业务目标，或直接粘贴/导入 Excel 报价单让小满核库存、建草稿…（Enter 发送，Shift+Enter 换行）"
                className="flex-1 resize-none border-0 bg-transparent px-2 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none max-h-40"
              />
              {streaming ? (
                <button
                  type="button"
                  onClick={stopGeneration}
                  title="停止生成"
                  className="p-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white transition-colors shrink-0"
                >
                  <Square className="w-4 h-4 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!input.trim() && !attachedTable}
                  onClick={() => void handleSubmit()}
                  title="发送"
                  className="p-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-400 text-white transition-colors shrink-0"
                >
                  <ArrowUp className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </main>

      <HabitsDrawer open={habitsOpen} onClose={() => setHabitsOpen(false)} />

      {/* 动态能力与安全红线弹窗（直接由后端 Tool Registry + 实时 RBAC 驱动） */}
      {capsOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => setCapsOpen(false)}>
          <div
            className="w-full max-w-2xl max-h-[82vh] bg-white rounded-2xl shadow-xl flex flex-col overflow-hidden"
            onClick={e => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">我的小满可用能力与安全边界</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {me ? `${me.realName}（${me.roleName} · ${me.warehouseScope}）` : ''}
                  {capabilities ? ` · 当前已授权 ${capabilities.allowedCount} / ${capabilities.totalCount} 项业务工具` : ''}
                </p>
              </div>
              <button type="button" onClick={() => setCapsOpen(false)} className="p-1 rounded hover:bg-slate-100">
                <X className="w-4 h-4 text-slate-500" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {capabilities && (
                <>
                  <div className="space-y-2">
                    <div className="text-xs font-semibold text-slate-700">已授权与受限业务工具</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {capabilities.items.map(item => (
                        <div
                          key={item.name}
                          className={`rounded-lg border p-2.5 text-xs ${
                            item.allowed ? 'border-slate-200 bg-white' : 'border-slate-100 bg-slate-50 opacity-70'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-slate-900 break-words">{item.label}</span>
                            <span className={`px-1.5 py-0.5 rounded text-[10px] shrink-0 ${
                              item.riskTier === 'R2'
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-emerald-50 text-emerald-700'
                            }`}>
                              {RISK_TIER_LABELS[item.riskTier] || item.riskTier}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 mt-1 flex items-center justify-between">
                            <span>{DOMAIN_LABELS[item.domain] || item.domain}</span>
                            {item.allowed ? (
                              <span className="inline-flex items-center gap-0.5 text-emerald-700">
                                <CheckCircle2 className="w-3 h-3" /> 已开通
                              </span>
                            ) : (
                              <span className="text-slate-400">缺 {item.missingPermissions.join(', ')}</span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5 pt-2 border-t border-slate-200">
                    <div className="text-xs font-semibold text-rose-700">系统硬禁止（R3，永不由小满代执行）</div>
                    {capabilities.forbidden.map(f => (
                      <div key={f.key} className="rounded-lg bg-rose-50/60 border border-rose-100 px-3 py-2 text-xs">
                        <div className="font-medium text-rose-900">{f.label}</div>
                        <div className="text-[11px] text-rose-700/80 mt-0.5">{f.reason}</div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default function AgentWorkspace() {
  const generation = useAuthStore(s => s.sessionGeneration)
  const server = getApiClientBaseURL()
  return <WorkspaceInner key={`${generation}:${server}`} />
}
