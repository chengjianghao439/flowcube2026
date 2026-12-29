'use strict'
// jsdom 组件测试，保留页面、BaseCrudPage 和实际 React Query，替换网络、展示外壳与打印。
const { test } = require('node:test')
const path = require('node:path')
const fs = require('node:fs')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const req = s => require(path.resolve('frontend/node_modules',s))
const ts = req('typescript')
const { JSDOM } = req('jsdom')
const html = new JSDOM('<main></main>', { url:'https://synthetic.invalid/' })
Object.assign(globalThis, { window:html.window, document:html.window.document, IS_REACT_ACT_ENVIRONMENT:true })
const React = req('react')
const { act, createElement:h } = React
const { createRoot } = req('react-dom/client')
const Query = req('@tanstack/react-query')
const empty = () => null
const capture = ({children}) => children
const seen = { gets:[], posts:[], snapshots:[], warnings:[] }
let pending
const request = async ({warehouseId=null}) => {
  seen.gets.push(warehouseId)
  const warehouse=warehouseId||1
  if(warehouse===3 && pending) await pending.promise
  return [1,2,3].map(n=>({ id:warehouse*10+n,code:String.fromCharCode(64+warehouse)+'0'+n,warehouseId:warehouse,warehouseName:'仓'+warehouse }))
}
const deps = {
  react:React, 'react/jsx-runtime':req('react/jsx-runtime'),
  clsx:req('clsx'), 'tailwind-merge':req('tailwind-merge'), 'lucide-react':req('lucide-react'),
  '@tanstack/react-query':Query, '@/api/client':{ApiClientError:Error},
  '@/components/layout/TabPathContext':{TabPathContext:React.createContext('/sorting-bins')},
  '@/components/layout/SectionVisibilityContext':{useSectionActive:()=>true},
  '@/components/ui/button':{Button:({children,disabled,onClick,'aria-pressed':pressed})=>h('button',{disabled,onClick,'aria-pressed':pressed},children)},
  '@/components/ui/input':{Input:'input'}, '@/components/ui/label':{Label:'label'},
  '@/components/ui/dialog':{Dialog:({open,children})=>open?children:null,DialogTitle:capture,DialogContent:capture,DialogHeader:capture,DialogFooter:capture},
  '@/components/shared/PageHeader':{default:({actions})=>actions},
  '@/components/shared/DataTable':{default:({data})=>h('div',{id:'shown'},data.map(x=>x.code).join(' '))},
  '@/components/shared/EmptyState':{EmptyState:empty},
  '@/components/shared/EditModeBadge':{EditModeBadge:empty},
  '@/components/shared/ListSummary':{default:empty},
  '@/components/shared/StatusBadge':{SoftStatusLabel:empty},
  '@/components/shared/QueryErrorState':{QueryErrorState:empty},
  '@/components/shared/TableActionsMenu':{default:empty},
  '@/components/shared/ConfirmDialog':{ConfirmDialog:empty},
  '@/components/shared/QueryChips':{QueryChips:empty},
  '@/components/shared/WarehouseSelect':{WarehouseSelect:empty},
  '@/lib/toast':{toast:{success:empty,warning:message=>seen.warnings.push(message),error:empty}},
  '@/lib/exportDownload':{},'@/lib/editMode':{editTargetLabel:empty},
  '@/lib/permission-codes':{PERMISSIONS:{SORTING_BIN_MANAGE:1,SORTING_BIN_VIEW:2,WAREHOUSE_TASK_ASSIGN:3}},
  '@/hooks/usePermission':{usePermission:()=>({can:p=>p===1||p===2})},
  '@/hooks/useDirtyGuard':{useDirtyGuard:empty},
  '@/lib/printQueue':{triggerPrintPoll:empty,printQueueFeedback:()=>({level:'success'})},
  '@/api/sorting-bins':{getSortingBinsApi:request,printSortingBinLabelsApi:async ids=>{
    seen.posts.push([...ids]);return seen.reply??{queuedCount:ids.length,unprintableCount:0}
  }},
  './constants':{},'./handoff':{readSortingBinHandoff:empty},
  './release':{
    createRelease:()=>assert.fail('打印选格不应创建释放请求'),
    releaseAndCheck:()=>assert.fail('打印选格不应释放分拣格'),
    ReleaseUnconfirmed:class extends Error {},
  },
  './AssignSortingBinDialog':{default:empty},
  './SortingBinQueryDialog':{default:({open,onApply})=>open?h('div',{},...[1,2,3,4].map(warehouseId=>h('button',{key:warehouseId,onClick:()=>onApply({
    warehouseId,warehouseName:'仓'+warehouseId,status:'',keyword:'',
  })},'选仓'+warehouseId))):null},
}
function component(live){
  const f=path.resolve(__dirname,'..',live)
  const js=ts.transpileModule(fs.readFileSync(f,'utf8'),{fileName:f,compilerOptions:{
    target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,
  }}).outputText
  const module={exports:{}}
  vm.runInNewContext(js,{
    module,exports:module.exports,React,Error,
    require:k=>{assert.ok(Object.hasOwn(deps,k),k);return deps[k]},
    window,document,setTimeout,clearTimeout,console,
  },{filename:f,timeout:900})
  return module.exports
}
const {queryClient:client}=component('frontend/src/lib/queryClient.ts')
deps['@/lib/utils']=component('frontend/src/lib/utils.ts')
deps['@/components/shared/FormField']=component('frontend/src/components/shared/FormField.tsx')
deps['@/components/shared/CompactDisclosure']=component('frontend/src/components/shared/CompactDisclosure.tsx')
deps['@/lib/sortingBinCode']=component('frontend/src/lib/sortingBinCode.ts')
deps['@/components/shared/BaseCrudPage']=component('frontend/src/components/shared/BaseCrudPage.tsx')
const page=component('frontend/src/pages/sorting-bins/index.tsx').default
const container=document.querySelector('main')
const root=createRoot(container)
const tick=()=>act(async()=>{await new Promise(r=>setTimeout(r,15))})
const choose=async title=>{
  const btn=[...container.querySelectorAll('button')].find(b=>b.textContent.startsWith(title))
  assert.ok(btn,'找不到 '+title+' 的按钮：'+container.textContent)
  assert.equal(btn.closest('[hidden]'),null,title+' 尚未展开')
  assert.equal(btn.disabled,false,title+' 处于禁用')
  await act(async()=>{btn.click()})
  await tick()
}
async function select(wh){
  await choose('查询')
  await choose('选仓'+wh)
}
const snapshot=name=>{
  const shown=document.querySelector('#shown')?.textContent
  const checked=[...container.querySelectorAll('button[aria-pressed=true]')].map(b=>b.textContent)
  seen.snapshots.push({name,shown,checked})
}
test('分拣格批量弹窗与当前列表一致，保留手动取消，旧请求完成也不能换仓', async()=>{
  try {
    await act(async()=>{root.render(h(Query.QueryClientProvider,{client},h(page)))})
    await tick()
    assert(client.getDefaultOptions().queries.staleTime>0)
    await select(1)
    await select(2)
    await select(1)
    const batchActions=container.querySelector('[role="group"][aria-label="批量操作"]')
    assert.ok(batchActions?.hidden,'批量操作默认折叠')
    await choose('批量操作')
    assert.equal(batchActions.hidden,false,'展开后才能选择打印条码')
    await choose('批量打印条码')
    snapshot('A→B→A 缓存返回')
    await choose('确认打印')
    await select(2)
    await choose('批量打印条码')
    await choose('B02')
    snapshot('取消中间格')
    await act(async()=>{await client.invalidateQueries({queryKey:['sorting-bins']})})
    await tick()
    snapshot('当前列表重新获取')
    await choose('确认打印')
    pending=Promise.withResolvers()
    await select(3)
    const blocked=[...container.querySelectorAll('button')].find(b=>b.textContent.startsWith('批量打印条码'))
    assert(blocked?.disabled,'当前仓仍在读取，不能用上一仓的列表打印')
    await select(4)
    await act(async()=>{pending.resolve()})
    await tick()
    await choose('批量打印条码')
    snapshot('旧请求在新筛选后完成')
    await choose('确认打印')
    assert.deepEqual(seen.gets,[null,1,2,2,3,4],'读取命中缓存、刷新和延迟必须真实发生')
    assert.deepEqual(seen.snapshots.map(s=>s.shown),['A01 A02 A03','B01 B02 B03','B01 B02 B03','D01 D02 D03'])
    assert.deepEqual(seen.snapshots.map(s=>s.checked.map(label=>label.slice(0,3))),[
      ['A01','A02','A03'],['B01','B03'],['B01','B03'],['D01','D02','D03'],
    ])
    assert.deepEqual(seen.posts,[[11,12,13],[21,23],[41,42,43]],'批量提交应跟随当前列表与主动勾选')
    // 同筛选结果变化，失效及移出前 100 个的条目不自动重新选中。
    await choose('批量打印条码')
    await choose('D02')
    const liveKey=client.getQueryCache().findAll({queryKey:['sorting-bins']}).find(q=>q.queryKey.at(-1)===4).queryKey
    const oldRows=client.getQueryData(liveKey)
    const current=async next=>{
      await act(async()=>{client.setQueryData(liveKey,next)})
      await tick()
      return [...container.querySelectorAll('button[aria-pressed=true]')].map(b=>b.textContent.slice(0,3))
    }
    const appended={...oldRows[0],id:44,code:'D04'}
    assert.deepEqual(await current([oldRows[0],oldRows[1],appended]),['D01'])
    assert.deepEqual(await current(oldRows),['D01'],'已移出的 D03 再出现时不能自动选中')
    assert.deepEqual(await current([{...oldRows[0],code:'D99'},oldRows[1],appended]),[])
    const confirm=[...container.querySelectorAll('button')].find(b=>b.textContent.startsWith('确认打印'))
    assert.equal(confirm.disabled,true)
    await choose('D04')
    const shown=client.getQueryData(liveKey)
    await act(async()=>{await client.invalidateQueries({queryKey:liveKey,exact:true,refetchType:'none'})})
    await tick()
    assert.equal(client.getQueryState(liveKey).isInvalidated,true)
    await act(async()=>{confirm.click()})
    await tick()
    assert.equal(seen.posts.length,3,'未重新请求的失效缓存不允许继续提交')
    assert.deepEqual(await current(shown),['D04'])
    await choose('确认打印')
    assert.deepEqual(seen.posts.at(-1),[44])
    seen.reply={queuedCount:0,unprintableCount:3,replayed:true}
    await choose('批量打印条码')
    await choose('确认打印')
    assert.match(seen.warnings.at(-1),/原批次.*未入队/)
    assert.doesNotMatch(seen.warnings.at(-1),/请先.*绑定/)
  } finally {
    await act(async()=>{root.unmount()})
    client.clear()
    html.window.close()
  }
})
