// Golden capture: Tailwind 3.4.19 + tailwind-merge 2.6.1, original application CSS/config.
// Keep the first <main> candidate set unchanged; only the edge section adds test candidates.
import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Input } from '../../frontend/src/components/ui/input'
import { Button } from '../../frontend/src/components/ui/button'
import { Badge } from '../../frontend/src/components/ui/badge'
import { SummaryStrip } from '../../frontend/src/components/shared/SummaryStrip'
import { DesktopUpdateBridge } from '../../frontend/src/components/desktop/DesktopUpdateBridge'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../frontend/src/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../frontend/src/components/ui/select'
import { PickerField } from '../../frontend/src/components/shared/PickerField'
import { DatePicker } from '../../frontend/src/components/shared/DatePicker'
import PdaHeader, { PdaRefreshButton } from '../../frontend/src/components/pda/PdaHeader'
import PdaFlowSteps from '../../frontend/src/components/pda/PdaFlowSteps'

function Fixture() {
  const [open, setOpen] = useState(true)
  const [densityOpen, setDensityOpen] = useState(false)
  const [actions, setActions] = useState(0)
  const [pointer, setPointer] = useState('')
  return <>
  <main className="p-6 space-y-4">
    <h1 id="title" className="text-page-title">销售与仓库</h1>
    <Input id="input" placeholder="商品型号" />
    <Button id="primary">确认</Button>
    <Button id="secondary" variant="outline">返回</Button>
    <Button id="pda" size="pda" onPointerDown={event => setPointer(event.pointerType)} onClick={() => setActions(n => n + 1)}>扫码确认</Button>
    <Badge id="badge">待收货</Badge>
    <div id="card" className="card-base p-4 shadow-sm">成套配件</div>
    <div id="surface" className="data-table-header-surface text-xs font-medium border-b">商品 / 数量 / 金额</div>
    <div id="success" className="bg-success/10 text-success border border-success/20 p-2">收货完成</div>
    <div id="warning" className="bg-warning/10 text-warning border border-warning/20 p-2">部分发货</div>
    <div id="space" className="space-y-4"><p id="first">客户</p><p id="second">应收金额</p></div>
    <div id="palette" className="bg-slate-100 text-slate-700 border border-gray-200 p-3">打印说明</div>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent id="dialog"><DialogTitle>来源单据</DialogTitle><p>只读财务明细</p></DialogContent></Dialog>
  </main>
  <section className="p-6" aria-label="样式边界">
    <Button id="open-dialog" onClick={() => setOpen(true)}>查看来源</Button>
    <output id="actions" data-pointer={pointer}>{actions}</output>
    <div className="flex flex-col space-y-4"><div hidden>隐藏</div><div id="hidden-y-first" className="h-4 w-4" /><div id="hidden-y-second" className="h-4 w-4" /></div>
    <div className="flex space-x-4"><div hidden>隐藏</div><div id="hidden-x-first" className="h-4 w-4" /><div id="hidden-x-second" className="h-4 w-4" /></div>
    <div className="flex flex-col space-y-4 sm:space-y-0"><div id="responsive-y-first" className="h-4 w-4" /><div id="responsive-y-second" className="h-4 w-4" /></div>
    <div className="flex space-x-4 sm:space-x-0"><div id="responsive-x-first" className="h-4 w-4" /><div id="responsive-x-second" className="h-4 w-4" /></div>
    <div className="flex flex-col space-y-4"><div id="margin-first" className="h-4 w-4 mb-2" /><div id="margin-second" className="h-4 w-4 mt-2 mb-2" /></div>
    <div className="flex flex-col space-y-4 space-y-reverse"><div id="reverse-y-first" className="h-4 w-4" /><div id="reverse-y-second" className="h-4 w-4" /></div>
    <div className="flex space-x-4 space-x-reverse"><div id="reverse-x-first" className="h-4 w-4" /><div id="reverse-x-second" className="h-4 w-4" /></div>
    <div id="summary" style={{ width: 300 }}><SummaryStrip items={[{ label: '订单', value: '3' }, { label: '应收', value: '100.00' }, { label: '已收', value: '20.00' }]} /></div>
    <div className="flex flex-col divide-y divide-border"><div hidden>隐藏</div><div id="divide-y-first" className="h-4" /><div id="divide-y-second" className="h-4" /></div>
    <div className="flex flex-col divide-y sm:divide-y-0 divide-border"><div id="responsive-divide-first" className="h-4" /><div id="responsive-divide-second" className="h-4" /></div>
    <div className="flex flex-col divide-y divide-y-reverse"><div id="reverse-divide-first" className="h-4" /><div id="reverse-divide-second" className="h-4" /></div>
    <Button id="open-density" onClick={() => setDensityOpen(true)}>查看控件</Button>
    <Dialog open={densityOpen} onOpenChange={setDensityOpen}>
      <DialogContent id="density-dialog" className="fc-form-dialog">
        <DialogHeader description="核对输入和滚动"><DialogTitle>查询条件</DialogTitle></DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          <Input id="density-input" aria-label="金额" />
          <DatePicker id="density-date" aria-label="日期" value="" onChange={() => {}} />
          <Select><SelectTrigger id="density-select" aria-label="账户"><SelectValue placeholder="请选择" /></SelectTrigger></Select>
          <PickerField id="density-picker" value="合成客户" placeholder="请选择" onOpen={() => {}} />
          <Input id="density-compact" className="h-8" aria-label="紧凑输入" />
          <div style={{ height: '700px' }} />
        </div>
        <DialogFooter><Button onClick={() => setDensityOpen(false)}>返回查询</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
  </>
}
function ReadabilityFixture() {
  return <>
    <div className="pda-root">
      <PdaHeader title="WT20261213011" subtitle="江南家居体验中心" onBack={() => {}}
        right={<div className="flex items-center gap-1.5"><span className="text-xs font-medium tabular-nums">0/1 箱</span>
          <PdaRefreshButton loading={false} onRefresh={() => {}} />
        </div>} />
      <PdaFlowSteps steps={[
        { id: 'source', label: '扫整件来源' }, { id: 'target', label: '扫目标盒' }, { id: 'confirm', label: '确认放货' },
      ]} currentId="source" />
      <div role="alert" className="flex items-center justify-between gap-3 text-xs">
        <span>刷新失败，已保留当前 2 个任务</span>
        <Button size="sm" variant="outline">重新刷新</Button>
      </div>
      <Button id="waiting" size="pda" disabled>请先逐箱扫码核对（已核对 0/2 箱）</Button>
    </div>
    <div className="desktop-workspace" style={{ width: 792 }}>
      <Select disabled>
        <SelectTrigger id="pending-area" aria-label="区域"><SelectValue placeholder="请先选择仓库" /></SelectTrigger>
      </Select>
      <Select disabled value="empty">
        <SelectTrigger id="pending-account" aria-label="收入账户"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="empty">请选择收入账户</SelectItem></SelectContent>
      </Select>
      <Button id="pending-draft" disabled>生成采购单草稿</Button>
      <Button id="active-draft">生成采购单草稿</Button>
      <Button id="pending-select" variant="outline" disabled>全选可采购（0）</Button>
      <SummaryStrip items={[
        { label: '资金余额', value: '¥1,000,000,004,806.67' }, { label: '账户', value: '2' },
        { label: '本期收入', value: '¥18.00' }, { label: '本期支出', value: '¥2.00' },
      ]} />
    </div>
  </>
}

const root = createRoot(document.getElementById('root')!)
if (location.search === '?update') {
  window.flowcubeDesktop = {
    isDesktop: true,
    subscribeUpdateState(notify) {
      notify({ stage: 'downloading', current: '1.0.0', version: '1.1.0', percent: 35, notes: '改进桌面更新\n'.repeat(50) })
      return () => {}
    },
  }
  root.render(<DesktopUpdateBridge />)
} else {
  root.render(location.search === '?readability' ? <ReadabilityFixture /> : <Fixture />)
}
requestAnimationFrame(() => requestAnimationFrame(() => { (window as unknown as { __styleReady: boolean }).__styleReady = true }))
