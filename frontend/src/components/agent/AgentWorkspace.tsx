import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  ArrowUp,
  ArrowUpRight,
  BarChart3,
  Boxes,
  ChevronRight,
  Clock,
  ListTodo,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  ShoppingBag,
  SlidersHorizontal,
  Square,
  Trash2,
} from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import { getApiClientBaseURL, subscribeApiClientBaseURL } from '@/api/client'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { resolveXiaomanCapabilities } from '@/lib/xiaomanPermissions'
import { toast } from '@/lib/toast'
import { GRAPH_LABELS, TASK_STATE_LABELS, type AssistantTask } from './types'
import { useAssistantConversation } from './useAssistantConversation'
import TaskPreview from './TaskPreview'
import ResultLinks from './ResultLinks'
import MessageText from './MessageText'
import HabitsDrawer from './HabitsDrawer'
import MessageFeedbackBar from './MessageFeedbackBar'
import xiaomanLogo from '@/assets/brand/xiaoman-logo.svg'
import './xiaoman.css'

const PROMPTS = [
  { label: '查库存', hint: '看现存、可用量与库位，支持导出 Excel', text: '查库存：', Icon: Boxes },
  { label: '销量与利润', hint: '按商品、客户或天/月查明细并导出', text: '查一下本月销量和利润', Icon: BarChart3 },
  { label: '销售 / 采购开单', hint: '先核对价格与数量、导出草稿，再确认', text: '开销售草稿：', Icon: ShoppingBag },
  { label: '岗位待办', hint: '按当前权限查看积压、补货与作业队列', text: '我今天先做什么？', Icon: ListTodo },
]

export default function AgentWorkspace() {
  const generation = useAuthStore(s => s.sessionGeneration)
  const server = useSyncExternalStore(subscribeApiClientBaseURL, getApiClientBaseURL)
  return <Conversation key={`${generation}:${server}`} />
}

