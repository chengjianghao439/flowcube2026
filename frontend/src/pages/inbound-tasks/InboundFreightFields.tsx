import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

import type { InboundFreightType } from './inboundFreight'

export function InboundFreightFields({ prefix, freightType, freightAmount, onTypeChange, onAmountChange, amountError, disabled = false }: {
  prefix: string; freightType: InboundFreightType; freightAmount: string; onTypeChange: (value: InboundFreightType) => void; onAmountChange: (value: string) => void; disabled?: boolean; amountError?: string | null
}) {
  const errorId = `${prefix}-freight-amount-error`
  return <>
    <div className="space-y-1.5">
      <Label htmlFor={`${prefix}-freight-type`} className="text-sm font-medium">运费方式</Label>
      <Select value={freightType == null ? '__none__' : String(freightType)} onValueChange={value => onTypeChange(value === '__none__' ? null : Number(value) as 1 | 2 | 3)} disabled={disabled}>
        <SelectTrigger id={`${prefix}-freight-type`} className="h-9 w-full"><SelectValue placeholder="请选择" /></SelectTrigger>
        <SelectContent><SelectItem value="__none__">请选择</SelectItem><SelectItem value="1">寄付</SelectItem><SelectItem value="2">到付</SelectItem><SelectItem value="3">第三方付</SelectItem></SelectContent>
      </Select>
    </div>
    <div data-entry-field="freight" className="space-y-1.5">
      <Label htmlFor={`${prefix}-freight-amount`} className="text-sm font-medium">运费金额</Label>
      <Input id={`${prefix}-freight-amount`} className="h-9 tabular-nums" aria-invalid={!!amountError} aria-describedby={amountError ? errorId : undefined} inputMode="decimal" value={freightAmount} onChange={event => onAmountChange(event.target.value)} disabled={disabled} placeholder="选填" />
      <OrderFieldError id={errorId}>{amountError}</OrderFieldError>
    </div>
  </>
}
