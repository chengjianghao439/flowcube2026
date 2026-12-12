import type { ReactElement, ReactNode } from 'react'
import { Plus } from 'lucide-react'
import PdaCard from '@/components/pda/PdaCard'
import PdaDialog from '@/components/pda/PdaDialog'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { qty as formatQty } from '@/lib/format'
import { pdaQuantityInput } from '@/lib/pdaInput'
import type { ScanCheckItem, SurplusEntry } from '@/types/stockcheck'

export interface StockcheckSurplusInput {
  itemId: number | null
  locationCode: string
  qty: string
  remark: string
}

type Product = Pick<ScanCheckItem, 'id' | 'productCode' | 'productName' | 'unit'>

interface DialogProps {
  items: Product[]
  value: StockcheckSurplusInput
  byLocation: boolean
  allowDecimal: boolean
  maxQty: number
  busy: boolean
  writeBlocked: boolean
  supported: boolean
  error: string | null
  onChange: (patch: Partial<StockcheckSurplusInput>) => void
  onDismiss: () => void
  onSubmit: () => void
}

// 保持受控输入，详情暂时读取失败时由作业页保留尚未提交的原文。
export function StockcheckSurplusDialog({
  items, value, byLocation, allowDecimal, maxQty, busy, writeBlocked, supported, error, onChange, onDismiss, onSubmit,
}: DialogProps) {
  const targetItem = items.find(item => item.id === value.itemId)
  const disabled = busy || writeBlocked
  return (
    <PdaDialog
      title="登记盘盈建标"
      description="现场发现无码多出实物或盘盈余量时，新建待确认条码并打印贴标，复扫确认后随盘点落账生效。"
      onDismiss={onDismiss}
      footer={
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="pda"
            className="flex-1"
            disabled={busy}
            onClick={onDismiss}
          >
            取消
          </Button>
          <Button
            type="button"
            size="pda"
            className="flex-1 font-semibold"
            disabled={disabled || !supported}
            onClick={onSubmit}
          >
            {busy ? '建标中…' : '确认建标'}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 text-xs">
        {byLocation ? (
          <div className="space-y-1.5">
            <label htmlFor="pda-surplus-item" className="block font-semibold text-foreground">盘盈商品</label>
            <select
              id="pda-surplus-item"
              disabled={disabled}
              className="h-11 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground"
              value={value.itemId ?? ''}
              onChange={e => onChange({ itemId: Number(e.target.value) || null })}
            >
              {items.map(it => (
                <option key={it.id} value={it.id}>
                  {it.productCode} · {it.productName}（{it.unit}）
                </option>
              ))}
            </select>
          </div>
        ) : targetItem && (
          <div className="rounded-xl border border-border bg-muted/40 px-3 py-2 space-y-0.5">
            <p className="font-mono font-semibold text-foreground">{targetItem.productCode}</p>
            <p className="text-foreground">{targetItem.productName}</p>
          </div>
        )}

        <div className="space-y-1.5">
          <label htmlFor="pda-surplus-loc" className="block font-semibold text-foreground">所在库位码</label>
          <Input
            id="pda-surplus-loc"
            value={value.locationCode}
            disabled={byLocation || disabled}
            placeholder="请输入或扫描库位码（如 A01-01）"
            data-scanner-manual="true"
            className="h-11 bg-background font-mono text-sm"
            onChange={e => onChange({ locationCode: e.target.value })}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="pda-surplus-qty" className="block font-semibold text-foreground">
            盘盈数量{targetItem?.unit ? `（${targetItem.unit}）` : ''}
          </label>
          <Input
            id="pda-surplus-qty"
            disabled={disabled}
            quantity
            {...pdaQuantityInput(allowDecimal)}
            min={allowDecimal ? 0.01 : 1}
            max={maxQty}
            placeholder="请输入盘盈数量"
            className="min-h-11 bg-background text-right font-mono text-base font-bold tabular-nums"
            value={value.qty}
            onChange={e => onChange({ qty: e.target.value })}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="pda-surplus-remark" className="block font-semibold text-foreground">备注（可选）</label>
          <Input
            id="pda-surplus-remark"
            maxLength={300}
            disabled={disabled}
            value={value.remark}
            placeholder="例如：货架深处无标散件"
            data-scanner-manual="true"
            className="h-11 bg-background text-xs"
            onChange={e => onChange({ remark: e.target.value })}
          />
        </div>

        {error && (
          <p role="alert" className="text-xs font-medium text-destructive-ink">{error}</p>
        )}
      </div>
    </PdaDialog>
  )
}

export function StockcheckSurplusButton({ byLocation, disabled, onClick }: {
  byLocation: boolean
  disabled: boolean
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className={byLocation ? 'min-h-11' : 'min-h-11 h-auto w-full whitespace-normal'}
      disabled={disabled}
      onClick={onClick}
    >
      <Plus className={byLocation ? 'mr-1 h-3.5 w-3.5' : 'mr-1.5 h-3.5 w-3.5'} aria-hidden="true" />
      登记盘盈建标
    </Button>
  )
}

type CardProps = { printButton: ReactElement | null } & (
  | { mode: 'item'; entries: SurplusEntry[]; total: number; unit: string }
  | {
      mode: 'location'
      entries: (SurplusEntry & Pick<Product, 'productName' | 'unit'>)[]
      hasRecentReceipt: boolean
      registerButton: ReactElement | null
      upgradeNotice: ReactNode
    }
)

function SurplusRow({ entry, children }: { entry: SurplusEntry; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-2.5 py-2 text-xs">
      <div className="min-w-0">
        <p className="font-mono font-semibold text-foreground">{entry.barcode}</p>
        <p className="text-muted-foreground tabular-nums">{children}</p>
      </div>
      <SoftStatusLabel label={entry.labelConfirmedAt ? '已复扫' : '待复扫确认'} tone={entry.labelConfirmedAt ? 'success' : 'warning'} />
    </div>
  )
}

export function StockcheckSurplusCard(props: CardProps) {
  const count = props.entries.length
  const showRegister = props.mode === 'location' && props.registerButton !== null
  // 回执可能早于明细，即便当前无打印权限也不应提示尚未登记。
  const waitingForDetails = props.mode === 'location' && !count && props.hasRecentReceipt
  if (!showRegister && !count && !props.printButton) return null
  return (
    <PdaCard padding="sm" className="space-y-2.5">
      {(showRegister || count > 0) && (
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-semibold text-foreground tabular-nums">
            {props.mode === 'item' ? '已登记盘盈建标' : '本库位盘盈建标'}{!waitingForDetails && `（${count}）`}
          </p>
          {props.mode === 'location' ? props.registerButton : (
            <span className="text-xs font-medium text-success-ink tabular-nums">+{formatQty(props.total)} {props.unit}</span>
          )}
        </div>
      )}
      {props.mode === 'location' && props.upgradeNotice}
      {props.printButton}
      {count > 0 && (
        <div className="space-y-1.5">
          {props.mode === 'item'
            ? props.entries.map(s => <SurplusRow key={s.id} entry={s}>{formatQty(s.qty)} {props.unit} · 库位 {s.locationCode}</SurplusRow>)
            : props.entries.map(s => <SurplusRow key={s.id} entry={s}>{s.productName} · {formatQty(s.qty)} {s.unit}</SurplusRow>)}
        </div>
      )}
      {showRegister && !count && !waitingForDetails && (
        <p className="text-xs text-muted-foreground">若本库位发现无条码或超出账面的实物，可点击上方登记盘盈建标，打印贴标后再用下方扫码框复扫确认。</p>
      )}
    </PdaCard>
  )
}
