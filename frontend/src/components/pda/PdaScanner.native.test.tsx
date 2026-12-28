// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaScanner from './PdaScanner'

const native = vi.hoisted(() => ({
  listener: null as null | ((event: { barcode: string }) => void),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => ({
    addListener: async (_name: string, listener: (event: { barcode: string }) => void) => {
      native.listener = listener
      return { remove: async () => {} }
    },
  }),
}))

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  native.listener = null
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  vi.useRealTimers()
})

test('手动输入框打开时仍接收扫码广播，扫码后收起输入框', async () => {
  const onScan = vi.fn()
  await act(async () => { root.render(<PdaScanner onScan={onScan} />) })
  const manualButton = [...host.querySelectorAll('button')].find(button => button.textContent === '手动输入')
  await act(async () => { manualButton?.click() })
  expect(host.querySelector('[data-scanner-manual="true"]')).not.toBeNull()
  await act(async () => { native.listener?.({ barcode: 'I000123' }) })
  expect(onScan).toHaveBeenCalledWith('I000123')
  expect(host.querySelector('[data-scanner-manual="true"]')).toBeNull()
})

test('扫码条只负责接收条码，不提前显示绿色操作成功提示', async () => {
  const onScan = vi.fn()
  await act(async () => { root.render(<PdaScanner onScan={onScan} />) })
  await act(async () => { native.listener?.({ barcode: 'I000123' }) })
  expect(onScan).toHaveBeenCalledWith('I000123')
  expect(host.textContent).not.toContain('已识别')
  expect(host.querySelector('[data-testid="pda-scan-area"]')?.className).not.toContain('bg-emerald')
})

test('手输打开时的广播仍走同一异步业务入口，失败保留原手输但不强制聚焦', async () => {
  let finish!: (result: 'rejected') => void
  const onScan = vi.fn(() => new Promise<'rejected'>(resolve => { finish = resolve }))
  await act(async () => { root.render(<><PdaScanner onScan={onScan} /><button id="other">其他动作</button></>) })
  await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === '手动输入')!.click() })
  const input = host.querySelector<HTMLInputElement>('[data-scanner-manual]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '原手输')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    native.listener?.({ barcode: 'I000123' })
  })
  const other = host.querySelector<HTMLButtonElement>('#other')!
  other.focus()
  expect(onScan).toHaveBeenCalledWith('I000123')
  expect(host.querySelector('input')).toBe(input)
  await act(async () => finish('rejected'))
  expect(input.value).toBe('原手输'); expect(document.activeElement).toBe(other)
})

function keyboardSession() {
  vi.useFakeTimers()
  const onScan = vi.fn(), onStaleInput = vi.fn()
  const show = (target: string) => act(async () => {
    root.render(<PdaScanner scanTarget={target} onScan={onScan} onStaleInput={onStaleInput} />)
  })
  const keys = (...values: string[]) => act(async () => {
    for (const key of values) document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
  return { onScan, onStaleInput, show, keys }
}

// 一次真实键盘流。忙时的结束回车也不能触发当前聚焦的按钮。
function typeKeys(code: string, target: Element = document.body, enter = true) {
  for (const key of code) target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  return enter && !target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
}

async function busyScanner() {
  vi.useFakeTimers()
  let finish!: () => void
  const onScan = vi.fn<(code: string) => Promise<'accepted'>>().mockResolvedValue('accepted')
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('accepted') }))
  const onBusyScan = vi.fn(), onDuplicate = vi.fn(), onStaleInput = vi.fn()
  const show = (target: string) => act(async () => {
    root.render(<PdaScanner scanTarget={target} onScan={onScan} onBusyContainerScan={onBusyScan}
      onDuplicate={onDuplicate} onStaleInput={onStaleInput} />)
  })
  await show('a')
  return { onScan, onBusyScan, onDuplicate, onStaleInput, show, finish: () => act(async () => finish()) }
}

test.each(['广播', '键盘'])('首箱还在处理时收到另一箱的%s，只报漏扫，允许立即重扫', async source => {
  const { onScan, onBusyScan, onDuplicate, finish } = await busyScanner()
  const button = host.querySelector('button')!
  await act(async () => {
    native.listener?.({ barcode: 'I000123' })
    if (source === '广播') native.listener?.({ barcode: 'I000124' })
    else expect(typeKeys('I000124', button)).toBe(true)
  })
  expect(onBusyScan.mock.calls).toEqual([[]])
  expect(onDuplicate).not.toHaveBeenCalled()
  await finish()
  expect(onScan.mock.calls).toEqual([['I000123']])
  await act(async () => { typeKeys('I000124') })
  expect(onScan.mock.calls).toEqual([['I000123'], ['I000124']])
  expect(onBusyScan).toHaveBeenCalledTimes(1)
})

