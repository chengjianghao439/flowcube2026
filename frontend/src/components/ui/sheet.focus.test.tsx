// @vitest-environment jsdom
import { act, StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { Dialog, DialogContent, DialogTitle } from './dialog'
import { Sheet, SheetContent, SheetTitle } from './sheet'

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  act(() => root.unmount())
  await settle()
  host.remove()
})
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === name)!
const dialogs = () => document.querySelectorAll<HTMLElement>('[role="dialog"]')
async function settle() {
  // Radix schedules focus restoration after the portal unmounts.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
async function click(name: string) {
  act(() => { button(name).focus(); button(name).click() })
  await settle()
}
function escape() {
  act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
}
function pointerDown(node: Element) {
  act(() => { node.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
}
type Entry = 'enabled' | 'gone' | 'hidden' | 'inert' | 'disabled' | 'aria-disabled' | 'aria-hidden'
function Fixture({ modal = true, active = true, entry = 'enabled', onCloseAutoFocus, onInteractOutside }: {
  modal?: boolean
  active?: boolean
  entry?: Entry
  onCloseAutoFocus?: (event: Event) => void
  onInteractOutside?: (event: Event) => void
}) {
  const [open, setOpen] = useState(false)
  return <>
    <div aria-hidden={entry === 'aria-hidden' || undefined} hidden={entry === 'hidden'} {...(entry === 'inert' ? { inert: '' } : {})}>
      {entry !== 'gone' && <button disabled={entry === 'disabled'} aria-disabled={entry === 'aria-disabled'} onClick={() => setOpen(true)}>查看条码</button>}
    </div>
    <SectionVisibilityContext.Provider value={active}>
      <Sheet open={open} onOpenChange={setOpen} modal={modal}>
        <SheetContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus} onInteractOutside={onInteractOutside}>
          <SheetTitle>条码清单</SheetTitle>
          <input aria-label="查找" />
        </SheetContent>
      </Sheet>
    </SectionVisibilityContext.Provider>
    <button>下一行</button>
  </>
}

test.each([
  { modal: true, action: 'Esc' },
  { modal: true, action: '关闭' },
  { modal: true, action: '遮罩' },
  { modal: false, action: 'Esc' },
  { modal: false, action: '关闭' },
])('独立入口打开后，$action 回到原入口，modal=$modal', async ({ modal, action }) => {
  act(() => root.render(<Fixture modal={modal} />))
  await click('查看条码')
  expect(dialogs()[0]?.contains(document.activeElement)).toBe(true)
  if (action === '关闭') await click('关闭')
  else if (action === '遮罩') pointerDown(document.querySelector('.fc-sheet-overlay')!)
  else escape()
  await settle()
  expect(dialogs()).toHaveLength(0)
  expect(document.activeElement).toBe(button('查看条码'))
})

test('非模态预览允许外部点击，不能抢回用户刚选的控件', async () => {
  act(() => root.render(<Fixture modal={false} />))
  await click('查看条码')
  pointerDown(button('下一行'))
  await click('下一行')
  expect(dialogs()).toHaveLength(0)
  expect(document.activeElement).toBe(button('下一行'))
})

test('调用方阻止非模态外点关闭后，Esc 仍可回到原入口', async () => {
  const outside = vi.fn((e: Event) => e.preventDefault())
  act(() => root.render(<Fixture modal={false} onInteractOutside={outside} />))
  await click('查看条码')
  pointerDown(button('下一行'))
  await settle()
  expect(outside).toHaveBeenCalledOnce()
  expect(dialogs()).toHaveLength(1)
  escape()
  await settle()
  expect(document.activeElement).toBe(button('查看条码'))
})

test.each(['gone', 'hidden', 'inert', 'disabled', 'aria-disabled', 'aria-hidden'] as const)('关闭时入口 %s 不尝试聚焦', async entry => {
  act(() => root.render(<Fixture />))
  await click('查看条码')
  const focus = vi.spyOn(button('查看条码'), 'focus')
  act(() => root.render(<Fixture entry={entry} />))
  escape()
  await settle()
  expect(dialogs()).toHaveLength(0)
  expect(focus).not.toHaveBeenCalled()
})

test('隐藏页和关闭后的延迟回调不能抢另一页焦点', async () => {
  act(() => root.render(<Fixture />))
  await click('查看条码')
  act(() => root.render(<Fixture active={false} />))
  act(() => button('下一行').focus())
  await settle()
  expect(dialogs()).toHaveLength(0)
  expect(document.activeElement).toBe(button('下一行'))
})

test('显式关闭回焦由调用方接管', async () => {
  const own = vi.fn((e: Event) => { e.preventDefault(); button('下一行').focus() })
  act(() => root.render(<Fixture onCloseAutoFocus={own} />))
  await click('查看条码')
  escape()
  await settle()
  expect(own).toHaveBeenCalledOnce()
  expect(document.activeElement).toBe(button('下一行'))
})

function Relay({ sheet = false, unmount = false }: { sheet?: boolean; unmount?: boolean }) {
  const [step, setStep] = useState('idle')
  return <>
    <button onClick={() => setStep('source')}>查看文档</button>
    {!sheet && <Dialog open={step === 'next'} onOpenChange={() => setStep('idle')}>
      <DialogContent aria-describedby={undefined}><DialogTitle>编辑文档</DialogTitle>
        <button onClick={() => setStep('idle')}>取消编辑</button>
      </DialogContent>
    </Dialog>}
    {(!unmount || step === 'source') && <Sheet open={step === 'source'} onOpenChange={() => setStep('idle')}>
      <SheetContent aria-describedby={undefined}>
        <SheetTitle>文档详情</SheetTitle><button onClick={() => setStep('next')}>编辑</button>
      </SheetContent>
    </Sheet>}
    {sheet && <Sheet open={step === 'next'} onOpenChange={() => setStep('idle')}>
      <SheetContent aria-describedby={undefined}><SheetTitle>编辑文档</SheetTitle>
        <button onClick={() => setStep('idle')}>取消编辑</button>
      </SheetContent>
    </Sheet>}
  </>
}

test.each([
  { sheet: false, unmount: false },
  { sheet: true, unmount: false },
  { sheet: false, unmount: true },
  { sheet: true, unmount: true },
])('抽屉接续打开下一层，先交给新层再回最初入口，sheet=$sheet，unmount=$unmount', async props => {
  act(() => root.render(<Relay {...props} />))
  await click('查看文档')
  const focus = vi.spyOn(button('查看文档'), 'focus')
  await click('编辑')
  await settle()
  expect(dialogs()).toHaveLength(1)
  expect(document.activeElement).toBe(button('取消编辑'))
  expect(focus).not.toHaveBeenCalled()
  await click('取消编辑')
  await settle()
  expect(dialogs()).toHaveLength(0)
  expect(document.activeElement).toBe(button('查看文档'))
})

test('严格模式的挂载重放不会提前还焦或破坏第二次打开', async () => {
  act(() => root.render(<StrictMode><Fixture /></StrictMode>))
  for (let i = 0; i < 2; i++) {
    await click('查看条码')
    await settle()
    expect(dialogs()[0].contains(document.activeElement)).toBe(true)
    escape()
    await settle()
    expect(document.activeElement).toBe(button('查看条码'))
  }
})

test('非模态预览在不可聚焦的外部空白处关闭时也不主动夺回焦点', async () => {
  act(() => root.render(<Fixture modal={false} />))
  await click('查看条码')
  const focus = vi.spyOn(button('查看条码'), 'focus')
  pointerDown(document.body)
  await settle()
  expect(dialogs()).toHaveLength(0)
  expect(focus).not.toHaveBeenCalled()
})

test('另一个独立弹窗由自己的按钮打开，入口消失后不能错误回到刚关闭的抽屉入口', async () => {
  function Independent({ removed = false }: { removed?: boolean }) {
    const [open, setOpen] = useState(false)
    return <>
      <Fixture />
      {!removed && <button onClick={() => setOpen(true)}>独立操作</button>}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined}><DialogTitle>新窗口</DialogTitle><input aria-label="新字段" /></DialogContent>
      </Dialog>
    </>
  }
  act(() => root.render(<Independent />))
  await click('查看条码')
  const focus = vi.spyOn(button('查看条码'), 'focus')
  escape()
  await click('独立操作')
  await settle()
  expect(document.activeElement).toBe(document.querySelector('[aria-label="新字段"]'))
  act(() => root.render(<Independent removed />))
  escape()
  await settle()
  expect(dialogs()).toHaveLength(0)
  expect(focus).not.toHaveBeenCalled()
})

test('抽屉内子弹窗保留外层时回到抽屉内按钮，外层关闭才回到页面', async () => {
  function Nested() {
    const [sheet, setSheet] = useState(false)
    const [child, setChild] = useState(false)
    return <>
      <button onClick={() => setSheet(true)}>我的习惯</button>
      <Sheet open={sheet} onOpenChange={setSheet}>
        <SheetContent aria-describedby={undefined}><SheetTitle>习惯中心</SheetTitle>
          <button onClick={() => setChild(true)}>移除习惯</button>
        </SheetContent>
      </Sheet>
      <Dialog open={child} onOpenChange={setChild}>
        <DialogContent aria-describedby={undefined}><DialogTitle>确认移除</DialogTitle><input aria-label="核对" /></DialogContent>
      </Dialog>
    </>
  }
  act(() => root.render(<Nested />))
  await click('我的习惯')
  await click('移除习惯')
  expect(dialogs()).toHaveLength(2)
  escape()
  await settle()
  expect(document.activeElement).toBe(button('移除习惯'))
  escape()
  await settle()
  expect(document.activeElement).toBe(button('我的习惯'))
})
