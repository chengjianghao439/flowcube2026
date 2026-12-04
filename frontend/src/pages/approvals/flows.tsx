import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { useState, useId } from 'react'
import { ArrowDown, ArrowRight, ArrowUp, Plus } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { useDialogDraftGuard } from '@/hooks/useDialogDraftGuard'
import { EditModeBadge, UnsavedBadge } from '@/components/shared/EditModeBadge'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { toast } from '@/lib/toast'
import { getRolesApi } from '@/api/settings'
import { visibleRoles } from '@/lib/visibleRoles'
import { useDepartments } from '@/hooks/useDepartments'
import { useUsers } from '@/hooks/useUsers'
import {
  useApprovalFlows, useCreateApprovalFlow, useUpdateApprovalFlow, useDeleteApprovalFlow,
} from '@/hooks/useApprovals'
import { APPROVER_TYPE } from '@/types/approval'
import type { ApprovalFlow } from '@/types/approval'
import type { TableColumn } from '@/types'

const BIZ_TYPES = [
  { value: 'sale_credit_override', label: '超额放行申请' },
  { value: 'expense_claim', label: '费用报销' },
  { value: 'purchase_order', label: '采购单' },
  { value: 'inventory_disposal', label: '滞销处理单' },
  { value: 'product_price', label: '商品改价申请' },
]
const BIZ_LABEL: Record<string, string> = Object.fromEntries(BIZ_TYPES.map(b => [b.value, b.label]))
const APPROVER_LABEL: Record<number, string> = { [APPROVER_TYPE.ROLE]: '指定角色', [APPROVER_TYPE.DEPT_MANAGER]: '部门负责人', [APPROVER_TYPE.USER]: '指定用户' }

interface FlowDraft {
  bizType: string
  name: string
  minAmount: string
  maxAmount: string
  isActive: boolean
  remark: string
  steps: Array<{
    stepOrder: number
    approverType: number
    roleId: string
    departmentId: string
    userId: string
  }>
}
const emptyStep = (stepOrder: number) => ({ stepOrder, approverType: APPROVER_TYPE.ROLE, roleId: '', departmentId: '', userId: '' })
const emptyFlow = (): FlowDraft => ({ bizType: 'purchase_order', name: '', minAmount: '', maxAmount: '', isActive: true, remark: '', steps: [emptyStep(1)] })
const NO_CHOICE = '__none__'

