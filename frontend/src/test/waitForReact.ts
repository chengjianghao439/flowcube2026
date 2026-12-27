import { act } from 'react'

/** 逐轮刷新 React Query 通知和 DOM 更新。仅在 act 完成后断言，超时时保留原断言错误。 */
export async function waitForReact(assertion: () => void, timeout = 1000) {
  const deadline = performance.now() + timeout
  for (;;) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    try {
      assertion()
      return
    } catch (error) {
      if (performance.now() >= deadline) throw error
    }
  }
}
