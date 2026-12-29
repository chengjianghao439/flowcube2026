import type { KitReadOwner } from '@/api/kits'
import type { CustomerAddressGuard } from '@/hooks/useCustomerAddresses'
import { SectionVisibilityContext, useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { ShippingProductField } from '@/components/shared/ShippingProductField'
import type { CarrierOption } from '@/types/carriers'
import { useId, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Input }  from '@/components/ui/input'
import { MapPin, MessageSquareText, UserRound } from 'lucide-react'
import { Label }  from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { toast } from '@/lib/toast'
import { PickerField } from '@/components/shared/PickerField'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { SectionCard } from '@/components/shared/SectionCard'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { DatePicker } from '@/components/shared/DatePicker'
import { LimitedInput } from '@/components/shared/LimitedInput'
import { LimitedTextarea } from '@/components/shared/LimitedTextarea'
import AddressBookDialog from '@/pages/sale/components/AddressBookDialog'
import { cn } from '@/lib/utils'

export function SaleOrderHeaderFields({
  readOwner, interactionGuard, warehouseReadOnly = false, customerId, customerName, customerError, setCustomerFinderOpen,
  warehouseId, warehouseName, setWarehouseId, setWarehouseName, warehouseError, setWarehouseError,
  carrierId, setCarrierId, carrierOptions, carrierLoading, carrierError, retryCarriers,
  shippingProduct, setShippingProduct, shippingProductDisabled = false,
  freightType, setFreightType,
  receiverName, setReceiverName,
  receiverPhone, setReceiverPhone,
  receiverAddress, setReceiverAddress,
  remark, setRemark, isUrgent = false, setIsUrgent, shipDate = '', setShipDate, headerReadOnly = false, identityReadOnly = false, compact = false, phoneError,
}: {
  readOwner?: KitReadOwner
  warehouseReadOnly?: boolean
  /** 仅R9传入：门户浮层和所有选择回调复核当前读取代次/未决保存。 */
  interactionGuard?: CustomerAddressGuard
  customerId: string
  customerName: string; customerError: boolean; setCustomerFinderOpen: (v: boolean) => void
  warehouseName?: string
  warehouseId: string; setWarehouseId: (v: string) => void; setWarehouseName: (v: string) => void
  warehouseError: boolean; setWarehouseError: (v: boolean) => void
  carrierId: string; setCarrierId: (v: string) => void; carrierOptions: CarrierOption[]
  carrierLoading?: boolean; carrierError?: boolean; retryCarriers?: () => void
  shippingProduct: string; setShippingProduct: (v: string) => void; shippingProductDisabled?: boolean
  freightType: string; setFreightType: (v: string) => void
  receiverName: string; setReceiverName: (v: string) => void
  receiverPhone: string; setReceiverPhone: (v: string) => void
  receiverAddress: string; setReceiverAddress: (v: string) => void
  remark: string; setRemark: (v: string) => void
  isUrgent?: boolean; setIsUrgent?: (v: boolean) => void
  shipDate?: string; setShipDate?: (v: string) => void
  /** 执行期改单只修改商品明细：表头字段全部只读 */
  headerReadOnly?: boolean
  /** 未发送库房的占库期改单：仅锁定客户与默认出库仓库，放开发货日期、承运商、收货信息、加急与备注 */
  identityReadOnly?: boolean
  /** 销售开单样板局部密度，不改变其他单据表头。 */
  compact?: boolean
  phoneError?: string
}) {
  const fieldId = useId()
  const lockIdentity = headerReadOnly || identityReadOnly
  const selectedCarrier = carrierOptions.find(c => String(c.id) === carrierId)
  const carrierPrompt = carrierLoading ? '正在加载承运商…' : carrierError ? '承运商加载失败'
    : carrierOptions.length ? '请选择承运商' : '暂无承运商'
  const navigate = useNavigate()
  const sectionActive = useSectionActive()
  const currentInteraction = useRef({ interactionGuard, headerReadOnly, sectionActive })
  currentInteraction.current = { interactionGuard, headerReadOnly, sectionActive }
  const mayInteract = () => !currentInteraction.current.interactionGuard || (!currentInteraction.current.headerReadOnly && currentInteraction.current.sectionActive && currentInteraction.current.interactionGuard.isCurrent())
  const apply = (change: () => void) => { if (mayInteract()) change() }
  const [shippingOpen, setShippingOpen] = useState(false)
  const canFoldShipping = compact && !headerReadOnly && !receiverName && !receiverPhone && !receiverAddress && !remark && !phoneError
  const [addrOpen, setAddrOpen] = useState(false)
  const openAddrBook = () => {
    if (!mayInteract()) return
    if (!customerId) { toast.warning('请先选择客户'); return }
    setAddrOpen(true)
  }
  return (
    <SectionVisibilityContext.Provider value={sectionActive && mayInteract()}>
    <SectionCard
      title="订单信息"
      compact
      actions={setIsUrgent ? (
        <label htmlFor={`${fieldId}-urgent`} className="inline-flex cursor-pointer items-center gap-2 select-none">
          <Switch
            id={`${fieldId}-urgent`}
            checked={isUrgent}
            disabled={headerReadOnly}
            onCheckedChange={checked => apply(() => setIsUrgent(checked))}
          />
          <span className={cn('text-xs font-medium', isUrgent ? 'text-destructive-ink' : 'text-muted-foreground')}>
            {isUrgent ? '加急订单' : '设为加急'}
          </span>
        </label>
      ) : undefined}
      contentClassName={cn('@container px-4 py-3', compact && '[&_input]:h-9 [&_button[id]]:min-h-9 [&_button[id]]:py-1.5 [&_label]:font-medium [&_label]:text-foreground')}
    >
      {!compact && <div className="mb-3 flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <UserRound className="h-3.5 w-3.5 text-primary" />客户与履约
      </div>}
      <div className="grid grid-cols-1 gap-3 @min-[36rem]:grid-cols-3 @min-[58rem]:grid-cols-5">
        <div data-entry-field="party" className="space-y-1.5 [&_label]:text-xs [&_label]:text-muted-foreground">
          <Label htmlFor={`${fieldId}-customer`}>客户 *</Label>
          <PickerField id={`${fieldId}-customer`} value={customerName} placeholder="点击选择客户…" onOpen={() => { if (!lockIdentity) apply(() => setCustomerFinderOpen(true)) }} onDoubleClick={() => { if (!lockIdentity) apply(() => { setCustomerFinderOpen(false); navigate('/customers') }) }} disabled={lockIdentity}
            aria-invalid={customerError} aria-describedby={customerError ? `${fieldId}-customer-error` : undefined} className={cn('h-9', customerError && 'border-destructive/60 bg-destructive/5')} />
          <OrderFieldError id={`${fieldId}-customer-error`}>{customerError && '请选择客户'}</OrderFieldError>
        </div>
        <div data-entry-field="warehouse" className="space-y-1.5 [&_label]:text-xs [&_label]:text-muted-foreground">
          <Label htmlFor={`${fieldId}-warehouse`}>出库仓库 *</Label>
          {warehouseReadOnly ? <p className="py-2 text-sm">{warehouseName || warehouseId}</p> : <WarehouseSelect
            id={`${fieldId}-warehouse`}
            readOwner={readOwner}
            showReadStatus
            value={warehouseId ? +warehouseId : null}
            onChange={(id, name) => { if (!lockIdentity) apply(() => { setWarehouseId(id ? String(id) : ''); setWarehouseName(name); setWarehouseError(false) }) }}
            placeholder="选择仓库"
            disabled={lockIdentity}
            aria-invalid={warehouseError}
            aria-describedby={warehouseError ? `${fieldId}-warehouse-error` : undefined}
            className={cn('h-9', warehouseError && 'border-destructive/60 bg-destructive/5')}
          />}
          <OrderFieldError id={`${fieldId}-warehouse-error`}>{warehouseError && '请选择仓库'}</OrderFieldError>
        </div>
        <div className="space-y-1.5 [&_label]:text-xs [&_label]:text-muted-foreground">
          <Label htmlFor={`${fieldId}-ship-date`}>发货日期</Label>
          <DatePicker
            id={`${fieldId}-ship-date`}
            value={shipDate}
            onChange={v => apply(() => setShipDate?.(v))}
            placeholder="选择发货日期"
            disabled={headerReadOnly || !setShipDate}
            className="h-9"
          />
        </div>
        <div className="space-y-1.5 [&_label]:text-xs [&_label]:text-muted-foreground">
          <Label htmlFor={`${fieldId}-carrier`}>承运商</Label>
          <Select value={carrierId || '__none__'} onValueChange={v => apply(() => { setCarrierId(v === '__none__' ? '' : v); setShippingProduct('') })} disabled={headerReadOnly || (!carrierOptions.length && (carrierLoading || carrierError))}>
            <SelectTrigger id={`${fieldId}-carrier`} className="h-9 w-full">
              <SelectValue placeholder={carrierPrompt} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__none__">{carrierPrompt}</SelectItem>
              {carrierOptions.map(c => (
                <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {carrierError && !headerReadOnly && retryCarriers && (
            <button type="button" aria-label="重试加载承运商" className="rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => apply(retryCarriers)}>重试</button>
          )}
        </div>
        <div className="space-y-1.5 [&_label]:text-xs [&_label]:text-muted-foreground">
          <Label htmlFor={`${fieldId}-freight`}>运费方式</Label>
          <Select value={freightType || '__none__'} onValueChange={v => apply(() => setFreightType(v === '__none__' ? '' : v))} disabled={headerReadOnly}>
            <SelectTrigger id={`${fieldId}-freight`} className="h-9 w-full">
              <SelectValue placeholder="请选择" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__none__">请选择</SelectItem>
              <SelectItem value="1">寄付</SelectItem>
              <SelectItem value="2">到付</SelectItem>
              <SelectItem value="3">第三方付</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      {['sf', 'deppon'].includes(selectedCarrier?.platformCode || '') && <div className="mt-3 max-w-sm space-y-1.5">
        <Label htmlFor={`${fieldId}-shipping-product`}>本单发货产品</Label>
        <ShippingProductField id={`${fieldId}-shipping-product`} platform={selectedCarrier?.platformCode} value={shippingProduct} onChange={value => apply(() => setShippingProduct(value))} defaultCode={selectedCarrier?.shippingProduct} disabled={shippingProductDisabled} />
        {!compact && <p className="text-xs text-muted-foreground">{shippingProductDisabled ? '执行期改单只修改商品明细；寄件资料在提交平台前可从运单详情补充。' : '通常沿用默认产品，航空等特殊发货按合同指定。件数由打包结果自动填写。'}</p>}
      </div>}
      <div className={cn('border-t border-border', compact ? 'my-3' : 'my-4')} />
      <div className="mb-2 flex items-center justify-between gap-3">
        {canFoldShipping ? (
          <button type="button" aria-controls={`${fieldId}-shipping`} aria-expanded={shippingOpen}
            className="rounded-sm text-xs font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setShippingOpen(open => !open)}>
            {shippingOpen ? '收起收货信息与备注' : '填写收货信息与备注'}
          </button>
        ) : (
          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">{!compact && <MapPin className="h-3.5 w-3.5 text-primary" />}收货信息</div>
        )}
        {!headerReadOnly && <button type="button" onClick={openAddrBook} className="rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">从地址簿选择</button>}
      </div>
      <div
        id={`${fieldId}-shipping`}
        hidden={canFoldShipping && !shippingOpen}
        onFocusCapture={compact && !headerReadOnly ? () => setShippingOpen(true) : undefined}
        className="grid grid-cols-1 gap-3 md:grid-cols-12"
      >
        <div className="space-y-1.5 [&_label]:text-xs [&_label]:text-muted-foreground md:col-span-2">
          <Label htmlFor={`${fieldId}-receiver`}>收货人</Label>
          <LimitedInput id={`${fieldId}-receiver`} maxLength={30} value={receiverName} onChange={(e: React.ChangeEvent<HTMLInputElement>) => apply(() => setReceiverName(e.target.value))} placeholder="请输入收货人或部门" disabled={headerReadOnly} className="h-9" />
        </div>
        <div className="space-y-1.5 [&_label]:text-xs [&_label]:text-muted-foreground md:col-span-2">
          <Label htmlFor={`${fieldId}-phone`}>联系电话</Label>
          <LimitedInput id={`${fieldId}-phone`} data-entry-field="phone" aria-label="联系电话"
            aria-invalid={!!phoneError} aria-describedby={phoneError ? `${fieldId}-phone-error` : undefined}
            maxLength={30} value={receiverPhone} onChange={(e: React.ChangeEvent<HTMLInputElement>) => apply(() => setReceiverPhone(e.target.value))} placeholder="手机、座机或国际号码" inputMode="tel" disabled={headerReadOnly} className="h-9" />
          <OrderFieldError id={`${fieldId}-phone-error`}>{phoneError}</OrderFieldError>
        </div>
        <div className="space-y-1.5 [&_label]:text-xs [&_label]:text-muted-foreground md:col-span-5">
          <Label htmlFor={`${fieldId}-address`} className="inline-flex items-center gap-1.5"><MapPin aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />收货地址</Label>
          <LimitedTextarea autoGrow id={`${fieldId}-address`} maxLength={200} value={receiverAddress} onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => apply(() => setReceiverAddress(e.target.value))} placeholder="请输入详细收货地址" rows={1} disabled={headerReadOnly} className="h-9 min-h-0 py-1.5" singleLine />
        </div>
        <div className="space-y-1.5 [&_label]:text-xs [&_label]:text-muted-foreground md:col-span-3">
          <Label htmlFor={`${fieldId}-remark`} className="inline-flex items-center gap-1.5"><MessageSquareText aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />备注</Label>
          <Input id={`${fieldId}-remark`} maxLength={50} value={remark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => apply(() => setRemark(e.target.value))} placeholder="选填" disabled={headerReadOnly} className="h-9" />
        </div>
      </div>
      {customerId && (
        <AddressBookDialog
          readOwner={readOwner}
          readGuard={interactionGuard}
          open={addrOpen}
          onOpenChange={setAddrOpen}
          customerId={+customerId}
          customerName={customerName}
          onSelect={a => {
            if (!mayInteract()) return
            setReceiverName(a.receiverName ?? '')
            setReceiverPhone(a.receiverPhone ?? '')
            setReceiverAddress(a.receiverAddress)
          }}
        />
      )}
    </SectionCard>
    </SectionVisibilityContext.Provider>
  )
}
