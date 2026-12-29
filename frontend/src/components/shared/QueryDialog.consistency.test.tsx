// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, test, vi } from 'vitest'
import { fireEvent, getByRole } from '@testing-library/dom'
import { DatePicker } from './DatePicker'
import RefundQueryDialog from '@/pages/refunds/RefundQueryDialog'
import { PaymentQueryDialog } from './PaymentQueryDialog'
import { EMPTY_PAYMENT_QUERY } from './paymentQuery'
import { QueryDialog } from './QueryDialog'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'

vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => false }) }))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const mounted: Array<{ host: HTMLDivElement; root: ReturnType<typeof createRoot> }> = []
afterEach(() => { for (const { host, root } of mounted.splice(0)) { act(() => root.unmount()); host.remove() } })
function draw(view: React.ReactNode) {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host); mounted.push({ host, root })
  act(() => root.render(view)); return root
}

test('refund查询与其他查询一致：打开直达文本条件，不自动应用', () => {
  const apply = vi.fn(), close = vi.fn()
  draw(<RefundQueryDialog open initial={{ keyword:'', status:'', startDate:'2026-10-18', endDate:'2026-10-24' }} onClose={close} onApply={apply} />)
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
  expect(document.activeElement).toBe(input)
  expect(apply).not.toHaveBeenCalled()
  act(() => getByRole(document.body, 'button', { name:'取消' }).click())
  expect(close).toHaveBeenCalledTimes(1)
})

function invalidDateQuery() {
  const apply = vi.fn()
  const reset = vi.fn()
  draw(<QueryDialog open dialogId="guard-invalid-date" title="日期查询"
    onReset={reset} onApply={apply} onClose={vi.fn()}>
    <input aria-label="关键字" onKeyDown={e => { if (e.key === 'Enter') apply() }} />
    <DatePicker aria-label="开始日期" value="2024-02-29" onChange={vi.fn()} />
  </QueryDialog>)
  const input = getByRole(document.body, 'textbox', { name: '开始日期' }) as HTMLInputElement
  act(() => { fireEvent.change(input, { target: { value: '2025-02-29' } }); fireEvent.focusOut(input) })
  expect(input.validity.customError).toBe(true)
  return { input, apply, reset }
}

test.each(['按钮', '回车'])('日期无效时不通过%s应用旧日期，保留原文和提示', method => {
  const { input, apply } = invalidDateQuery()
  act(() => {
    if (method === '按钮') getByRole(document.body, 'button', { name: '查询' }).click()
    else fireEvent.keyDown(getByRole(document.body, 'textbox', { name: '关键字' }), { key: 'Enter' })
  })
  expect(apply).not.toHaveBeenCalled()
  expect(input.value).toBe('2025-02-29')
  expect(input.getAttribute('aria-invalid')).toBe('true')
  expect(document.activeElement).toBe(input)
  expect(getByRole(document.body, 'alert').textContent).toContain('有效日期')
})

test('重置值与原日期相同时也清除尚未应用的错误文本和校验', () => {
  const { input, apply, reset } = invalidDateQuery()
  act(() => getByRole(document.body, 'button', { name: '重置' }).click())
  expect(reset).toHaveBeenCalledOnce()
  expect(apply).not.toHaveBeenCalled()
  expect(input.value).toBe('2024-02-29')
  expect(input.validity.valid).toBe(true)
  expect(input.hasAttribute('aria-invalid')).toBe(false)
  expect(document.querySelector('[role="alert"]')).toBeNull()
  act(() => getByRole(document.body, 'button', { name: '查询' }).click())
  expect(apply).toHaveBeenCalledOnce()
})

