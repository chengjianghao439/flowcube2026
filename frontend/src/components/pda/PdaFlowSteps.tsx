/**
 * PdaFlowSteps — 流程步骤进度条
 *
 * 配合 usePdaFlow 使用：
 *   <PdaFlowSteps steps={flow.steps} currentId={engine.stepId} />
 */
import type { FlowStep } from '@/hooks/usePdaFlow'
import { Check } from 'lucide-react'

interface Props {
  // 步骤组件只需要 id 和 label，同时兼容 usePdaFlow 的 FlowStep[] 与轻量静态步骤数组
  steps: ReadonlyArray<Pick<FlowStep<any>, 'id' | 'label'>>
  currentId: string
}

export default function PdaFlowSteps({ steps, currentId }: Props) {
  if (steps.length <= 1) return null
  const currentIdx = steps.findIndex(s => s.id === currentId)
  return (
    <ol aria-label="作业步骤" className="flex items-center gap-2 px-4 max-[359px]:gap-1 max-[359px]:px-2 py-3 bg-muted/30 border-b border-border">
      {steps.map((step, idx) => {
        const state =
          idx < currentIdx ? 'done' :
          idx === currentIdx ? 'active' : 'pending'
        const isLast = idx === steps.length - 1
        return (
          <li
            key={step.id}
            aria-current={state === 'active' ? 'step' : undefined}
            className={`flex items-center gap-2 max-[359px]:gap-1 min-w-0 ${isLast ? 'flex-initial' : 'flex-auto'}`}
          >
            <div className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs font-bold tabular-nums transition-all motion-reduce:transition-none ${
              state === 'done'   ? 'bg-success/15 text-success-ink border border-success/40' :
              state === 'active' ? 'bg-primary text-primary-foreground' :
                                   'bg-muted text-muted-foreground'
            }`}>
              {state === 'done'
                ? <Check aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={3} />
                : idx + 1}
            </div>
            <p className={`text-xs min-w-0 text-balance whitespace-normal [overflow-wrap:anywhere] ${
              state === 'active' ? 'font-semibold text-foreground' : 'text-muted-foreground'
            }`}>{step.label}</p>
            {!isLast && <div aria-hidden="true" className="h-px flex-1 bg-border" />}
          </li>
        )
      })}
    </ol>
  )
}