test.each([true, false])('忙时开始的键盘流跨过就绪边界不自动提交，带回车 %s', async enter => {
  const { onScan, onBusyScan, finish } = await busyScanner()
  await act(async () => { typeKeys('I000123') })
  await act(async () => { typeKeys('I00', document.body, false) })
  await finish()
  await act(async () => {
    typeKeys('0124', document.body, enter)
    vi.advanceTimersByTime(210)
  })
  expect(onScan.mock.calls).toEqual([['I000123']])
  expect(onBusyScan.mock.calls).toEqual([[]])
  await act(async () => { typeKeys('I000124') })
  expect(onScan.mock.calls).toEqual([['I000123'], ['I000124']])
})

test.each(['I000123', 'I000124'])('首箱广播后键盘串 %s 跨自动换单，区分回声和忙时漏扫', async code => {
  const { onScan, onBusyScan, onStaleInput, show, finish } = await busyScanner()
  await act(async () => {
    native.listener?.({ barcode: 'I000123' })
    typeKeys(code.slice(0, 3), document.body, false)
  })
  await show('b')
  await finish()
  await act(async () => { typeKeys(code.slice(3)) })
  expect(onScan.mock.calls).toEqual([['I000123']])
  expect(onStaleInput).not.toHaveBeenCalled()
  expect(onBusyScan).toHaveBeenCalledTimes(code === 'I000123' ? 0 : 1)
})

test('忙时漏扫的广播与键盘串配对，尾码不另提交或重复提醒', async () => {
  const { onScan, onBusyScan, finish } = await busyScanner()
  await act(async () => {
    typeKeys('I000123')
    typeKeys('CNT0', document.body, false)
    native.listener?.({ barcode: 'CNT000124' })
  })
  await finish()
  await act(async () => { typeKeys('00124') })
  expect(onScan.mock.calls).toEqual([['I000123']])
  expect(onBusyScan.mock.calls).toEqual([[]])
  await act(async () => { typeKeys('CNT000124') })
  expect(onScan.mock.calls).toEqual([['I000123'], ['CNT000124']])
})

test('原生整码后的键盘同码晚到，沿用回声保护，不把中途停顿当作下一箱', async () => {
  const { onScan, onBusyScan, finish } = await busyScanner()
  await act(async () => {
    native.listener?.({ barcode: 'I000123' })
    typeKeys('I00', document.body, false)
  })
  await finish()
  await act(async () => {
    vi.advanceTimersByTime(80)
    typeKeys('0123')
  })
  expect(onScan.mock.calls).toEqual([['I000123']])
  expect(onBusyScan).not.toHaveBeenCalled()
})

test.each(['广播', '键盘'])('忙时无回车的箱码和下一次独立%s扫码分开处理', async source => {
  const { onScan, onBusyScan, finish } = await busyScanner()
  await act(async () => {
    typeKeys('I000123')
    typeKeys('B000124', document.body, false)
  })
  await finish()
  await act(async () => {
    vi.advanceTimersByTime(65)
    if (source === '广播') native.listener?.({ barcode: 'I000125' })
    else typeKeys('I000125')
  })
  expect(onScan.mock.calls).toEqual([['I000123'], ['I000125']])
  expect(onBusyScan.mock.calls).toEqual([[]])
})

test('同箱重复和双通道回声、短码、输入框、弹窗暂停均不报漏扫', async () => {
  const { onScan, onBusyScan, onDuplicate, finish } = await busyScanner()
  await act(async () => { native.listener?.({ barcode: 'I000123' }) })
  await act(async () => {
    typeKeys('I000123')
    native.listener?.({ barcode: 'I000123' })
    native.listener?.({ barcode: '  9  ' })
    native.listener?.({ barcode: 'P000987' })
    typeKeys('R001234')
    typeKeys('I0')
    const input = document.createElement('input')
    host.append(input)
    expect(typeKeys('I000124', input)).toBe(false)
    input.remove()
    const dialog = document.createElement('div')
    dialog.dataset.pdaScanPaused = 'true'
    host.append(dialog)
    typeKeys('I000124')
    native.listener?.({ barcode: 'I000124' })
    dialog.remove()
  })
  await finish()
  await act(async () => { vi.advanceTimersByTime(210) })
  expect(onBusyScan).not.toHaveBeenCalled()
  expect(onDuplicate).not.toHaveBeenCalled()
  expect(onScan.mock.calls).toEqual([['I000123']])
  await act(async () => { native.listener?.({ barcode: 'I000123' }) })
  expect(onDuplicate).toHaveBeenCalledExactlyOnceWith('I000123')
})

