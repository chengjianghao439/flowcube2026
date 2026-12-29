import type { CancelReturnContainer } from '@/api/warehouse-tasks'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'

type ReturnContainer = Pick<CancelReturnContainer,
  'barcode' | 'suggestedLocationCode' | 'productCode' | 'productName' | 'qty' | 'unit'
  | 'quantitySource' | 'taskReturnQty' | 'remainingQty'
>

export function PdaReturnQuantity({ container }: { container: ReturnContainer }) {
  const { qty, unit, quantitySource, taskReturnQty, remainingQty } = container
  const suffix = unit?.trim() || '（单位待核对）'
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-xs tabular-nums [overflow-wrap:anywhere]">
      {quantitySource === 'active_pick' ? (
        <>
          <span className="font-bold text-info-ink">本任务应归还 {taskReturnQty ?? '待核对'} {suffix}</span>
          <span className="text-muted-foreground">条码账面 {remainingQty ?? qty} {suffix}</span>
        </>
      ) : (
        <span className="font-bold text-info-ink">应归还 {qty} {suffix}</span>
      )}
    </div>
  )
}

export default function PdaReturnContainerInfo({ container }: { container: ReturnContainer }) {
  const { barcode, productCode, productName, suggestedLocationCode } = container
  return (
    <div className="min-w-0 space-y-1.5 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-sm font-bold text-foreground">{barcode}</span>
        <span className="rounded-label bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
          {suggestedLocationCode ? `原库位 ${suggestedLocationCode}` : '原库位缺失'}
        </span>
      </div>
      {productCode?.trim() ? (
        <PdaProductIdentity code={productCode} name={productName} view="detail" />
      ) : (
        <p className="text-sm font-medium">{productName || '商品待核对'}</p>
      )}
      <PdaReturnQuantity container={container} />
    </div>
  )
}
