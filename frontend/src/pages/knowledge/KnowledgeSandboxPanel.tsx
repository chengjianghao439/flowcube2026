import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Search, X } from 'lucide-react'
import { searchKnowledgeApi } from '@/api/knowledge'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DOC_TYPE_LABELS, DOC_TYPE_TONE } from './knowledgeMeta'

const SANDBOX_EXAMPLES = [
  '百隆 110 度直弯铰链配什么底座？',
  '三节滑轨常见承重与长度规格',
  '客户退货换货与月结对账规则',
]

interface Props {
  enabled: boolean
  selectedCategoryId: number | null
  onOpenDetail: (documentId: number) => void
}

export function KnowledgeSandboxPanel({ enabled, selectedCategoryId, onOpenDetail }: Props) {
  const [sandboxQuery, setSandboxQuery] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')

  const sandboxSearchQuery = useQuery({
    queryKey: ['knowledge', 'sandbox', submittedQuery, selectedCategoryId],
    queryFn: () =>
      searchKnowledgeApi({
        q: submittedQuery,
        categoryId: selectedCategoryId,
        limit: 8,
      }),
    enabled: enabled && submittedQuery.trim().length > 0,
  })

  return (
    <div className="space-y-4">
      <form
        className="flex flex-wrap items-center gap-2 rounded-[10px] border border-border bg-muted/35 p-3.5"
        onSubmit={e => {
          e.preventDefault()
          if (sandboxQuery.trim()) setSubmittedQuery(sandboxQuery.trim())
        }}
      >
        <div className="relative min-w-[240px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={sandboxQuery}
            onChange={e => setSandboxQuery(e.target.value)}
            placeholder="输入员工口语提问，检验知识切片与商品资料的联动命中效果…"
            aria-label="知识库检索测试输入"
            className="h-9 pl-9 pr-8"
          />
          {sandboxQuery && (
            <button
              type="button"
              aria-label="清空测试问题"
              onClick={() => setSandboxQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-[5px] p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <Button type="submit" disabled={!sandboxQuery.trim() || sandboxSearchQuery.isFetching} className="h-9">
          <Search className="h-3.5 w-3.5" />
          {sandboxSearchQuery.isFetching ? '检索中…' : '测试检索'}
        </Button>
      </form>

      {!submittedQuery ? (
        <div className="rounded-[10px] border border-border bg-card p-6">
          <div className="mx-auto max-w-xl space-y-3 text-center">
            <p className="text-sm font-medium text-foreground">模拟小满在对话中的知识检索</p>
            <p className="text-xs leading-5 text-muted-foreground">
              输入业务问题后，系统会展示自动识别到的商品分类、命中的知识分块及关联商品档案；若在左侧选中了某个分类，检索会优先限定在该分类范围。
            </p>
            <div className="flex flex-wrap justify-center gap-2 pt-1">
              {SANDBOX_EXAMPLES.map(example => (
                <button
                  key={example}
                  type="button"
                  onClick={() => {
                    setSandboxQuery(example)
                    setSubmittedQuery(example)
                  }}
                  className="rounded-[8px] border border-border bg-muted/40 px-3 py-1.5 text-xs text-foreground/80 transition-colors hover:border-primary/40 hover:bg-accent hover:text-primary"
                >
                  {example}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : sandboxSearchQuery.isError ? (
        <QueryErrorState
          error={sandboxSearchQuery.error}
          onRetry={() => void sandboxSearchQuery.refetch()}
          title="知识检索测试失败"
        />
      ) : sandboxSearchQuery.isLoading ? (
        <div className="space-y-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="h-24 animate-pulse rounded-[10px] border border-border bg-muted/50" />
          ))}
        </div>
      ) : sandboxSearchQuery.data ? (
        <div className="space-y-4">
          {sandboxSearchQuery.data.matchedCategories.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-[10px] border border-primary/20 bg-accent/60 px-4 py-2.5 text-xs text-foreground">
              <span className="font-medium text-primary">自动命中商品分类（含大类继承）：</span>
              {sandboxSearchQuery.data.matchedCategories.map(cat => (
                <span key={cat} className="rounded-[5px] bg-card px-2 py-0.5 font-medium text-foreground shadow-xs">
                  {cat}
                </span>
              ))}
            </div>
          )}

          {sandboxSearchQuery.data.hits.length === 0 ? (
            <div className="rounded-[10px] border border-border bg-card">
              <EmptyState
                variant="no-result"
                title="未命中知识片段"
                description="可补充对应分类的产品资料，或在「行业简称映射」中登记口语别名后重测。"
              />
            </div>
          ) : (
            <div className="space-y-3">
              {sandboxSearchQuery.data.hits.map(hit => (
                <article
                  key={hit.chunkId}
                  className="rounded-[10px] border border-border bg-card p-4 transition-colors hover:border-primary/30"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onOpenDetail(hit.documentId)}
                      className="text-left text-sm font-semibold text-foreground hover:text-primary"
                    >
                      {hit.title}
                      {hit.heading ? <span className="font-normal text-muted-foreground"> · {hit.heading}</span> : null}
                    </button>
                    <div className="flex items-center gap-1.5">
                      <SoftStatusLabel label={DOC_TYPE_LABELS[hit.docType]} tone={DOC_TYPE_TONE[hit.docType]} />
                      <SoftStatusLabel label={`相关度 ${hit.score}`} tone="active" />
                    </div>
                  </div>
                  {hit.categories.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {hit.categories.map(c => (
                        <span
                          key={c.categoryId}
                          className="rounded-[5px] bg-accent px-1.5 py-0.5 text-[11px] font-medium text-accent-foreground"
                        >
                          {c.fullPath}
                        </span>
                      ))}
                    </div>
                  )}
                  <p className="mt-2.5 max-w-[75ch] whitespace-pre-wrap text-[13px] leading-6 text-foreground/85">
                    {hit.snippet}
                  </p>
                </article>
              ))}
            </div>
          )}

          {sandboxSearchQuery.data.relatedProducts.length > 0 && (
            <div className="rounded-[10px] border border-border bg-card p-4">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">联动现有商品资料</h3>
                <span className="text-xs text-muted-foreground">直接读取商品档案，不另建第二套商品库</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {sandboxSearchQuery.data.relatedProducts.map(p => (
                  <span
                    key={p.productId}
                    className="rounded-[7px] border border-border bg-muted/40 px-2.5 py-1 text-xs text-foreground"
                  >
                    <span className="font-mono text-muted-foreground">{p.code}</span>
                    <span className="mx-1 text-border">·</span>
                    <span className="font-medium">{p.name}</span>
                    {p.spec ? <span className="text-muted-foreground">（{p.spec}）</span> : null}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
