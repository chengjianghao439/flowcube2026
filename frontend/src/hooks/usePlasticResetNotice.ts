import { useCallback, useState } from 'react'
import type { FlashState } from '@/hooks/usePdaFeedback'

const reset: FlashState = { type: 'warn', msg: '作业环境已切换。请先核对原作业，再重新扫码。' }

/** 外层保留是否有输入这一标志。工作区换代会销毁原表单及回调，不携带商品或数量。 */
export function usePlasticResetNotice(context: string) {
  const [work, setWork] = useState({ context, hasInput: false, show: false })
  const onDraft = useCallback((hasInput: boolean) => {
    setWork(previous => {
      if (previous.context === context && previous.hasInput === hasInput) return previous
      const show = previous.context !== context && previous.hasInput && !hasInput
      return { context, hasInput, show }
    })
  }, [context])
  const show = work.context === context ? work.show : work.hasInput
  return { notice: show ? reset : null, onDraft }
}
