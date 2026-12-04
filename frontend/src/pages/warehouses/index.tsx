import { useState } from 'react'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { activeTone } from '@/lib/statusTone'
import { getWarehousesApi, createWarehouseApi, updateWarehouseApi, deleteWarehouseApi } from '@/api/warehouses'
import { KeywordQueryChips, KeywordQueryDialog } from '@/components/shared/KeywordQueryDialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { WAREHOUSE_TYPES, type Warehouse } from '@/types/warehouses'
import type { TableColumn } from '@/types'
import BaseCrudPage from '@/components/shared/BaseCrudPage'

const defaultForm = {
  name: '', type: 1,
  manager: '', phone: '', address: '', remark: '', isActive: true,
}

export default function WarehousesPage() {
  // 2026-09-17 验收修复（G-10）：只读角色不显示"新增仓库"
  const { can } = usePermission()
  const [keyword, setKeyword] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const page = 1
  const [form, setForm] = useState(defaultForm)

  function set(field: string, value: string | number | boolean) {
    setForm((f) => ({ ...f, [field]: value }))
  }

  // 打开弹窗时回填表单（新建=默认值，编辑=行数据）
  function handleOpen(editing: Warehouse | null) {
    if (editing) {
      setForm({
        name: editing.name,
        type: editing.type,
        manager: editing.manager ?? '',
        phone: editing.phone ?? '',
        address: editing.address ?? '',
        remark: editing.remark ?? '',
        isActive: editing.isActive,
      })
    } else {
      setForm(defaultForm)
    }
  }

  const columns: TableColumn<Warehouse>[] = [
    { key: 'code', title: '仓库编码', width: 120 },
    { key: 'name', title: '仓库名称', width: 180 },
    {
      key: 'typeName', title: '类型', width: 90,
      render: (_, row) => (
        <SoftStatusLabel label={row.typeName} tone="info" />
      ),
    },
    { key: 'manager', title: '负责人', width: 100, render: (v) => (v as string) || <span className="text-muted-foreground">—</span> },
    { key: 'phone', title: '联系电话', width: 130, render: (v) => (v as string) || <span className="text-muted-foreground">—</span> },
    { key: 'address', title: '地址', render: (v) => (v as string) || <span className="text-muted-foreground">—</span> },
    {
      key: 'isActive', title: '状态', width: 80,
      render: (_, row) => (
        <SoftStatusLabel label={row.isActive ? '启用' : '停用'} tone={activeTone(row.isActive)} />
      ),
    },
  ]

  return (
    <BaseCrudPage<Warehouse>
      title="仓库管理"
      description="维护仓库资料与启用状态。"
      canEdit={can(PERMISSIONS.WAREHOUSE_UPDATE)}
      canDelete={can(PERMISSIONS.WAREHOUSE_DELETE)}
      columns={columns}
      queryKey={['warehouses', { page, pageSize: 20, keyword }]}
      listQuery={() => getWarehousesApi({ page, pageSize: 20, keyword })}
      recordUnit="个"
      deleteApi={(id) => deleteWarehouseApi(id, { skipGlobalError: true })}
      deleteMessage="仓库被库位、库存、任务或业务单据引用后不能删除；如需停用，请编辑并取消启用。"
      createLabel="新增仓库"
      canCreate={can(PERMISSIONS.WAREHOUSE_CREATE)}
      saveSuccessMessage={(editing) => editing ? '仓库已保存' : '仓库已创建'}
      formWidthClass="sm:max-w-2xl"
      canSubmit={() => !!form.name}
      onOpen={handleOpen}
      headerActions={<Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>}
      renderToolbar={
        <>
          <KeywordQueryChips keyword={keyword} onClear={() => setKeyword('')} />
          <KeywordQueryDialog open={queryOpen} dialogId="warehouses-query" title="查询仓库"
            label="仓库编码或名称" placeholder="搜索编码或名称" initial={keyword}
            onClose={() => setQueryOpen(false)} onApply={setKeyword} />
        </>
      }
      renderForm={(editing) => {
        const isEdit = !!editing
        return (
          <div className="space-y-4">
            <div className={`grid grid-cols-1 gap-4 ${isEdit ? 'sm:grid-cols-2' : ''}`}>
              {isEdit && (
                <div className="space-y-2">
                  <Label htmlFor="warehouse-code">仓库编码</Label>
                  <Input id="warehouse-code" value={editing.code} disabled className="bg-muted/50 font-mono text-sm" />
                </div>
              )}
              <div className="space-y-2">
                <Label htmlFor="warehouse-name">仓库名称 *</Label>
                <Input id="warehouse-name" value={form.name} onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('name', e.target.value)}
                  placeholder="仓库名称" />
              </div>
            </div>

            <div className="space-y-2">
              <Label id="warehouse-type-label">仓库类型 *</Label>
              <div role="radiogroup" aria-labelledby="warehouse-type-label" className="flex flex-wrap gap-4">
                {WAREHOUSE_TYPES.map((t) => (
                  <label key={t.value} className="flex items-center gap-2 cursor-pointer">
                    <input type="radio" name="type" value={t.value}
                      checked={form.type === t.value}
                      onChange={() => set('type', t.value)}
                      className="size-4 cursor-pointer accent-primary" />
                    <span className="text-sm">{t.label}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="warehouse-manager">负责人</Label>
                <Input id="warehouse-manager" value={form.manager} onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('manager', e.target.value)}
                  placeholder="负责人姓名" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="warehouse-phone">联系电话</Label>
                <Input id="warehouse-phone" inputMode="tel" value={form.phone} onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('phone', e.target.value)}
                  placeholder="联系电话" />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="warehouse-address">仓库地址</Label>
              <Input id="warehouse-address" value={form.address} onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('address', e.target.value)}
                placeholder="详细地址" />
            </div>

            <div className="space-y-2">
              <Label htmlFor="warehouse-remark">备注</Label>
              <Input id="warehouse-remark" value={form.remark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('remark', e.target.value)}
                placeholder="备注信息" />
            </div>

            {isEdit && (
              <div className="flex items-center gap-2">
                <input type="checkbox" id="wh-active" checked={form.isActive}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('isActive', e.target.checked)}
                  className="size-4 cursor-pointer accent-primary" />
                <Label htmlFor="wh-active" className="cursor-pointer">启用仓库</Label>
              </div>
            )}
          </div>
        )
      }}
      submitForm={(editing) => {
        const payload = {
          name: form.name, type: form.type,
          manager: form.manager || undefined,
          phone: form.phone || undefined,
          address: form.address || undefined,
          remark: form.remark || undefined,
        }
        return editing
          ? updateWarehouseApi(editing.id, { ...payload, isActive: form.isActive })
          : createWarehouseApi(payload)
      }}
    />
  )
}
