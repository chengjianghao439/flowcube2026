import { QueryFormLayout } from '@/components/shared/QueryFormLayout'
import { useEffect, useMemo, useState } from 'react'
import { QueryDialog } from '@/components/shared/QueryDialog'
import { Input } from '@/components/ui/input'
import { CategoryFinder } from '@/components/finder'
import { PickerField } from '@/components/shared/PickerField'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { useCategoryTree } from '@/hooks/useCategories'
import type { Category } from '@/types/categories'

function findCategoryName(nodes: Category[], id: number | null): string {
  if (id == null) return ''
  for (const node of nodes) {
    if (node.id === id) return node.name
    if (node.children?.length) {
      const found = findCategoryName(node.children, id)
      if (found) return found
    }
  }
  return ''
}

/** 库存总览查询弹窗对外的筛选值（与 URL 参数一一对应） */
export interface InventoryOverviewQueryValues {
  keyword: string
  categoryId: number | null
  warehouseId: number | null
  warehouseName: string
}

const EMPTY: InventoryOverviewQueryValues = {
  keyword: '', categoryId: null,
  warehouseId: null, warehouseName: '',
}

interface Props {
  open: boolean
  canSelectCategory: boolean
  initial: InventoryOverviewQueryValues
  onClose: () => void
  onApply: (values: InventoryOverviewQueryValues) => void
}

export default function InventoryOverviewQueryDialog({ open, canSelectCategory, initial, onClose, onApply }: Props) {
  const [draft, setDraft] = useState<InventoryOverviewQueryValues>(EMPTY)
  const [pickedCategory, setPickedCategory] = useState<{ id: number; name: string } | null>(null)
  const [categoryOpen, setCategoryOpen] = useState(false)
  const { data: categoryTree = [] } = useCategoryTree(undefined, open && canSelectCategory)

  useEffect(() => {
    if (open) {
      setDraft(initial)
      setPickedCategory(null)
    } else {
      setCategoryOpen(false)
    }
  }, [open, initial])

  const categoryName = useMemo(() => {
    if (draft.categoryId == null) return ''
    if (pickedCategory?.id === draft.categoryId) return pickedCategory.name
    return findCategoryName(categoryTree, draft.categoryId)
  }, [draft.categoryId, pickedCategory, categoryTree])

  return (
    <>
      <QueryDialog
        open={open}
        dialogId="inventory-overview-query"
        title="查询库存总览"
        width={520}
        onClose={onClose}
        onReset={() => { setDraft(EMPTY); setPickedCategory(null) }}
        onApply={() => onApply(draft)}
      >
        <QueryFormLayout>
          <label className="flex flex-col gap-1 col-span-2">
            <span className="text-xs font-medium text-muted-foreground">商品编码 / 名称</span>
            <Input
              placeholder="请输入关键字…"
              value={draft.keyword}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft(d => ({ ...d, keyword: e.target.value }))}
              onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') onApply(draft) }}
              className="h-9"
            />
          </label>

          {open && canSelectCategory && (
            <div className="col-span-2">
              <PickerField
                className="h-9"
                label="分类"
                placeholder="全部分类"
                value={categoryName}
                onOpen={() => setCategoryOpen(true)}
                onClear={() => { setDraft(d => ({ ...d, categoryId: null })); setPickedCategory(null) }}
              />
            </div>
          )}

          <label className="flex flex-col gap-1 col-span-2">
            <span className="text-xs font-medium text-muted-foreground">仓库</span>
            <WarehouseSelect
              aria-label="仓库"
              value={draft.warehouseId}
              onChange={(id, name) => setDraft(d => ({ ...d, warehouseId: id, warehouseName: name }))}
              allowClear
              clearLabel="全部仓库"
              placeholder="全部仓库"
              className="h-9"
            />
          </label>
        </QueryFormLayout>
      </QueryDialog>

      {canSelectCategory && (
        <CategoryFinder
          open={open && categoryOpen}
          value={draft.categoryId}
          leafOnly
          onClose={() => setCategoryOpen(false)}
          onConfirm={c => { setDraft(d => ({ ...d, categoryId: c.id })); setPickedCategory(c) }}
        />
      )}
    </>
  )
}
