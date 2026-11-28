/**
 * PdaFlowSteps — 流程步骤进度条
 *
 * 配合 usePdaFlow 使用：
 *   <PdaFlowSteps steps={flow.steps} currentId={engine.stepId} />
 */
import type { FlowStep } from '@/hooks/usePdaFlow'
import { Check } from 'lucide-react'

interface Props {
  // 步骤组件不关心每一步的 payload 类型，any 是刻意的
  steps: FlowStep<any>[]
  currentId: string
}

export default function PdaFlowSteps({ steps, currentId }: Props) {
  if (steps.length <= 1) return null
  return (
    <div className="flex items-center gap-2 px-4 py-3 bg-muted/30 border-b border-border">
      {steps.map((step, idx) => {
        const currentIdx = steps.findIndex(s => s.id === currentId)
        const state =
          idx < currentIdx ? 'done' :
          idx === currentIdx ? 'active' : 'pending'
        return (
          <div key={step.id} className="flex items-center gap-2 flex-1 min-w-0">
            <div className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-xs font-bold transition-all motion-reduce:transition-none ${
              state === 'done'   ? 'bg-success/100 text-white' :
              state === 'active' ? 'bg-primary text-primary-foreground' :
                                   'bg-muted text-muted-foreground'
            }`}>
              {state === 'done'
                ? <Check className="h-3.5 w-3.5" strokeWidth={3} />
                : idx + 1}
            </div>
            <p className={`text-xs min-w-0 whitespace-normal [overflow-wrap:anywhere] ${
              state === 'active' ? 'font-semibold text-foreground' : 'text-muted-foreground'
            }`}>{step.label}</p>
            {idx < steps.length - 1 && <div className="h-px flex-1 bg-border" />}
          </div>
        )
      })}
    </div>
  )
}
