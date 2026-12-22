import { QueryFormLayout } from '@/components/shared/QueryFormLayout'
import { useEffect, useState } from 'react'
import { QueryDialog } from '@/components/shared/QueryDialog'
import { PickerField } from '@/components/shared/PickerField'
import { CategoryFinder, ProductFinder } from '@/components/finder'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'

/** 采购计划与补货查询弹窗对外的筛选值 */
export interface ReplenishmentQueryValues {
  productId: number | null
  productCode: string
  productName: string
  warehouseId: number | null
  warehouseName: string
  categoryId: number | null
  categoryName: string
}

const EMPTY: ReplenishmentQueryValues = {
  productId: null,
  productCode: '',
  productName: '',
  warehouseId: null,
  warehouseName: '',
  categoryId: null,
  categoryName: '',
}

interface Props {
  open: boolean
  initial: ReplenishmentQueryValues
  onClose: () => void
  onApply: (values: ReplenishmentQueryValues) => void
}

export default function ReplenishmentQueryDialog({ open, initial, onClose, onApply }: Props) {
  const { can } = usePermission()
  const canFindProduct = can(PERMISSIONS.PRODUCT_VIEW)
  const canFindCategory = can(PERMISSIONS.CATEGORY_VIEW)
  const [draft, setDraft] = useState<ReplenishmentQueryValues>(EMPTY)
  const [productOpen, setProductOpen] = useState(false)
  const [categoryOpen, setCategoryOpen] = useState(false)

  useEffect(() => {
    if (open) setDraft(initial)
    else {
      setProductOpen(false)
      setCategoryOpen(false)
    }
  }, [open, initial])

  return (
    <>
      <QueryDialog
        open={open}
        dialogId="replenishment-query"
        title="查询采购计划与补货"
        width={520}
        onClose={onClose}
        onReset={() => setDraft(EMPTY)}
        onApply={() => onApply(draft)}
      >
        <QueryFormLayout>
          <div className="col-span-2">
            <PickerField
              className="h-9"
              label="商品"
              placeholder="选择商品"
              value={draft.productName ? `${draft.productName}${draft.productCode ? ` (${draft.productCode})` : ''}` : ''}
              onOpen={canFindProduct ? () => setProductOpen(true) : undefined}
              onClear={() => setDraft(d => ({ ...d, productId: null, productCode: '', productName: '' }))}
            />
          </div>

          <label className="flex flex-col gap-1 col-span-2">
            <span className="text-xs font-medium text-muted-foreground">仓库</span>
            <WarehouseSelect
              value={draft.warehouseId}
              onChange={(id, name) => setDraft(d => ({ ...d, warehouseId: id, warehouseName: name }))}
              allowClear
              clearLabel="全部仓库"
              placeholder="全部仓库"
              className="h-9"
            />
          </label>

          <div className="col-span-2">
            <PickerField
              className="h-9"
              label="分类（可选）"
              placeholder="选择分类"
              value={draft.categoryName}
              onOpen={canFindCategory ? () => setCategoryOpen(true) : undefined}
              onClear={() => setDraft(d => ({ ...d, categoryId: null, categoryName: '' }))}
            />
          </div>
        </QueryFormLayout>
      </QueryDialog>

      <ProductFinder
        compact
        context="purchase"
        mode="purchase"
        dialogId="replenishment-query-product-finder"
        open={open && productOpen}
        onClose={() => setProductOpen(false)}
        onConfirm={r => setDraft(d => ({ ...d, productId: r.id, productCode: r.code ?? '', productName: r.name }))}
      />

      <CategoryFinder
        open={open && categoryOpen}
        value={draft.categoryId}
        leafOnly
        onClose={() => setCategoryOpen(false)}
        onConfirm={c => setDraft(d => ({ ...d, categoryId: c.id, categoryName: c.name }))}
      />
    </>
  )
}