test('账款查询的字段有明确名称；清空只改变草稿，查询沿原值应用并关闭', () => {
  const apply = vi.fn(), close = vi.fn()
  draw(<PaymentQueryDialog open initial={{ ...EMPTY_PAYMENT_QUERY, docNo:'DEMO-APPLIED' }} onClose={close} onApply={apply} partyType={1} labels={{docLabel:'关联单号',partyLabel:'供应商',statusText:v=>v,dateLabel:'创建日期',amountLabel:'账款金额'}} statusOptions={[]} clearValue={{...EMPTY_PAYMENT_QUERY, status:'unsettled'}} />)
  expect((getByRole(document.body, 'textbox', { name:'关联单号' }) as HTMLInputElement).value).toBe('DEMO-APPLIED')
  getByRole(document.body, 'spinbutton', { name:'账款金额（最小值）' })
  getByRole(document.body, 'spinbutton', { name:'账款金额（最大值）' })
  act(() => getByRole(document.body, 'button', { name:'清空' }).click())
  expect(apply).not.toHaveBeenCalled()
  act(() => getByRole(document.body, 'button', { name:'查询' }).click())
  expect(apply).toHaveBeenCalledExactlyOnceWith({...EMPTY_PAYMENT_QUERY,status:'unsettled'})
  expect(close).toHaveBeenCalledTimes(1)
})

test('纯选择查询聚焦可用条件，不因日期输入打开日历', () => {
  const calendar = vi.fn(), apply = vi.fn()
  draw(<QueryDialog open dialogId="selection-query" title="查询库存" onClose={() => {}} onReset={() => {}} onApply={apply}>
    <div className="fc-date-picker"><input aria-label="业务日期" onFocus={calendar} /></div>
    <button>选择仓库</button>
  </QueryDialog>)
  expect(document.activeElement).toBe(getByRole(document.body, 'button', { name:'选择仓库' }))
  expect(calendar).not.toHaveBeenCalled()
  expect(apply).not.toHaveBeenCalled()
})


test('查询弹窗未传说明时不生成套话，传入说明时只在标题下展示一处', () => {
  const close = vi.fn(), apply = vi.fn(), reset = vi.fn()
  const root = draw(<QueryDialog open dialogId="caption-query" title="查询采购单" onClose={close} onApply={apply} onReset={reset}><input aria-label="单号" /></QueryDialog>)
  const dialog = getByRole(document.body, 'dialog')
  expect(dialog.querySelectorAll('.fc-dialog-caption')).toHaveLength(0)
  act(() => root.render(<QueryDialog open dialogId="caption-query" title="查询采购单" description="日期清空后按全部期间查询。" onClose={close} onApply={apply} onReset={reset}><input aria-label="单号" /></QueryDialog>))
  expect(dialog.querySelectorAll('.fc-dialog-caption')).toHaveLength(1)
  expect(dialog.querySelector('.fc-dialog-caption')?.textContent).toBe('日期清空后按全部期间查询。')
  expect(dialog.textContent?.match(/日期清空后/g)).toHaveLength(1)
  act(() => getByRole(dialog, 'button', { name: '重置' }).click())
  expect(reset).toHaveBeenCalledTimes(1)
  expect(apply).not.toHaveBeenCalled()
})


test('普通弹窗说明与ARIA关联统一；未启用说明的共用头保留原输出', () => {
  const render = (description?: React.ReactNode) => <Dialog open><DialogContent>
    <DialogHeader description={description}><DialogTitle>核对资料</DialogTitle></DialogHeader>
    {!description && <DialogDescription className="sr-only">原有隐藏说明</DialogDescription>}
    <div>原有正文</div>
  </DialogContent></Dialog>
  const root = draw(render())
  const dialog = getByRole(document.body, 'dialog')
  expect(dialog.querySelector('.fc-dialog-caption')).toBeNull()
  act(() => root.render(render('保存后按原流程处理。')))
  const caption = dialog.querySelector('.fc-dialog-caption')!
  expect(dialog.querySelectorAll('.fc-dialog-caption')).toHaveLength(1)
  expect(caption.textContent).toBe('保存后按原流程处理。')
  expect(dialog.getAttribute('aria-describedby')).toBe(caption.id)
  expect(dialog.textContent).toContain('原有正文')
  act(() => root.render(render(<><p>批准后按原申请执行。</p><p>凭证结果需要单独核对。</p></>)))
  expect(caption.tagName).toBe('DIV')
  expect(caption.querySelectorAll(':scope > p')).toHaveLength(2)
  expect(caption.querySelector('p p')).toBeNull()
})

