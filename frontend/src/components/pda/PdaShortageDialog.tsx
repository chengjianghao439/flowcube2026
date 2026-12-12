import { qty as formatQty } from '@/lib/format'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

export type ShortageReasonType = 'missing' | 'damaged' | 'not_found'

const REASON_OPTIONS: ReadonlyArray<{ value: ShortageReasonType; label: string }> = [
  { value: 'missing', label: '实物短缺' },
  { value: 'damaged', label: '商品破损' },
  { value: 'not_found', label: '库位无货' },
]

const QUICK_REMARKS = ['货架空位', '外箱破损', '现场缺货'] as const

export function PdaShortageButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="min-h-11 rounded-lg px-2 text-xs font-medium text-warning-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
    >
      报缺/破损
    </button>
  )
}

interface PdaShortageDialogProps {
  idPrefix: string
  orderNo?: string | null
  productName: string
  unit: string
  remaining: number
  reason: ShortageReasonType
  onReasonChange: (next: ShortageReasonType) => void
  remark: string
  onRemarkChange: (next: string) => void
  submitting: boolean
  onDismiss: () => void
  onSubmit: () => void
}

export default function PdaShortageDialog({
  idPrefix,
  orderNo,
  productName,
  unit,
  remaining,
  reason,
  onReasonChange,
  remark,
  onRemarkChange,
  submitting,
  onDismiss,
  onSubmit,
}: PdaShortageDialogProps) {
  return (
    <PdaDialog
      title="上报拣货短缺/破损"
      description="仅登记现场异常供负责人审查，不影响当前订单继续作业；如实物不足请线下联系客服改为部分发货"
      onDismiss={() => { if (!submitting) onDismiss() }}
      footer={
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="pda"
            className="flex-1"
            disabled={submitting}
            onClick={onDismiss}
          >
            取消
          </Button>
          <Button
            size="pda"
            className="flex-1"
            disabled={submitting}
            onClick={onSubmit}
          >
            {submitting ? '上报中…' : '确认上报'}
          </Button>
        </div>
      }
    >
      <div className="space-y-4 text-sm">
        {/* 对象摘要卡：核对订单、商品与当前未拣余量（无需手动估算库存） */}
        <div className="flex items-start justify-between gap-2.5 rounded-xl bg-muted/50 px-3 py-2.5">
          <div className="min-w-0 flex-1 space-y-0.5">
            {orderNo && (
              <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{orderNo}</p>
            )}
            <p className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{productName}</p>
          </div>
          <span className="shrink-0 rounded-lg bg-warning/10 px-2 py-1 text-xs font-semibold tabular-nums text-warning-ink">
            未拣 {formatQty(remaining)} {unit}
          </span>
        </div>

        {/* 异常类型：复用全站统一 PdaSegmentedControl */}
        <div className="space-y-1.5">
          <span className="block text-xs font-semibold text-muted-foreground">异常类型</span>
          <PdaSegmentedControl
            value={reason}
            onChange={onReasonChange}
            disabled={submitting}
            ariaLabel="异常类型"
            options={REASON_OPTIONS}
          />
        </div>

        {/* 现场备注 + 快捷标签 */}
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-remark`} className="text-xs font-semibold text-muted-foreground">
            现场备注（选填）
          </Label>
          <Input
            id={`${idPrefix}-remark`}
            type="text"
            maxLength={200}
            className="h-11 rounded-xl px-3 text-sm"
            placeholder="补充现场情况，便于销售快速处理"
            value={remark}
            onChange={(e) => onRemarkChange(e.target.value)}
            disabled={submitting}
          />
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {QUICK_REMARKS.map((tag) => {
              const selected = remark.trim() === tag
              return (
                <button
                  key={tag}
                  type="button"
                  disabled={submitting}
                  onClick={() => onRemarkChange(selected ? '' : tag)}
                  className={`min-h-11 rounded-lg border px-2.5 text-xs font-medium transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                    selected
                      ? 'border-primary/40 bg-primary/10 text-info-ink'
                      : 'border-border bg-muted/40 text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {tag}
                </button>
              )
            })}
          </div>
        </div>
      </div>
    </PdaDialog>
  )
}
