import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { AgentAuditLogsPanel } from './AgentAuditLogsPanel'

test.each([
  [1000, 14, '1,014', '1,000', '14'],
  [1020, 20, '1,040', '1,020', '20'],
  [12345678, 9876543, '22,222,221', '12,345,678', '9,876,543'],
  [0, 0, '0', '0', '0'],
] as const)('工具审计按更新的会话展示累计用量，界面和读屏都保留精确数值 %i + %i', (input, output, totalText, inputText, outputText) => {
  const client = new QueryClient()
  client.setQueryData(['assistant', 'audit-logs', 'all', '', '', 7], {
    logs: [],
    summary: {
      totalCalls: 0, successRate: null, deniedCount: 0, errorCount: 0,
      avgDurationMs: 0, p95DurationMs: 0, totalSessions: 1,
      totalInputTokens: input, totalOutputTokens: output,
    },
  })
  try {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AgentAuditLogsPanel enabled={false} />
      </QueryClientProvider>,
    )
    expect(html).toContain('近 7 天有更新的对话 · 历史累计 Token')
    expect(html).not.toContain('近 7 天 Token 消耗')
    expect(html).toContain(`<span class="sr-only">自对话创建以来共 ${input + output} 个 Token，输入 ${input} 个，输出 ${output} 个。</span>`)
    expect(html).toMatch(new RegExp(`<div[^>]*aria-hidden="true"[^>]*>${totalText}</div>`))
    expect(html).toMatch(new RegExp(`<div[^>]*aria-hidden="true"[^>]*>输入 ${inputText} · 输出 ${outputText}</div>`))
  } finally {
    client.clear()
  }
})