export default function ApprovalFlowsPage() {
  const { data: flows = [], isSuccess, isLoading, isFetching, isError, error, refetch } = useApprovalFlows()
  const { mutate: createFlow, isPending: creating } = useCreateApprovalFlow()
  const { mutate: updateFlow, isPending: updating } = useUpdateApprovalFlow()
  const { mutate: deleteFlow, isPending: deleting } = useDeleteApprovalFlow()
  const { data: roles = [] } = useQuery({ queryKey: ['roles'], queryFn: () => getRolesApi().then(r => r || []) })
  const selectableRoles = visibleRoles(roles)
  const { data: departments = [] } = useDepartments()
  const { data: usersData } = useUsers({ pageSize: 500, keyword: '' })
  const users = usersData?.list ?? []

  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<ApprovalFlow | null>(null)
  const [form, setForm] = useState<FlowDraft>(emptyFlow())
  const inputId = useId()
  const [baseline, setBaseline] = useState(form)
  const dirty = JSON.stringify(form) !== JSON.stringify(baseline)
  const draft = useDialogDraftGuard({ open: formOpen, identity: editing?.id ?? 'new', dirty, pending: creating || updating, onClose: () => setFormOpen(false) })
  const [deleteTarget, setDeleteTarget] = useState<ApprovalFlow | null>(null)

  function openCreate() {
    setEditing(null)
    const next = emptyFlow(); setForm(next); setBaseline(next)
    setFormOpen(true)
  }
  function openEdit(f: ApprovalFlow) {
    setEditing(f)
    const next = {
      bizType: f.bizType,
      name: f.name,
      minAmount: String(f.minAmount),
      maxAmount: f.maxAmount == null ? '' : String(f.maxAmount),
      isActive: f.isActive,
      remark: f.remark ?? '',
      steps: (f.steps ?? []).map(s => ({
        stepOrder: s.stepOrder,
        approverType: s.approverType,
        roleId: s.roleId != null ? String(s.roleId) : '',
        departmentId: s.departmentId != null ? String(s.departmentId) : '',
        userId: s.userId != null ? String(s.userId) : '',
      })),
    }
    setForm(next); setBaseline(next)
    setFormOpen(true)
  }

  function setStep(index: number, patch: Partial<FlowDraft['steps'][number]>) {
    setForm(f => ({
      ...f,
      steps: f.steps.map((s, i) => (i === index ? { ...s, ...patch } : s)),
    }))
  }
  function addStep() {
    setForm(f => ({ ...f, steps: [...f.steps, emptyStep(f.steps.length + 1)] }))
  }
  function removeStep(index: number) {
    setForm(f => {
      const steps = f.steps.filter((_, i) => i !== index).map((s, i) => ({ ...s, stepOrder: i + 1 }))
      return { ...f, steps }
    })
  }
  function moveStep(index: number, delta: -1 | 1) {
    setForm(f => {
      const target = index + delta
      if (target < 0 || target >= f.steps.length) return f
      const next = f.steps.slice()
      ;[next[index], next[target]] = [next[target], next[index]]
      return { ...f, steps: next.map((s, i) => ({ ...s, stepOrder: i + 1 })) }
    })
  }
  function describeStepTarget(step: FlowDraft['steps'][number]): string {
    if (step.approverType === APPROVER_TYPE.ROLE) {
      if (!step.roleId) return '未选角色'
      return selectableRoles.find(r => String(r.id) === step.roleId)?.name ?? '隐藏角色'
    }
    if (step.approverType === APPROVER_TYPE.DEPT_MANAGER) {
      if (!step.departmentId || step.departmentId === '0') return '申请人所属部门'
      return departments.find(d => String(d.id) === step.departmentId)?.name ?? `部门 #${step.departmentId}`
    }
    if (!step.userId) return '未选用户'
    return users.find(u => String(u.id) === step.userId)?.realName ?? `用户 #${step.userId}`
  }

  function handleSave() {
    if (!form.name.trim()) return toast.error('请填写流程名称')
    if (form.steps.length === 0) return toast.error('至少配置一个审批节点')
    for (const s of form.steps) {
      if (s.approverType === APPROVER_TYPE.ROLE && !s.roleId) return toast.error(`第 ${s.stepOrder} 级：审批人类型为「指定角色」时，必须选择角色`)
      if (s.approverType === APPROVER_TYPE.USER && !s.userId) return toast.error(`第 ${s.stepOrder} 级：审批人类型为「指定用户」时，必须选择用户`)
    }
    const submission = draft.beginSubmit()
    if (!submission) return
    const payload = {
      bizType: form.bizType,
      name: form.name.trim(),
      minAmount: form.minAmount ? Number(form.minAmount) : 0,
      maxAmount: form.maxAmount === '' ? null : Number(form.maxAmount),
      isActive: form.isActive,
      remark: form.remark,
      steps: form.steps.map(s => ({
        stepOrder: s.stepOrder,
        approverType: s.approverType as typeof APPROVER_TYPE[keyof typeof APPROVER_TYPE],
        roleId: s.approverType === APPROVER_TYPE.ROLE ? Number(s.roleId) : null,
        departmentId: s.approverType === APPROVER_TYPE.DEPT_MANAGER ? (s.departmentId === '' ? 0 : Number(s.departmentId)) : null,
        userId: s.approverType === APPROVER_TYPE.USER ? Number(s.userId) : null,
      })),
    }
    const done = () => { if (submission.finish()) { setFormOpen(false); toast.success('已保存') } }
    const fail = (e: Error) => { if (submission.finish()) toast.error(e.message) }
    if (editing) updateFlow({ id: editing.id, data: payload }, { onSuccess: done, onError: fail })
    else createFlow(payload, { onSuccess: done, onError: fail })
  }

  const columns: TableColumn<ApprovalFlow>[] = [
    {
      key: 'bizType',
      title: '业务类型',
      width: 130,
      render: (v) => BIZ_LABEL[v as string] ?? v,
    },
    { key: 'name', title: '流程名称', width: 180 },
    {
      key: 'minAmount',
      title: '适用金额',
      width: 150,
      align: 'right',
      render: (_, row) => <span className="tabular-nums">{`¥${row.minAmount} ~ ${row.maxAmount == null ? '不限' : `¥${row.maxAmount}`}`}</span>,
    },
    {
      key: 'stepCount',
      title: '审批级数',
      width: 90,
      align: 'right',
      render: (v) => <span className="tabular-nums">{`${v} 级`}</span>,
    },
    {
      key: 'isActive',
      title: '状态',
      width: 80,
      render: (_, row) => <SoftStatusLabel label={row.isActive ? '启用' : '停用'} tone={row.isActive ? 'success' : 'draft'} />,
    },
    {
      key: 'id',
      title: '操作',
      width: 120,
      render: (_, row) => (
        <TableActionsMenu
          primaryLabel="编辑"
          primaryVariant="outline"
          onPrimaryClick={() => openEdit(row)}
          items={[{ label: '删除', destructive: true, separatorBefore: true, afterMenuClose: true, onClick: () => setDeleteTarget(row) }]}
        />
      ),
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="审批流配置"
        description="按业务类型与金额配置多级审批节点。"
        actions={<Button onClick={openCreate}>新增审批流</Button>}
      />


      {isError ? <QueryErrorState error={error} onRetry={() => void refetch()} /> : <DataTable fluid columnStorageKey="approval-flows" scrollLabel="审批流配置表格" virtualized columns={columns} data={flows} loading={isLoading} isFetching={isFetching} retainFocusedRow={!!(formOpen || deleteTarget)} rowKey="id" />}
      {isSuccess && <ListSummary total={flows.length} unit="个" />}

      <Dialog open={formOpen} onOpenChange={v => { if (!v) draft.requestClose() }}>
        <DialogContent ref={draft.contentRef} onFocusCapture={draft.rememberFocus} className="fc-form-dialog sm:max-w-4xl">
          <DialogHeader description={editing ? <>
                正在编辑：<span className="font-medium text-foreground">{editing.name}</span>
              </> : ("设置业务类型、金额区间与审批节点。")}>
            {/* 编辑态与默认（新增）态一眼可分 */}
            <DialogTitle className="flex flex-wrap items-center gap-2">
              {editing ? '编辑审批流' : '新增审批流'}
              {editing && <EditModeBadge />}
              <UnsavedBadge show={dirty} />
            </DialogTitle>

          </DialogHeader>
          <div className="fc-form-dialog-body">
          <fieldset disabled={draft.locked} className="space-y-4 py-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-4">
              <div className="space-y-2">
                <Label htmlFor={`${inputId}-bizType`}>业务类型</Label>
                <Select value={form.bizType} onValueChange={value => setForm({ ...form, bizType: value })} disabled={!!editing || draft.locked}>
                  <SelectTrigger id={`${inputId}-bizType`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{BIZ_TYPES.map(b => <SelectItem key={b.value} value={b.value}>{b.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor={`${inputId}-name`}>流程名称</Label>
                <Input id={`${inputId}-name`} value={form.name} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, name: e.target.value })} placeholder="如：采购单多级审批" />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-4">
              <div className="space-y-2">
                <Label htmlFor={`${inputId}-minAmount`}>适用金额下限（含）</Label>
                <Input id={`${inputId}-minAmount`} type="number" min={0} value={form.minAmount} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, minAmount: e.target.value })} placeholder="0" />
              </div>
              <div className="space-y-2">
                <Label htmlFor={`${inputId}-maxAmount`}>适用金额上限（含，留空=不限）</Label>
                <Input id={`${inputId}-maxAmount`} type="number" min={0} value={form.maxAmount} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, maxAmount: e.target.value })} placeholder="不限" />
              </div>
            </div>

            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium leading-none">审批节点（按顺序逐级审批）</span>
                <Button type="button" size="sm" variant="outline" onClick={addStep}><Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden />添加节点</Button>
              </div>
              {form.steps.map((s, i) => (
                <div key={i} className="fc-approval-step space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold">第 {s.stepOrder} 级</h3>
                    {form.steps.length > 1 && (
                      <div className="flex items-center gap-1">
                        <Button type="button" size="sm" variant="ghost" className="h-7 px-1.5" aria-label={`上移第 ${s.stepOrder} 级`} title="上移节点" disabled={i === 0} onClick={() => moveStep(i, -1)}>
                          <ArrowUp className="h-3.5 w-3.5" aria-hidden />
                        </Button>
                        <Button type="button" size="sm" variant="ghost" className="h-7 px-1.5" aria-label={`下移第 ${s.stepOrder} 级`} title="下移节点" disabled={i === form.steps.length - 1} onClick={() => moveStep(i, 1)}>
                          <ArrowDown className="h-3.5 w-3.5" aria-hidden />
                        </Button>
                        <Button type="button" size="sm" variant="ghost" className="h-7 text-destructive-ink hover:text-destructive-ink" onClick={() => removeStep(i)}>移除</Button>
                      </div>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-4">
                    <div className="space-y-1">
                      <Label htmlFor={`${inputId}-step-${i}-approverType`}>第 {s.stepOrder} 级审批人类型</Label>
                      <Select value={String(s.approverType)} onValueChange={value => setStep(i, { approverType: Number(value) })} disabled={draft.locked}>
                        <SelectTrigger id={`${inputId}-step-${i}-approverType`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={String(APPROVER_TYPE.ROLE)}>指定角色</SelectItem>
                          <SelectItem value={String(APPROVER_TYPE.DEPT_MANAGER)}>部门负责人</SelectItem>
                          <SelectItem value={String(APPROVER_TYPE.USER)}>指定用户</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    {s.approverType === APPROVER_TYPE.ROLE && (
                      <div className="space-y-1">
                        <Label htmlFor={`${inputId}-step-${i}-roleId`}>第 {s.stepOrder} 级角色</Label>
                        <Select value={s.roleId || NO_CHOICE} onValueChange={value => setStep(i, { roleId: value === NO_CHOICE ? '' : value })} disabled={draft.locked}>
                          <SelectTrigger id={`${inputId}-step-${i}-roleId`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NO_CHOICE}>选择角色</SelectItem>
                            {selectableRoles.map(r => <SelectItem key={r.id} value={String(r.id)}>{r.name}</SelectItem>)}
                            {s.roleId && !selectableRoles.some(r => String(r.id) === s.roleId) && <SelectItem value={s.roleId}>当前隐藏角色（保留原设置）</SelectItem>}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                    {s.approverType === APPROVER_TYPE.DEPT_MANAGER && (
                      <div className="space-y-1">
                        <Label htmlFor={`${inputId}-step-${i}-departmentId`}>第 {s.stepOrder} 级部门（留空=申请人所属部门）</Label>
                        <Select value={!s.departmentId || s.departmentId === '0' ? NO_CHOICE : s.departmentId} onValueChange={value => setStep(i, { departmentId: value === NO_CHOICE ? '' : value })} disabled={draft.locked}>
                          <SelectTrigger id={`${inputId}-step-${i}-departmentId`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NO_CHOICE}>申请人所属部门</SelectItem>
                            {departments.map(d => <SelectItem key={d.id} value={String(d.id)}>{d.name}</SelectItem>)}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                    {s.approverType === APPROVER_TYPE.USER && (
                      <div className="space-y-1">
                        <Label htmlFor={`${inputId}-step-${i}-userId`}>第 {s.stepOrder} 级用户</Label>
                        <Select value={s.userId || NO_CHOICE} onValueChange={value => setStep(i, { userId: value === NO_CHOICE ? '' : value })} disabled={draft.locked}>
                          <SelectTrigger id={`${inputId}-step-${i}-userId`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NO_CHOICE}>选择用户</SelectItem>
                            {users.map(u => <SelectItem key={u.id} value={String(u.id)}>{u.realName}</SelectItem>)}
                            {s.userId && !users.some(u => String(u.id) === s.userId) && <SelectItem value={s.userId}>当前不可用用户（保留原设置）</SelectItem>}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {form.steps.length > 0 && (
                <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5">
                  <p className="mb-2 text-xs font-medium text-muted-foreground">审批链预览（共 {form.steps.length} 级）</p>
                  <ol className="flex flex-wrap items-center gap-2 text-xs">
                    {form.steps.map((s, idx) => (
                      <li key={idx} className="flex items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1">
                          <span className="font-semibold text-primary tabular-nums">{s.stepOrder}</span>
                          <span className="font-medium text-foreground">{APPROVER_LABEL[s.approverType]}</span>
                          <span className="text-muted-foreground">· {describeStepTarget(s)}</span>
                        </span>
                        {idx < form.steps.length - 1 && <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                      </li>
                    ))}
                  </ol>
                </div>
              )}
            </div>

            <label className="flex items-center gap-2">
              <input type="checkbox" checked={form.isActive} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, isActive: e.target.checked })} className="accent-primary" />
              <span className="text-sm">启用该流程</span>
            </label>
          </fieldset>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={draft.requestClose} disabled={draft.locked}>取消</Button>
            <Button onClick={handleSave} disabled={draft.locked}>{(creating || updating) ? '保存中…' : (editing ? '保存修改' : '保存')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog {...draft.discardProps} />
      <ConfirmDialog
        open={!!deleteTarget}
        title="确认删除"
        description={`确定删除审批流「${deleteTarget?.name}」吗？已被使用的流程不能删除，只能停用。`}
        variant="destructive"
        confirmText="删除"
        loading={deleting}
        onConfirm={() => {
          if (deleteTarget) deleteFlow(deleteTarget.id, { onSuccess: () => { setDeleteTarget(null); toast.success('已删除') }, onError: (e: Error) => toast.error(e.message) })
        }}
        onCancel={() => { if (!deleting) setDeleteTarget(null) }}
      />
    </div>
  )
}
