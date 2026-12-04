// 窄导出封装：让 Rollup 仅打包实际用到的 Sentry API，摇树移除未启用的 replayIntegration / rrweb。
export { init, browserTracingIntegration, withScope, captureException } from '@sentry/react'
