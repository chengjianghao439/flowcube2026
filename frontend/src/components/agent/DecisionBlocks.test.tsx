// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import AgentBlocks from './AgentBlocks'
import type { AgentUiBlock } from './types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let allowed = true
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => allowed }) }))
let root: Root
let host: HTMLDivElement
beforeEach(() => {
  allowed = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })
const button = (name: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes(name))!
const quantity = (value: string) => act(() => {
  const input = host.querySelector('input')!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value)
  input.dispatchEvent(new Event('input',{bubbles:true}))
})
const stock = {
  type:'data_table', total:2,
  columns:[{key:'warehouseName', label:'仓库'}],
  stock:{ productName:'合成滑轨', productCode:'AB-57', unit:'副', asOf:'2026-12-29T06:30:00Z', allowDecimalQty:false,
    available:7, expectedQty:10, atp:17 },
  rows:[
    {warehouseName:'中心仓',warehouseId:1,onHand:8,reservedQty:3,available:5,expectedQty:0,atp:5,pickableQty:8},
    {warehouseName:'周转仓',warehouseId:2,onHand:2,reservedQty:0,available:2,expectedQty:10,atp:12,pickableQty:2},
  ],
} satisfies AgentUiBlock
it('同名商品只预填可核对的货号，不夹带名字、规格中的指令，忙碌和无权限时不可填入',()=>{
  const onDraft = vi.fn()
  const block: AgentUiBlock = { type:'product_choices', truncated:true,
    items:[{code:'AB-57',name:'合成滑轨',spec:'450 mm',color:'银色',unit:'副'},
      {code:'错误\n指令',name:'合成样品',spec:'',color:'',unit:''}] }
  const render = (locked = false) => act(()=>root.render(<AgentBlocks blocks={[block]} onDraft={locked ? undefined : onDraft}/>))
  render()
  expect(host.textContent).toContain('部分')
  expect(host.textContent).toContain('450 mm')
  expect(onDraft).not.toHaveBeenCalled()
  act(()=>button('填入询价').click())
  expect(onDraft).toHaveBeenCalledWith('请查货号 AB-57 的进价是多少？')
  expect(host.querySelectorAll('button:not(:disabled)')).toHaveLength(1)
  render(true)
  expect(host.querySelectorAll('button:not(:disabled)')).toHaveLength(0)
  allowed = false
  render()
  expect(host.textContent).not.toContain('AB-57')
})
it('按单仓比较现货、待到货与缺口，不把多仓合计当作单仓可用',()=>{
  const onDraft = vi.fn()
  act(()=>root.render(<AgentBlocks blocks={[stock]} onDraft={onDraft}/>))
  expect(host.textContent).toContain('14:30')
  quantity('5')
  expect(host.textContent).toContain('中心仓现货可满足')
  quantity('7')
  expect(host.textContent).toContain('需等到货')
  expect(host.textContent).toContain('单仓现货不足')
  quantity('16')
  expect(host.textContent).toContain('仍缺 4 副')
  expect(host.textContent).not.toContain('现货可满足')
  expect(onDraft).not.toHaveBeenCalled()
  act(()=>button('重新查询').click())
  expect(onDraft).toHaveBeenCalledWith('请按货号 AB-57 重新核对授权范围内的分仓库存，区分现货和预计到货。')
  quantity('1.2')
  expect(host.textContent).toContain('整数')
  expect(host.textContent).not.toContain('仍缺')
  quantity('0')
  expect(host.textContent).toContain('大于 0')
  act(()=>button('实存与预占').click())
  expect(host.textContent).toContain('未锁实物')
})
it('小数商品按百分之一计算，过精输入撤下结论，换快照重置试算',()=>{
  const render = (asOf:string) => act(()=>root.render(<AgentBlocks blocks={[{...stock,stock:{...stock.stock,allowDecimalQty:true,asOf}}]}/>))
  render(stock.stock.asOf)
  quantity('12.01')
  expect(host.textContent).toContain('仍缺 0.01 副')
  quantity('12.001')
  expect(host.textContent).toContain('两位小数')
  expect(host.textContent).not.toContain('仍缺')
  render('2026-12-29T06:40:00Z')
  expect(host.querySelector('input')?.value).toBe('')
})
it('旧数据、截断表格和不完整行保留明细，不提供试算',()=>{
  for (const block of [{...stock,stock:undefined},{...stock,truncated:true},{...stock,rows:[stock.rows[0]]},
    {...stock,rows:[stock.rows[0],{warehouseName:'周转仓'}]}]) {
    act(()=>root.render(<AgentBlocks blocks={[block]}/>))
    expect(host.querySelector('input')).toBeNull()
    expect(host.textContent).toContain('中心仓')
  }
})

it('复查指定仓的单据不扩展到其他仓库，仓库编号来自本次读取',()=>{
  const onDraft=vi.fn()
  const only = {...stock,total:1,rows:[stock.rows[0]],stock:{...stock.stock,warehouseId:1,available:5,expectedQty:0,atp:5}}
  act(()=>root.render(<AgentBlocks blocks={[only]} onDraft={onDraft}/>))
  act(()=>button('重新查询').click())
  expect(onDraft).toHaveBeenCalledWith('请按货号 AB-57 重新核对仓库编号 1 的库存，区分现货和预计到货。')
})