function Conversation() {
  const state = useAssistantConversation()
  const { selected, busy, loading, messages } = state
  const [draftToCancel, setDraftToCancel] = useState<AssistantTask | null>(null)
  const [taskToDelete, setTaskToDelete] = useState<AssistantTask | null>(null)
  const [confirmClearCompleted, setConfirmClearCompleted] = useState(false)
  const [historyQuery, setHistoryQuery] = useState('')
  const [habitsOpen, setHabitsOpen] = useState(false)
  const [permsOpen, setPermsOpen] = useState(false)
  const authUser = useAuthStore(s => s.user)
  const myXiaomanCaps = resolveXiaomanCapabilities(authUser?.permissions ?? [], { isSuperAdmin: Number(authUser?.roleId) === 1 })
  const log = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const followEnd = useRef(true)
  const hasConversation = messages.length > 0 || !!selected || busy

  useLayoutEffect(() => {
    const thread = log.current
    if (!thread) return
    if (!hasConversation) {
      thread.scrollTop = 0
      followEnd.current = true
    } else if (followEnd.current) {
      thread.scrollTop = thread.scrollHeight
    }
  }, [hasConversation, messages, selected?.preview, selected?.candidates, selected?.id, busy])

  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 34), 132)}px`
  }, [state.input])

  const recovery = Boolean(
    selected &&
      (state.recoveryId === selected.id ||
        ['CONFIRMED', 'EXECUTING', 'VERIFYING', 'RESULT_UNKNOWN', 'ESCALATED'].includes(selected.state)),
  )

  const identitySummary = state.identity
    ? [state.identity.realName, state.identity.roleName, state.identity.warehouseScope].filter(Boolean).join(' · ')
    : ''

  function fill(text: string) {
    state.setInput(text)
    input.current?.focus()
  }

  return (
    <div className="xiaoman-page">
      <h1 className="sr-only">小满</h1>
      <div className="xiaoman-workspace">
        <aside className="xiaoman-sidebar" aria-label="最近记录">
          <button
            className="xiaoman-new"
            type="button"
            disabled={busy || loading}
            onClick={() => {
              followEnd.current = true
              state.newTask()
              input.current?.focus()
            }}
          >
            <Plus size={15} aria-hidden="true" />
            新对话
          </button>

          <div className="xiaoman-history-heading">
            <h2>最近记录</h2>
            <div className="flex items-center gap-0.5">
              {state.tasks.some(t => ['DONE', 'CANCELLED', 'EXPIRED', 'FAILED_FINAL'].includes(t.state)) && (
                <button
                  type="button"
                  aria-label="清空已完成记录"
                  title="清空已完成记录"
                  disabled={busy || loading}
                  onClick={() => setConfirmClearCompleted(true)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                aria-label="刷新最近记录"
                title="刷新最近记录"
                disabled={busy || loading}
                onClick={() => void state.loadTasks()}
              >
                <RefreshCw size={13} aria-hidden="true" />
              </button>
            </div>
          </div>

          {state.tasks.length > 0 && (
            <div className="xiaoman-history-search">
              <Search size={12} aria-hidden="true" />
              <input
                type="search"
                value={historyQuery}
                onChange={e => setHistoryQuery(e.target.value)}
                placeholder="筛选最近记录…"
                aria-label="筛选最近记录"
              />
            </div>
          )}

          <div className="xiaoman-history">
            {loading ? (
              <p className="xiaoman-sidebar-hint" role="status">
                正在找回最近记录…
              </p>
            ) : state.historyError ? (
              <div className="xiaoman-history-error" role="alert">
                <p>{state.historyError}</p>
                <button type="button" onClick={() => void state.loadTasks()}>
                  重试读取任务
                </button>
              </div>
            ) : state.tasks.length === 0 ? (
              <div className="xiaoman-sidebar-empty">
                <Clock size={14} aria-hidden="true" />
                <p>最近记录只显示已进入业务流程的任务。</p>
              </div>
            ) : (() => {
              const kw = historyQuery.trim().toLowerCase()
              const visibleTasks = kw
                ? state.tasks.filter(t => `${t.userText || ''} ${GRAPH_LABELS[t.graph] || ''}`.toLowerCase().includes(kw))
                : state.tasks
              if (visibleTasks.length === 0) {
                return (
                  <div className="xiaoman-sidebar-empty">
                    <Search size={14} aria-hidden="true" />
                    <p>没有匹配的最近记录。</p>
                  </div>
                )
              }
              return visibleTasks.map(task => (
                <div
                  key={task.id}
                  className={`xiaoman-history-row ${selected?.id === task.id ? 'is-selected' : ''}`}
                >
                  <button
                    type="button"
                    disabled={busy || loading}
                    aria-label={`打开记录：${GRAPH_LABELS[task.graph] || '业务'}，${task.userText || '最近记录'}`}
                    aria-current={selected?.id === task.id ? 'true' : undefined}
                    className={`xiaoman-history-item ${selected?.id === task.id ? 'is-selected' : ''}`}
                    onClick={() => {
                      followEnd.current = true
                      void state.selectTask(task.id)
                    }}
                  >
                    <span className="xiaoman-history-title">
                      {task.userText || GRAPH_LABELS[task.graph] || '最近记录'}
                    </span>
                    <span className="xiaoman-history-meta">
                      <span>
                        {GRAPH_LABELS[task.graph]} · {TASK_STATE_LABELS[task.state] || '待核对'}
                      </span>
                      {task.updatedAt && (
                        <time dateTime={task.updatedAt}>{formatDisplayDateTime(task.updatedAt)}</time>
                      )}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={busy || loading}
                    aria-label={`删除记录：${task.userText || GRAPH_LABELS[task.graph] || '最近记录'}`}
                    title="删除记录"
                    className="xiaoman-history-delete"
                    onClick={e => {
                      e.stopPropagation()
                      setTaskToDelete(task)
                    }}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </div>
              ))
            })()}
          </div>

          {state.tasks.length === 30 && <p className="xiaoman-history-foot">显示最近30项记录</p>}

          <div className="xiaoman-sidebar-footer">
            <span className={`xiaoman-connection whitespace-nowrap ${state.connected ? 'is-online' : ''}`}>
              <i aria-hidden="true" />
              {loading ? '连接中' : state.connected ? '已连接' : '暂未连接'}
            </span>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                className="inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:border-blue-300 hover:bg-blue-50/40 hover:text-blue-700"
                onClick={() => setPermsOpen(true)}
              >
                <ShieldCheck size={12} aria-hidden="true" className="shrink-0" />
                我的权限
              </button>
              <button
                type="button"
                className="inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:border-blue-300 hover:bg-blue-50/40 hover:text-blue-700"
                onClick={() => setHabitsOpen(true)}
              >
                <SlidersHorizontal size={12} aria-hidden="true" className="shrink-0" />
                我的习惯
              </button>
            </div>
            {identitySummary && (
              <p className="xiaoman-identity" title={identitySummary}>
                <ShieldCheck size={12} aria-hidden="true" />
                <span>{identitySummary}</span>
              </p>
            )}
          </div>
        </aside>

        <section className="xiaoman-conversation" aria-label="与小满对话">
          <div
            className="xiaoman-thread"
            ref={log}
            onScroll={() => {
              if (log.current) {
                followEnd.current =
                  log.current.scrollHeight - log.current.scrollTop - log.current.clientHeight < 80
              }
            }}
          >
            <div className={`xiaoman-thread-content ${!hasConversation ? 'is-empty' : ''}`}>
              {messages.length === 0 ? (
                <div className="xiaoman-welcome">
                  <div className="xiaoman-welcome-head">
                    <span className="xiaoman-mark" aria-hidden="true">
                      <img src={xiaomanLogo} alt="" />
                    </span>
                    <h2>今天想先办哪件事？</h2>
                    <p className="xiaoman-welcome-sub">
                      极序 AI 助手 · 查库存与销量利润并导出 Excel、准备销售/采购草稿、问知识库与看岗位待办；仅执行你确认的操作，不回复默认取消。
                    </p>
                  </div>

                  <div className="xiaoman-prompts">
                    {PROMPTS.map(({ label, hint, text, Icon }) => (
                      <button
                        type="button"
                        key={label}
                        disabled={busy || loading}
                        onClick={() => fill(text)}
                      >
                        <span className="xiaoman-prompt-icon" aria-hidden="true">
                          <Icon size={18} />
                        </span>
                        <span className="xiaoman-prompt-copy">
                          <strong>{label}</strong>
                          <small>{hint}</small>
                        </span>
                        <ArrowUpRight className="xiaoman-prompt-arrow" size={15} aria-hidden="true" />
                      </button>
                    ))}
                  </div>

                  <details className="xiaoman-scope">
                    <summary>
                      <ChevronRight size={14} aria-hidden="true" />
                      <span>使用说明</span>
                    </summary>
                    <div className="xiaoman-scope-grid">
                      <div className="xiaoman-scope-col">
                        <h3>能做</h3>
                        <p>
                          查库存、销量/利润/退货/账龄等经营明细并导出 Excel，准备销售或采购草稿（支持按打印模板导出），查知识库、岗位待办与单据卡点，并可记住常用习惯。所有建单、占库、收款核销仅在你确认后执行，不回复默认取消。查客户账款请给客户全称，查核销进度请给完整收款单号。
                        </p>
                      </div>
                      <div className="xiaoman-scope-col">
                        <h3>请到业务页面办理</h3>
                        <p>
                          取消订单、改价、审批、付款和发货，请到相应页面办理。小满严格遵循你在「权限管理」中的授权与仓库范围，请在业务页面核对大额单据和商务处理进度。
                        </p>
                      </div>
                    </div>
                  </details>
                </div>
              ) : (
                <div role="log" aria-live="polite" aria-label="小满对话" className="xiaoman-messages">
                  {messages.map((message, idx) => {
                    const prevUser = message.role === 'assistant'
                      ? [...messages.slice(0, idx)].reverse().find(m => m.role === 'user')?.text || ''
                      : ''
                    return (
                      <div key={message.id} className={`xiaoman-message is-${message.role}`}>
                        {message.role === 'assistant' && (
                          <span className="xiaoman-avatar" aria-hidden="true">
                            <img src={xiaomanLogo} alt="" />
                          </span>
                        )}
                        <div className="xiaoman-message-text">
                          {message.role === 'assistant' ? (
                            <>
                              <MessageText text={message.text} />
                              {Array.isArray(message.citations) && message.citations.length > 0 && (
                                <details className="mt-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600">
                                  <summary className="cursor-pointer font-medium text-slate-800">
                                    参考知识库来源（{message.citations.length} 条）
                                  </summary>
                                  <div className="mt-2 space-y-2">
                                    {message.citations.map((cite, cIdx) => (
                                      <div key={`${cite.documentId ?? cIdx}-${cIdx}`} className="rounded border border-slate-100 bg-slate-50 p-2">
                                        <div className="font-medium text-slate-800">
                                          {cite.title}{cite.heading && cite.heading !== cite.title ? ` · ${cite.heading}` : ''}
                                        </div>
                                        {cite.categories?.length ? (
                                          <div className="mt-0.5 text-[11px] text-blue-700">分类：{cite.categories.join(' / ')}</div>
                                        ) : null}
                                        {cite.snippet && <p className="mt-1 whitespace-pre-wrap text-[11px] text-slate-600">{cite.snippet}</p>}
                                      </div>
                                    ))}
                                  </div>
                                </details>
                              )}
                              <MessageFeedbackBar
                                conversationId={selected?.conversationId}
                                taskId={selected?.id}
                                turnSeq={idx + 1}
                                userQuery={prevUser}
                                replyText={message.text}
                              />
                            </>
                          ) : (
                            message.text
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              {selected && (
                <div className="xiaoman-current">
                  {['DISAMBIGUATING', 'PAUSED'].includes(selected.state) &&
                  selected.candidates?.length ? (
                    <fieldset className="xiaoman-candidates">
                      <legend>你指的是哪一个？</legend>
                      {selected.candidates.map(candidate => (
                        <button
                          key={candidate.id}
                          type="button"
                          disabled={busy || loading}
                          onClick={() => void state.send(`选择${candidate.title}`, candidate.id)}
                        >
                          <span>
                            <strong>{candidate.title}</strong>
                            {candidate.subtitle && <small>{candidate.subtitle}</small>}
                          </span>
                          {candidate.details?.length ? (
                            <small>
                              {candidate.details.map(d => `${d.label}：${d.value}`).join(' · ')}
                            </small>
                          ) : null}
                        </button>
                      ))}
                    </fieldset>
                  ) : null}

                  {selected.preview && (
                    <TaskPreview
                      key={selected.id}
                      task={selected}
                      busy={busy || loading}
                      recovering={recovery}
                      exportingFormat={state.exportingFormat}
                      onConfirm={() => void state.confirm()}
                      onAccount={index => void state.send(String(index + 1))}
                      onReview={() => void state.resume()}
                      onExport={format => void state.exportDraft(format)}
                      onReselect={
                        selected.graph === 'B-sale-draft'
                          ? () => {
                              followEnd.current = true
                              void state.changeSaleDraft('reselect')
                            }
                          : undefined
                      }
                      onCancel={
                        ['B-sale-draft', 'C2-manual-purchase-draft', 'C-purchase-draft'].includes(selected.graph)
                          ? () => setDraftToCancel(selected)
                          : undefined
                      }
                    />
                  )}

                  {selected.state === 'CANCELLED' && !selected.preview && (
                    <p className="xiaoman-cancelled-note">
                      该草稿已取消，未写入系统（已关闭预览与导出）。如需重新试算并导出 Excel / PDF，请点左上角「+ 新对话」重新发起。
                    </p>
                  )}

                  {selected.graph === 'B-sale-draft' &&
                    selected.state === 'DISAMBIGUATING' &&
                    !selected.preview && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy || loading}
                        onClick={() => setDraftToCancel(selected)}
                      >
                        作废草稿
                      </Button>
                    )}

                  {(recovery || selected.state === 'PAUSED') && (
                    <div className="xiaoman-recovery">
                      {recovery && <p>这件事的执行结果还需要核对，先查原任务，避免重复办理。</p>}
                      <button
                        className="xiaoman-primary"
                        type="button"
                        disabled={busy || loading}
                        onClick={() => void state.resume()}
                      >
                        {recovery ? '查询原任务结果' : '继续原任务'}
                      </button>
                    </div>
                  )}

                  <ResultLinks task={selected} />

                  {Array.isArray(selected.result?.citations) && (selected.result.citations as unknown[]).length > 0 && (
                    <details className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600">
                      <summary className="cursor-pointer font-medium text-slate-800">
                        参考知识库来源（{(selected.result.citations as unknown[]).length} 条）
                      </summary>
                      <div className="mt-2 space-y-2">
                        {(selected.result.citations as { documentId?: number; title?: string; heading?: string; categories?: string[]; snippet?: string }[]).map((cite, idx) => (
                          <div key={`${cite.documentId ?? idx}-${idx}`} className="rounded border border-slate-100 bg-slate-50 p-2">
                            <div className="font-medium text-slate-800">
                              {cite.title}{cite.heading && cite.heading !== cite.title ? ` · ${cite.heading}` : ''}
                            </div>
                            {cite.categories?.length ? (
                              <div className="mt-0.5 text-[11px] text-blue-700">分类：{cite.categories.join(' / ')}</div>
                            ) : null}
                            {cite.snippet && <p className="mt-1 whitespace-pre-wrap text-[11px] text-slate-600">{cite.snippet}</p>}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              )}
            </div>
          </div>

          <form
            className={`xiaoman-composer ${hasConversation ? 'is-active' : ''}`}
            onSubmit={event => {
              event.preventDefault()
              followEnd.current = true
              void state.send(state.input)
            }}
          >
            <div className="xiaoman-composer-inner">
              {busy && (
                <div className="xiaoman-progress-pill" role="status" aria-live="polite">
                  <span className="xiaoman-progress-dot" aria-hidden="true" />
                  <span>{state.progressStatus || '小满正在核对数据…'}</span>
                </div>
              )}

              {state.error && (
                <div className="xiaoman-error flex items-center justify-between gap-2" role="alert">
                  <span>{state.error}</span>
                  {state.input.trim() && (
                    <button
                      type="button"
                      className="shrink-0 rounded border border-red-200 bg-white px-2 py-0.5 text-xs font-medium text-red-700 hover:bg-red-50"
                      onClick={() => {
                        followEnd.current = true
                        void state.send(state.input)
                      }}
                    >
                      重试
                    </button>
                  )}
                </div>
              )}
              <div className="xiaoman-input-box">
                <textarea
                  ref={input}
                  className="fc-composite-input"
                  aria-label="告诉小满要做什么"
                  placeholder="说说你想查什么，或想办哪件事…"
                  rows={1}
                  maxLength={4000}
                  value={state.input}
                  disabled={busy || loading}
                  onChange={event => state.setInput(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      followEnd.current = true
                      void state.send(state.input)
                    }
                  }}
                />
                {busy ? (
                  <button
                    className="xiaoman-send"
                    type="button"
                    aria-label="停止生成"
                    title="停止当前查询"
                    onClick={() => state.stop()}
                  >
                    <Square size={14} aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    className="xiaoman-send"
                    type="submit"
                    aria-label="发送"
                    disabled={loading || !state.input.trim()}
                  >
                    <ArrowUp size={18} aria-hidden="true" />
                  </button>
                )}
              </div>
              <p className="xiaoman-input-hint">
                对话保存在本系统，用于改进小满。Enter 发送，Shift + Enter 换行
              </p>
            </div>
          </form>
        </section>

        <HabitsDrawer open={habitsOpen} onClose={() => setHabitsOpen(false)} />

      <Dialog open={permsOpen} onOpenChange={setPermsOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader description={`小满能力自动联动「权限管理」中为当前角色勾选的业务权限与仓库范围（${state.identity?.warehouseScope || '按当前账号仓库范围'}）。`}>
            <DialogTitle className="flex items-center gap-2">
              <img src={xiaomanLogo} alt="" aria-hidden="true" className="h-5 w-5 shrink-0 object-contain" />
              我当前的小满权限
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-2 py-2 max-h-[60vh] overflow-y-auto">
            {myXiaomanCaps.items.map(item => (
              <div key={item.id} className={`flex items-start justify-between gap-3 rounded-md border px-3 py-2 text-xs ${item.enabled ? 'border-emerald-200 bg-emerald-50/50' : 'border-slate-200 bg-slate-50/60 opacity-75'}`}>
                <div className="min-w-0">
                  <div className="font-medium text-slate-800">{item.label}</div>
                  <div className="mt-0.5 text-slate-500">{item.description}</div>
                  {!item.enabled && item.missingLabels.length > 0 && (
                    <div className="mt-1 text-[11px] text-amber-700">需管理员在「权限管理」勾选：{item.missingLabels.join('、')}</div>
                  )}
                </div>
                <span className={`shrink-0 rounded-[6px] px-2 py-0.5 text-[11px] font-medium ${item.enabled ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'}`}>
                  {item.enabled ? '已开通' : '未开通'}
                </span>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>

        {draftToCancel && (
          <ConfirmDialog
            open={selected?.id === draftToCancel.id && selected.revision === draftToCancel.revision}
            title={draftToCancel.graph === 'B-sale-draft' ? '作废销售草稿' : '作废采购草稿'}
            description="作废后，这条小满记录将保留，草稿将无法继续确认。"
            confirmText="确认作废"
            cancelText="保留草稿"
            variant="destructive"
            onCancel={() => setDraftToCancel(null)}
            onConfirm={() => {
              followEnd.current = true
              const target = draftToCancel
              setDraftToCancel(null)
              void state.cancelDraft(target)
            }}
          />
        )}

        {confirmClearCompleted && (
          <ConfirmDialog
            open
            title="清空已完成记录"
            description="将移除所有已完成、已取消或超时的对话记录（保留进行中或待确认任务），不影响已创建的正式业务单据。"
            confirmText="确认清空"
            cancelText="取消"
            variant="destructive"
            onCancel={() => setConfirmClearCompleted(false)}
            onConfirm={() => {
              setConfirmClearCompleted(false)
              void state.clearCompletedTasks().then(count => {
                if (count != null) toast.success(`已清空 ${count} 条已完成记录`)
              })
            }}
          />
        )}

        {taskToDelete && (
          <ConfirmDialog
            open
            title="删除最近记录"
            description="删除后仅从「最近记录」列表移除，不会影响已创建的正式单据或业务数据。"
            confirmText="确认删除"
            cancelText="保留"
            variant="destructive"
            onCancel={() => setTaskToDelete(null)}
            onConfirm={() => {
              const target = taskToDelete
              setTaskToDelete(null)
              void state.deleteTask(target.id).then(ok => {
                if (ok) toast.success('已删除记录')
              })
            }}
          />
        )}
      </div>
    </div>
  )
}
