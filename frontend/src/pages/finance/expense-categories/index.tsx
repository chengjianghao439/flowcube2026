import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useState } from 'react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { activeTone } from '@/lib/statusTone'
import {
  getExpenseCategoriesApi, createExpenseCategoryApi, updateExpenseCategoryApi,
  deleteExpenseCategoryApi, type ExpenseCategory,
} from '@/api/finance'
import type { TableColumn } from '@/types'
import BaseCrudPage from '@/components/shared/BaseCrudPage'

const EMPTY = { name: '', accountCode: '', sortOrder: '0', remark: '', isActive: true }

export default function ExpenseCategoriesPage() {
  const { can } = usePermission()
  const [form, setForm] = useState(EMPTY)

  const columns: TableColumn<ExpenseCategory>[] = [
    { key: 'code', title: '编码', width: 120, render: v => <span className="text-doc-code">{String(v)}</span> },
    { key: 'name', title: '类别名称', width: 180 },
    { key: 'accountCode', title: '对应会计科目', width: 130, render: v => v ? <span className="font-mono text-doc-code-muted">{String(v)}</span> : <span className="text-muted-foreground">默认 6602</span> },
    { key: 'sortOrder', title: '排序', width: 80, align: 'right', render: v => <span className="tabular-nums">{String(v ?? 0)}</span> },
    { key: 'isActive', title: '状态', width: 90, render: (_, row) => {
      const c = row as ExpenseCategory
      return <SoftStatusLabel label={c.isActive ? '启用' : '停用'} tone={activeTone(c.isActive)} />
    }},
    { key: 'remark', title: '备注', expandableText: true, render: v => (v as string) || <span className="text-muted-foreground">—</span> },
  ]

  return (
    <BaseCrudPage<ExpenseCategory>
      title="费用类别"
      description="维护报销时可选的费用类别。"
      notice="报销单填写时可选的费用类别。已被报销单使用的类别不能删除，只能停用。"
      canCreate={can(PERMISSIONS.FINANCE_EXPENSE_CATEGORY_MANAGE)}
      canEdit={can(PERMISSIONS.FINANCE_EXPENSE_CATEGORY_MANAGE)}
      canDelete={can(PERMISSIONS.FINANCE_EXPENSE_CATEGORY_MANAGE)}
      columns={columns}
      queryKey={['expense-categories', 'all']}
      listQuery={() => getExpenseCategoriesApi(false)}
      deleteApi={(id) => deleteExpenseCategoryApi(id)}
      deleteMessage="已被报销单使用的类别不能删除，请改为停用。"
      createLabel="新建类别"
      saveSuccessMessage={(editing) => editing ? '类别已保存' : '类别已创建'}
      onOpen={editing => setForm(editing ? { name: editing.name, accountCode: editing.accountCode ?? '', sortOrder: String(editing.sortOrder), remark: editing.remark ?? '', isActive: editing.isActive } : EMPTY)}
      canSubmit={() => !!form.name.trim()}
      renderForm={(editing) => (
        <>
          <div className="space-y-1">
            <Label htmlFor="expense-category-name">类别名称 *</Label>
            <Input id="expense-category-name" value={form.name} onChange={(e) => setForm(f => ({ ...f, name: e.target.value }))} placeholder="如：差旅费" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="expense-category-acct">对应会计科目编码（选填，默认 6602）</Label>
            <Input id="expense-category-acct" className="font-mono" value={form.accountCode} onChange={(e) => setForm(f => ({ ...f, accountCode: e.target.value }))} placeholder="如：6601 / 660201 / 660202 / 6603" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="expense-category-sort">排序</Label>
            <Input id="expense-category-sort" type="number" className="text-right tabular-nums" value={form.sortOrder} onChange={(e) => setForm(f => ({ ...f, sortOrder: e.target.value }))} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="expense-category-remark">备注</Label>
            <Input id="expense-category-remark" value={form.remark} onChange={(e) => setForm(f => ({ ...f, remark: e.target.value }))} />
          </div>
          {editing && (
            <div className="flex items-center gap-2">
              <input type="checkbox" id="cat-active" className="accent-primary" checked={form.isActive}
                onChange={(e) => setForm(f => ({ ...f, isActive: e.target.checked }))} />
              <Label htmlFor="cat-active" className="cursor-pointer">启用（停用后新报销单不可再选）</Label>
            </div>
          )}
        </>
      )}
      submitForm={(editing) => {
        const payload = {
          name: form.name.trim(),
          accountCode: form.accountCode.trim() || null,
          sortOrder: Number(form.sortOrder) || 0,
          remark: form.remark || undefined,
        }
        return editing
          ? updateExpenseCategoryApi(editing.id, { ...payload, isActive: form.isActive })
          : createExpenseCategoryApi(payload)
      }}
      formTitle={(editing) => editing ? '编辑类别' : '新建类别'}
    />
  )
}