test.each([
  { startDate: '2026-10-20', endDate: '2026-10-10', dueStart: '', dueEnd: '', errorLabel: '起始日期', fixLabel: '创建日期（止）' },
  { startDate: '', endDate: '', dueStart: '2026-10-20', dueEnd: '2026-10-10', errorLabel: '到期日的起始日期', fixLabel: '到期日（止）' },
])('账款单号回车沿当前草稿查询，$fixLabel 倒置时保留输入且禁用查询', ({ errorLabel, fixLabel, ...range }) => {
  const apply = vi.fn(), close = vi.fn()
  const initial = { ...EMPTY_PAYMENT_QUERY, ...range, partyName: '合成供应商' }
  draw(<PaymentQueryDialog open initial={initial} onClose={close} onApply={apply} partyType={1} showDueDate
    labels={{ docLabel: '关联单号', partyLabel: '供应商', statusText: v => v, dateLabel: '创建日期', amountLabel: '账款金额' }}
    statusOptions={[]} />)
  const dialog = getByRole(document.body, 'dialog')
  const docNo = getByRole(dialog, 'textbox', { name: '关联单号' }) as HTMLInputElement
  function type(input: HTMLInputElement, value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  function enter(isComposing = false) {
    act(() => { docNo.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing })) })
  }
  type(docNo, 'QA-付款')
  enter()
  expect(getByRole(dialog, 'alert').textContent).toContain(errorLabel)
  expect((getByRole(dialog, 'button', { name: '查询' }) as HTMLButtonElement).disabled).toBe(true)
  expect(apply).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled()
  const end = getByRole(dialog, 'textbox', { name: fixLabel }) as HTMLInputElement
  type(end, '2026-10-22')
  act(() => { end.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
  enter(true)
  expect(apply).not.toHaveBeenCalled()
  enter()
  expect(apply).toHaveBeenCalledExactlyOnceWith({ ...initial, docNo: 'QA-付款', [range.dueStart ? 'dueEnd' : 'endDate']: '2026-10-22' })
  expect(close).toHaveBeenCalledTimes(1)
})

test('打开时选中已有文本，中文选字与长按回车不会触发子级查询', () => {
  const submit = vi.fn()
  draw(<QueryDialog open dialogId="text-query" title="查询" onClose={() => {}} onReset={() => {}} onApply={submit}>
    <input defaultValue="旧条件" onKeyDown={event => { if (event.key === 'Enter') submit() }} />
  </QueryDialog>)
  const input = getByRole(document.body, 'textbox') as HTMLInputElement
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, 3])
  for (const init of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, {}]) {
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init })) })
  }
  expect(submit).toHaveBeenCalledTimes(1)
})

test('鼠标重置后能直接重新输入，跳过日期和只读条件，不发查询', () => {
  const apply = vi.fn()
  draw(<QueryDialog open dialogId="reset-focus" title="查询" onReset={vi.fn()} onApply={apply} onClose={vi.fn()}>
    <input readOnly /><DatePicker aria-label="开始日期" value="" onChange={vi.fn()} />
    <input aria-label="单号" defaultValue="示例" />
  </QueryDialog>)
  const reset = getByRole(document.body, 'button', { name: '重置' })
  act(() => { reset.focus(); reset.click() })
  const field = getByRole(document.body, 'textbox', { name: '单号' }) as HTMLInputElement
  expect(document.activeElement).toBe(field)
  expect(field.selectionEnd).toBe(field.value.length)
  expect(apply).not.toHaveBeenCalled()
})
