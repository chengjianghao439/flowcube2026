import PdaDialog from '@/components/pda/PdaDialog'
import { Button } from '@/components/ui/button'
import { qty as formatQty } from '@/lib/format'
import type { StockInitItem, StockInitScan } from '@/api/stock-init'

interface Props {
  batchNo: string
  item: StockInitItem
  zero: boolean
  reason: string
  labels: StockInitScan[]
  onCancel: () => void
  onConfirm: () => void
}

export default function StockInitSaveReview({ batchNo, item, zero, reason, labels, onCancel, onConfirm }: Props) {
  const voiding = labels.length > 0
  return (
    <PdaDialog
      title={zero ? '核对零实盘' : '核对待作废条码'}
      description={voiding
        ? `保存后将作废 ${labels.length} 个期初条码。已打印的标签请取下，勿再使用。`
        : '保存后本商品整行按零实盘提报，仍需 ERP 审批并由本仓 PDA 落账。'}
      onDismiss={onCancel}
      footer={
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="pda" className="px-3" onClick={onCancel}>返回核对</Button>
          <Button type="button" variant="destructive" size="pda" className="min-w-0 flex-1 px-2" onClick={onConfirm}>
            {voiding ? '确认作废并保存' : '确认零实盘'}
          </Button>
        </div>
      }
    >
      <div className="space-y-2 text-sm [overflow-wrap:anywhere]">
        <p className="font-mono text-xs text-muted-foreground">{batchNo}</p>
        <p className="font-semibold">{item.productCode} · {item.productName}</p>
        {zero && (
          <div className="space-y-1 text-destructive-ink">
            <p>本商品实盘 0 {item.unit}，涉及原箱 {item.bookContainers?.length ?? 0} 箱。</p>
            <p>原因：{reason}</p>
          </div>
        )}
        {voiding && (
          <ul className="divide-y divide-border border-t border-border">
            {labels.map(scan => (
              <li key={scan.id} className="space-y-0.5 py-2">
                <p className="font-mono font-semibold">{scan.barcode}</p>
                <p className="text-xs text-muted-foreground">
                  {scan.locationCode || '未记录库位'} · {formatQty(scan.qty)} {item.unit} · {scan.labelConfirmedAt ? '已复扫' : '未复扫'}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </PdaDialog>
  )
}