test('未开始硬件扫码的禁用、页面忙碌和待确认均不触发漏扫指引', async () => {
  const onScan = vi.fn(async () => ({ kind: 'pending' as const, requestKey: 'scan-1' }))
  const onBusyScan = vi.fn()
  for (const disabled of [true, false]) {
    await act(async () => root.render(<PdaScanner onScan={onScan} onBusyContainerScan={onBusyScan} disabled={disabled} busy={disabled} />))
    if (!disabled) await act(async () => { typeKeys('I000123') })
    await act(async () => {
      typeKeys('I000124')
      native.listener?.({ barcode: 'I000125' })
    })
  }
  expect(onBusyScan).not.toHaveBeenCalled()
  expect(onScan.mock.calls).toEqual([['I000123']])
})

test('手输提交中不触发硬件连扫指引，原输入不被覆盖', async () => {
  const { onScan, onBusyScan, finish } = await busyScanner()
  await act(async () => { host.querySelector('button')!.click() })
  const input = host.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'I000123')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    native.listener?.({ barcode: 'I000124' })
    typeKeys('I000125')
  })
  expect(input.value).toBe('I000123')
  await finish()
  expect(onScan.mock.calls).toEqual([['I000123']])
  expect(onBusyScan).not.toHaveBeenCalled()
})

test.each([
  { mode: '首字符后切换', first: 'I', rest: '000123', back: false, timer: false },
  { mode: '回车前切换', first: 'I000123', rest: '', back: false, timer: false },
  { mode: '拼接过程中切走再切回', first: 'I00', rest: '0123', back: true, timer: false },
  { mode: '无回车的延迟提交', first: 'I000123', rest: '', back: false, timer: true },
])('$mode 丢弃旧键盘流，允许立即补扫，不重装原生监听', async ({ first, rest, back, timer }) => {
  const { onScan, onStaleInput, show, keys } = keyboardSession()
  await show('a')
  const nativeScan = native.listener
  expect(nativeScan).toBeTypeOf('function')
  await keys(...first)
  await show('b')
  if (back) await show('a')
  if (timer) await act(async () => { vi.advanceTimersByTime(205) })
  else await keys(...rest, 'Enter')
  expect(onScan).not.toHaveBeenCalled()
  expect(onStaleInput).toHaveBeenCalledTimes(1)
  await keys(...'I000123', 'Enter')
  expect(onScan).toHaveBeenCalledExactlyOnceWith('I000123')
  expect(native.listener).toBe(nativeScan)
  await show('c')
  await act(async () => { nativeScan?.({ barcode: 'I000123' }) })
  expect(onScan).toHaveBeenCalledTimes(1)
  await act(async () => { nativeScan?.({ barcode: 'I000124' }) })
  expect(onScan).toHaveBeenLastCalledWith('I000124')
})

test('同一目标刷新不截断输入，旧码未结束时遇到新一轮扫码不误吞新码', async () => {
  const { onScan, onStaleInput, show, keys } = keyboardSession()
  await show('a')
  await keys(...'I00')
  await show('a')
  await keys(...'0123', 'Enter')
  await keys(...'I000124')
  await show('b')
  vi.advanceTimersByTime(60)
  await keys(...'I000125', 'Enter')
  expect(onScan.mock.calls).toEqual([['I000123'], ['I000125']])
  expect(onStaleInput).toHaveBeenCalledTimes(1)
})

test('换单时尚未达到最短长度的残码遇到回车后，不拼接或吞掉下一轮完整扫码', async () => {
  const { onScan, onStaleInput, show, keys } = keyboardSession()
  await show('a')
  await keys('I')
  await show('b')
  await keys('Enter')
  await keys(...'I000123', 'Enter')
  expect(onScan).toHaveBeenCalledExactlyOnceWith('I000123')
  expect(onStaleInput).toHaveBeenCalledTimes(1)
})

