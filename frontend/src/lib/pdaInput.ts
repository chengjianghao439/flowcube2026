import type { KeyboardEvent } from 'react'
import { qtyStep } from './qtyStep'

/** 选词中的回车只交给输入法。部分 Android WebView 仅通过 229 标记组合输入。 */
export function isComposingKey(event: KeyboardEvent<HTMLInputElement>) {
  return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
}

/** 只允许从用户正在编辑的输入框按回车移焦。挂载、刷新、扫码都不会拉起键盘。 */
export function pdaNextField(event: KeyboardEvent<HTMLInputElement>, next?: HTMLInputElement | null) {
  if (event.key !== 'Enter' || isComposingKey(event)) return
  event.preventDefault()
  if (event.repeat || document.activeElement !== event.currentTarget) return
  if (next && !next.disabled && !next.readOnly) {
    next.focus()
    if (next.type === 'number') next.select()
  } else {
    event.currentTarget.blur()
  }
}

/** 只在当前录入组内切换数量，不跨到扫码区或触发业务提交。 */
export function pdaQuantityInput(allowDecimal: boolean, hasNext = false) {
  return {
    type: 'number',
    inputMode: allowDecimal ? 'decimal' : 'numeric',
    step: qtyStep(allowDecimal),
    enterKeyHint: hasNext ? 'next' : 'done',
    autoComplete: 'off',
    onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
      if (event.key !== 'Enter') return
      const input = event.currentTarget
      const group = hasNext ? input.closest('[data-pda-quantity-group]') : null
      const fields = Array.from(group?.querySelectorAll<HTMLInputElement>('input[type="number"]:enabled:not([readonly])') ?? [])
      const index = fields.indexOf(input)
      pdaNextField(event, index >= 0 ? fields[index + 1] : undefined)
    },
  } as const
}
