import { useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { EmptyState } from './EmptyState'
import { formatErrorMessage } from '@/utils/displayFormatters'

// 后台刷新失败时原数据仍可查阅，明确标注为上次结果。
export function QueryRefreshError({ label, fetching, onRetry }: {
  label: string
  fetching: boolean
  onRetry: () => void
}) {
  return (
    <div role="status" className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
      <span>{label}刷新失败，当前显示上次加载的内容。</span>
      <Button type="button" size="sm" variant="outline" disabled={fetching} onClick={onRetry}>
        {fetching ? '正在刷新' : '重试'}
      </Button>
    </div>
  )
}

interface ErrorPayload {
  message?: string
  code?: string
  data?: unknown
}

function safeStringify(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function resolveDisplayMessage(error: unknown, fallback: string): string {
  if (!error) return ''
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message || ''

  const maybeResponse = error as { response?: { data?: { message?: string } } }
  return maybeResponse?.response?.data?.message || fallback
}

function resolveErrorDetail(error: unknown): { rawMessage: string; code: string; data: string } {
  const maybeResponse = error as { response?: { data?: ErrorPayload } }
  const payload = maybeResponse?.response?.data
  const rawMessage = typeof payload?.message === 'string' ? payload.message : ''
  const code = typeof payload?.code === 'string' ? payload.code : ''
  const data = payload && typeof payload === 'object' && 'data' in payload ? safeStringify(payload.data) : ''

  return {
    rawMessage,
    code,
    data,
  }
}

function resolveFallbackDetail(error: unknown): string {
  if (!error) return ''
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message || ''
  return ''
}

interface QueryErrorStateProps {
  error: unknown
  onRetry: () => void
  title?: string
  description?: string
  compact?: boolean
  retryLabel?: string
  retryDisabled?: boolean
  extraAction?: ReactNode
}

export function QueryErrorState({
  error,
  onRetry,
  title = '加载失败',
  description = '没能加载数据，请稍后重试',
  compact = false,
  retryLabel = '重试',
  retryDisabled = false,
  extraAction,
}: QueryErrorStateProps) {
  const [showDetail, setShowDetail] = useState(false)
  const displaySource = resolveDisplayMessage(error, description)
  const displayMessage = formatErrorMessage(displaySource, description)
  const detail = resolveErrorDetail(error)
  const fallbackDetail = resolveFallbackDetail(error)
  const hasDetail = Boolean(detail.rawMessage || detail.code || detail.data || fallbackDetail)

  return (
    <EmptyState
      variant="error"
      compact={compact}
      title={title}
      description={displayMessage}
      action={
        <div className="space-y-3">
          <div className="flex flex-wrap justify-center gap-2">
            <Button type="button" onClick={onRetry} disabled={retryDisabled}>{retryLabel}</Button>
            {extraAction}
            {hasDetail && (
              <Button type="button" variant="outline" aria-expanded={showDetail} onClick={() => setShowDetail(v => !v)}>
                {showDetail ? '隐藏错误详情' : '查看错误详情'}
              </Button>
            )}
          </div>
          {showDetail && hasDetail && (
            <div className="max-w-xl rounded-md border border-border bg-muted/30 px-3 py-2 text-left text-xs leading-5 text-muted-foreground">
              <div className="mb-1 font-medium text-foreground">技术详情（反馈给管理员时提供）</div>
              {detail.code && <div>错误码：{detail.code}</div>}
              {detail.rawMessage && <div>原始信息：{detail.rawMessage}</div>}
              {detail.data && <div className="break-all">原始数据：{detail.data}</div>}
              {!detail.rawMessage && !detail.code && !detail.data && fallbackDetail && (
                <div>原始信息：{fallbackDetail}</div>
              )}
            </div>
          )}
        </div>
      }
    />
  )
}
