/**
 * PdaErrorBoundary — PDA 页面崩溃自动恢复
 *
 * 功能：
 *  - 捕获子树渲染错误，显示友好恢复页面
 *  - 提供「重试」（原地重新渲染）和「返回工作台」两个恢复选项
 *  - 将错误信息存入 sessionStorage，便于调试
 */
import { Component } from 'react'
import type { ReactNode, ErrorInfo } from 'react'
import { TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { reportReactRenderError } from '@/lib/errorReporting'

interface Props {
  children: ReactNode
  resetKey?: string
}

interface State {
  hasError: boolean
  errorMsg: string
  errorKey: number   // 递增以强制重新挂载子树
}

export default class PdaErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, errorMsg: '', errorKey: 0 }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, errorMsg: error?.message ?? String(error) }
  }

  componentDidUpdate(prevProps: Props) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.handleRetry()
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // 存到 sessionStorage 便于排查（2026-08-21 审计 D 修复）：
    // 只存 message 摘要 + 组件名，不存完整 stack——堆栈可能含组件 props 中的
    // 业务数据（订单/容器 ID）与内部实现细节，且该键从不清理。
    try {
      sessionStorage.setItem('pda_last_error', JSON.stringify({
        message: String(error?.message || error).slice(0, 200),
        component: (info?.componentStack || '').split('\n').filter(l => l.includes('at ')).slice(0, 3).join(' | ').slice(0, 200),
        time: new Date().toISOString(),
      }))
    } catch { /* ignore */ }
    reportReactRenderError(error, info, { boundary: 'pda' })
  }

  handleRetry = () => {
    this.setState(s => ({ hasError: false, errorMsg: '', errorKey: s.errorKey + 1 }))
  }

  handleHome = () => {
    this.setState(s => ({ hasError: false, errorMsg: '', errorKey: s.errorKey + 1 }))
    window.location.hash = '#/pda'
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="flex min-h-screen flex-col items-center justify-center bg-background px-6 text-center"
          style={{
            paddingTop: 'max(1.5rem, var(--pda-padding-top, 0px))',
            paddingBottom: 'max(1.5rem, var(--pda-padding-bottom, 0px))',
          }}
        >
          <TriangleAlert aria-hidden="true" className="mx-auto mb-4 h-14 w-14 text-destructive-ink" />
          <h2 className="text-xl font-bold text-foreground mb-2">页面出错</h2>
          <p className="text-sm text-muted-foreground mb-6 max-w-xs">
            当前操作未完成，错误已记录。请先重试；如果仍不能恢复，请返回工作台重新进入任务。
          </p>
          <div className="flex gap-3 w-full max-w-xs">
            <Button
              type="button"
              variant="outline"
              size="pda"
              onClick={this.handleRetry}
              className="flex-1 rounded-2xl px-4 text-sm font-semibold"
            >
              ↺ 重试
            </Button>
            <Button
              type="button"
              size="pda"
              onClick={this.handleHome}
              className="flex-1 rounded-2xl px-4 text-sm font-bold"
            >
              返回工作台
            </Button>
          </div>
        </div>
      )
    }

    return (
      <div key={this.state.errorKey} className="flex flex-1 flex-col">
        {this.props.children}
      </div>
    )
  }
}
