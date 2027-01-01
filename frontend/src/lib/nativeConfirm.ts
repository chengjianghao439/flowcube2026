import { isElectronRuntime } from '@/lib/platform'
import { useAuthStore } from '@/store/authStore'

export function canShowNativeConfirm() {
  return typeof window !== 'undefined' && isElectronRuntime()
    && typeof window.flowcubeDesktop?.showMessageBox === 'function'
}

interface NativeConfirmOptions {
  title: string
  message: string
  confirmText: string
  cancelText: string
  destructive?: boolean
}

/** 只有主动选择第一个按钮才确认。系统默认键、取消键和桥接失败都保留原状。 */
async function ask({ title, message, confirmText, cancelText, destructive }: NativeConfirmOptions) {
  try {
    const result = await window.flowcubeDesktop?.showMessageBox?.({
      type: destructive ? 'warning' : 'question',
      title, message, buttons: [confirmText, cancelText],
      defaultId: 1, cancelId: 1, noLink: true,
    })
    return result?.response === 0
  } catch {
    return false
  }
}

/** 原生窗口不随 React 页面自动关闭，消费结果时仍须核对发起会话。 */
export function requestNativeConfirm(options: NativeConfirmOptions) {
  const { sessionGeneration } = useAuthStore.getState()
  return {
    answer: ask(options),
    isCurrent: () => useAuthStore.getState().sessionGeneration === sessionGeneration,
  }
}
