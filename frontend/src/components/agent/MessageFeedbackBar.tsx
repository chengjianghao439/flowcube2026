import { useState } from 'react'
import { Check, Copy, ThumbsDown, ThumbsUp } from 'lucide-react'
import { submitAssistantFeedbackApi, type AssistantFeedbackIssueType } from '@/api/assistant'
import { Button } from '@/components/ui/button'
import { toast } from '@/lib/toast'

const ISSUE_OPTIONS: { value: AssistantFeedbackIssueType; label: string }[] = [
  { value: 'wrong_intent', label: '理解偏了' },
  { value: 'wrong_product', label: '商品/型号不对' },
  { value: 'wrong_rule', label: '业务规则有误' },
  { value: 'missing_knowledge', label: '缺少产品资料' },
  { value: 'wrong_tone', label: '表达不够清晰' },
  { value: 'other', label: '其他问题' },
]

export default function MessageFeedbackBar({
  conversationId,
  taskId,
  turnSeq,
  userQuery,
  replyText,
}: {
  conversationId?: string | null
  taskId?: string | null
  turnSeq: number
  userQuery: string
  replyText: string
}) {
  const [submitted, setSubmitted] = useState<'up' | 'down' | null>(null)
  const [copied, setCopied] = useState(false)
  const [formOpen, setFormOpen] = useState(false)

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(replyText)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      toast.error('当前浏览器不支持自动复制，请手动选中复制')
    }
  }
  const [issueType, setIssueType] = useState<AssistantFeedbackIssueType>('wrong_intent')
  const [note, setNote] = useState('')
  const [createPersonal, setCreatePersonal] = useState(true)
  const [busy, setBusy] = useState(false)

  async function handleUp() {
    if (busy || submitted) return
    setBusy(true)
    try {
      await submitAssistantFeedbackApi({
        conversationId,
        taskId,
        turnSeq,
        rating: 'up',
        userQuery,
        assistantReplyExcerpt: replyText.slice(0, 600),
      })
      setSubmitted('up')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '提交反馈失败')
    } finally {
      setBusy(false)
    }
  }

  async function handleDownSubmit() {
    if (busy) return
    setBusy(true)
    try {
      const res = await submitAssistantFeedbackApi({
        conversationId,
        taskId,
        turnSeq,
        rating: 'down',
        issueType,
        userQuery,
        assistantReplyExcerpt: replyText.slice(0, 600),
        correctionNote: note.trim(),
        createPersonalRule: createPersonal && note.trim().length > 0,
      })
      setSubmitted('down')
      setFormOpen(false)
      toast.success(res.personalRuleId ? '已记录纠错并立即加入你的个人经验' : '已提交纠错，进入经验复盘队列')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '提交纠错失败')
    } finally {
      setBusy(false)
    }
  }

  if (submitted) {
    return (
      <div className="mt-1.5 inline-flex items-center gap-2 text-[11px] text-slate-400">
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-slate-100 hover:text-slate-700"
          aria-label="复制这条回复"
          onClick={() => void handleCopy()}
        >
          {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
          {copied ? '已复制' : '复制'}
        </button>
        <span className="inline-flex items-center gap-1">
          <Check className="h-3 w-3 text-emerald-600" />
          {submitted === 'up' ? '已记录有帮助' : '已提交纠错反馈'}
        </span>
      </div>
    )
  }

  return (
    <div className="mt-1.5">
      <div className="flex items-center gap-2 text-[11px] text-slate-400">
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-slate-100 hover:text-slate-700"
          aria-label="复制这条回复"
          onClick={() => void handleCopy()}
        >
          {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
          {copied ? '已复制' : '复制'}
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-slate-100 hover:text-slate-700"
          disabled={busy}
          aria-label="这条回复有帮助"
          onClick={() => void handleUp()}
        >
          <ThumbsUp className="h-3 w-3" />有帮助
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-slate-100 hover:text-slate-700"
          disabled={busy}
          aria-label="纠错这条回复"
          onClick={() => setFormOpen(v => !v)}
        >
          <ThumbsDown className="h-3 w-3" />纠错
        </button>
      </div>

      {formOpen && (
        <div className="mt-2 space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs">
          <div className="flex flex-wrap gap-1.5">
            {ISSUE_OPTIONS.map(opt => (
              <button
                key={opt.value}
                type="button"
                className={`rounded border px-2 py-0.5 text-[11px] ${
                  issueType === opt.value
                    ? 'border-blue-600 bg-blue-50 font-medium text-blue-700'
                    : 'border-slate-200 bg-white text-slate-600'
                }`}
                onClick={() => setIssueType(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <textarea
            rows={2}
            className="w-full rounded border border-slate-200 bg-white p-1.5 text-xs"
            placeholder="写下正确的做法、口径或对应型号，帮助小满下次答对…"
            value={note}
            onChange={e => setNote(e.target.value)}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600">
              <input
                type="checkbox"
                checked={createPersonal}
                onChange={e => setCreatePersonal(e.target.checked)}
              />
              同时记为我的个人经验（立即对我生效）
            </label>
            <div className="flex items-center gap-1.5">
              <Button variant="outline" size="sm" onClick={() => setFormOpen(false)}>取消</Button>
              <Button size="sm" disabled={busy} onClick={() => void handleDownSubmit()}>
                {busy ? '提交中…' : '提交纠错'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