test.each([
  { prefix: 'I', tail: '000123', delay: 0, back: false, enter: true },
  { prefix: 'I00', tail: '0123', delay: 80, back: false, enter: false },
  { prefix: 'I000123', tail: '', delay: 0, back: true, enter: true },
])('换单后广播匹配旧键盘前缀 $prefix，拦截整段，结束后同码可以重扫', async ({ prefix, tail, delay, back, enter }) => {
  const { onScan, onStaleInput, show, keys } = keyboardSession()
  await show('a')
  await keys(...prefix)
  await show('b')
  if (back) await show('a')
  vi.advanceTimersByTime(delay)
  await act(async () => { native.listener?.({ barcode: 'I000123' }) })
  await keys(...tail)
  if (enter) await keys('Enter')
  else await act(async () => { vi.advanceTimersByTime(210) })
  expect(onScan).not.toHaveBeenCalled()
  expect(onStaleInput).toHaveBeenCalledTimes(1)
  await act(async () => { native.listener?.({ barcode: 'I000123' }) })
  expect(onScan).toHaveBeenCalledExactlyOnceWith('I000123')
})

test('同一对象广播先到整码，后到的键盘尾码不能另作一次扫码，回车不能误触按钮', async () => {
  const { onScan, onStaleInput, show, keys } = keyboardSession()
  await show('a')
  await keys(...'I00')
  await act(async () => { native.listener?.({ barcode: 'I000123' }) })
  expect(onScan).toHaveBeenCalledExactlyOnceWith('I000123')
  await show('b')
  await keys(...'0123')
  const button = host.querySelector('button')!
  const press = () => button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  await act(async () => { expect(press()).toBe(false) })
  expect(onScan).toHaveBeenCalledTimes(1)
  expect(onStaleInput).not.toHaveBeenCalled()
  // 已收尾后，无扫码串的普通按钮回车仍按原行为激活。
  expect(press()).toBe(true)
  await keys(...'I000124', 'Enter')
  expect(onScan).toHaveBeenLastCalledWith('I000124')
})

test('完整键盘码后紧跟原生广播，收尾回车被消费，下一码不与旧输入拼接', async () => {
  const { onScan, show, keys } = keyboardSession()
  await show('a')
  await keys(...'I000123')
  await act(async () => { native.listener?.({ barcode: 'I000123' }) })
  const button = host.querySelector('button')!
  expect(button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))).toBe(false)
  await keys(...'I000124')
  await act(async () => { native.listener?.({ barcode: 'I000124' }) })
  await keys(...'I000125', 'Enter')
  expect(onScan.mock.calls).toEqual([['I000123'], ['I000124'], ['I000125']])
})

test('换单后不同的完整广播立即独立处理，手输键盘与普通按钮回车不归扫码枪', async () => {
  const { onScan, show, keys } = keyboardSession()
  await show('a')
  await keys(...'I000123')
  await show('b')
  await act(async () => { native.listener?.({ barcode: 'I000124' }) })
  expect(onScan).toHaveBeenCalledExactlyOnceWith('I000124')
  await keys('Enter')
  const input = document.createElement('input')
  host.append(input)
  try {
    for (const key of [...'I000777', 'Enter']) {
      expect(input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))).toBe(true)
    }
    expect(onScan).toHaveBeenCalledTimes(1)
  } finally { input.remove() }
})

test.each(['I00', ''] as const)('广播送出整码时键盘已到 %s，异步结束不能放行剩余尾码', async prefix => {
  vi.useFakeTimers()
  let finish!: () => void
  const onScan = vi.fn(() => new Promise<'accepted'>(resolve => { finish = () => resolve('accepted') }))
  await act(async () => root.render(<PdaScanner scanTarget="a" onScan={onScan} />))
  const type = async (...values: string[]) => {
    await act(async () => {
      for (const key of values) document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    })
  }
  await type(...prefix)
  await act(async () => { native.listener?.({ barcode: 'I000123' }) })
  await type(...(prefix ? '0' : 'I000'))
  await act(async () => finish())
  await type(...'123', 'Enter')
  expect(onScan).toHaveBeenCalledExactlyOnceWith('I000123')
  await type(...'I000124', 'Enter')
  expect(onScan.mock.calls).toEqual([['I000123'], ['I000124']])
  await act(async () => finish())
})
