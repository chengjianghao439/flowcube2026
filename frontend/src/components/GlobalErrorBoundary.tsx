import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { reportReactRenderError } from '@/lib/errorReporting'

interface Props {
  children: ReactNode
}

interface State {
  hasError: boolean
  error: Error | null
  errorInfo: ErrorInfo | null
}

/**
 * GlobalErrorBoundary — 全局渲染错误捕获
 *
 * 捕获子组件树中的任何 render 错误，显示友好的错误恢复页面。
 * 不处理：异步错误、事件处理器错误（这些由 unhandledrejection 捕获）
 *
 * 错误上报（P2-12 错误追踪）：
 *   ① 配置 VITE_SENTRY_DSN → 按需动态加载 Sentry（聚合/堆栈/版本对照/告警）
 *   ② 未配置 → 退回后端 /api/system/error-report → logger.error → Loki
 */
export class GlobalErrorBoundary extends Component<Props, State> {
  state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    this.setState({ errorInfo: info })
    console.error('[GlobalErrorBoundary] 捕获到渲染错误:', error, info)
    reportReactRenderError(error, info, { boundary: 'global' })
  }

  handleReload = () => {
    window.location.reload()
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null, errorInfo: null })
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children
    }

    return (
      <main className="flex min-h-dvh flex-col items-center justify-center bg-background p-8">
        <div role="alert" className="w-full max-w-lg rounded-lg border border-destructive/20 bg-card p-8 shadow-lg">
          {/* 图标 */}
          <div className="mb-6 flex justify-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-[12px] bg-destructive/10">
              <AlertTriangle className="h-8 w-8 text-destructive-ink" aria-hidden="true" />
            </div>
          </div>

          {/* 标题 */}
          <h1 className="mb-2 text-center text-xl font-semibold text-foreground">
            页面出错
          </h1>
          <p className="mb-6 text-center text-sm text-muted-foreground">
            系统遇到了一个意外错误，请刷新页面或联系管理员。
          </p>

          {/* 操作按钮 */}
          <div className="flex justify-center gap-3">
            <Button variant="outline" onClick={this.handleReset}>
              尝试恢复
            </Button>
            <Button onClick={this.handleReload}>
              <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
              刷新页面
            </Button>
          </div>
        </div>

        <p className="mt-4 text-xs text-muted-foreground">极序 Flow · 错误已被记录</p>
      </main>
    )
  }
}
