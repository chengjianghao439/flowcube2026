import { QueryFormLayout } from '@/components/shared/QueryFormLayout'
import { useEffect, useId, useMemo, useState } from 'react'
import { QueryDialog } from '@/components/shared/QueryDialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { CategoryFinder, SupplierFinder } from '@/components/finder'
import { PickerField } from '@/components/shared/PickerField'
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

/** 商品查询弹窗对外的筛选值（与 URL 参数一一对应） */
export interface ProductQueryValues {
  keyword: string
  categoryId: number | null
  status: string        // '' 全部 | '1' 启用 | '0' 停用
  supplierId: number | null
  supplierName: string
  minPrice: string
  maxPrice: string
}

const EMPTY: ProductQueryValues = {
  keyword: '', categoryId: null, status: '',
  supplierId: null, supplierName: '',
  minPrice: '', maxPrice: '',
}

interface Props {
  open: boolean
  initial: ProductQueryValues
  onClose: () => void
  onApply: (values: ProductQueryValues) => void
}

export default function ProductQueryDialog({ open, initial, onClose, onApply }: Props) {
  const [draft, setDraft] = useState<ProductQueryValues>(EMPTY)
  const [pickedCategory, setPickedCategory] = useState<{ id: number; name: string } | null>(null)
  const [categoryOpen, setCategoryOpen] = useState(false)
  const [supplierOpen, setSupplierOpen] = useState(false)
  const { data: categoryTree = [] } = useCategoryTree(undefined, open)
  const priceErrorId = useId()
  const minPrice = Number(draft.minPrice)
  const maxPrice = Number(draft.maxPrice)
  const priceInvalid = Boolean(draft.minPrice && draft.maxPrice && Number.isFinite(minPrice) && Number.isFinite(maxPrice) && minPrice > maxPrice)
  const apply = () => { if (!priceInvalid) onApply(draft) }

  useEffect(() => {
    if (open) {
      setDraft(initial)
      setPickedCategory(null)
    } else {
      setCategoryOpen(false)
      setSupplierOpen(false)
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
        dialogId="product-query"
        title="查询商品"
        width={520}
        onClose={onClose}
        onReset={() => { setDraft(EMPTY); setPickedCategory(null) }}
        applyDisabled={priceInvalid}
        onApply={apply}
      >
        <QueryFormLayout>
          <label className="flex flex-col gap-1 col-span-2">
            <span className="text-xs font-medium text-muted-foreground">编码 / 名称 / 条码 / 供应商型号 / 型号 / 颜色</span>
            <Input
              placeholder="请输入关键字…"
              value={draft.keyword}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft(d => ({ ...d, keyword: e.target.value }))}
              onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') apply() }}
              className="h-9"
            />
          </label>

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

          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">状态</span>
            <Select value={draft.status || '__all__'} onValueChange={v => setDraft(d => ({ ...d, status: v === '__all__' ? '' : v }))}>
              <SelectTrigger aria-label="状态" className="h-9"><SelectValue placeholder="全部状态" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">全部状态</SelectItem>
                <SelectItem value="1">启用</SelectItem>
                <SelectItem value="0">停用</SelectItem>
              </SelectContent>
            </Select>
          </label>

          <PickerField className="h-9"
            label="供应商"
            placeholder="选择供应商"
            value={draft.supplierName ? `${draft.supplierName}` : ''}
            onOpen={() => setSupplierOpen(true)}
            onClear={() => setDraft(d => ({ ...d, supplierId: null, supplierName: '' }))}
          />

          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">售价最低（元）</span>
            <Input
              type="number" min="0" step="0.01"
              placeholder="不限"
              aria-invalid={priceInvalid || undefined}
              aria-describedby={priceInvalid ? priceErrorId : undefined}
              value={draft.minPrice}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft(d => ({ ...d, minPrice: e.target.value }))}
              className={priceInvalid ? 'h-9 border-destructive/60' : 'h-9'}
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">售价最高（元）</span>
            <Input
              type="number" min="0" step="0.01"
              placeholder="不限"
              aria-invalid={priceInvalid || undefined}
              aria-describedby={priceInvalid ? priceErrorId : undefined}
              value={draft.maxPrice}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft(d => ({ ...d, maxPrice: e.target.value }))}
              className={priceInvalid ? 'h-9 border-destructive/60' : 'h-9'}
            />
          </label>
          {priceInvalid && <p id={priceErrorId} role="alert" className="col-span-2 text-xs text-destructive-ink">最低售价不能高于最高售价。</p>}
        </QueryFormLayout>
      </QueryDialog>

      <CategoryFinder
        open={open && categoryOpen}
        value={draft.categoryId}
        leafOnly
        onClose={() => setCategoryOpen(false)}
        onConfirm={c => { setDraft(d => ({ ...d, categoryId: c.id })); setPickedCategory(c) }}
      />

      <SupplierFinder
        open={open && supplierOpen}
        onClose={() => setSupplierOpen(false)}
        onConfirm={r => setDraft(d => ({ ...d, supplierId: r.id, supplierName: r.name }))}
      />
    </>
  )
}
