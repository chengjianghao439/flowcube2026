import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Truck } from 'lucide-react'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { DatePicker } from '@/components/shared/DatePicker'
import { formatDisplayDate } from '@/lib/dateTime'
import { getCarriersActiveApi } from '@/api/carriers'
import type { SaleOrder } from '@/types/sale'
import type { UpdateSaleDeliveryInfoParams } from '@/api/sale'

interface DeliveryInfoDialogProps {
  open: boolean
  order: SaleOrder
  loading: boolean
  onClose: () => void
  onConfirm: (payload: UpdateSaleDeliveryInfoParams) => void
}

const NONE_VALUE = '__none__'
const FORM_ID = 'sale-delivery-info-form'

const FREIGHT_OPTIONS = [
  { value: NONE_VALUE, label: '未指定' },
  { value: '1', label: '寄付' },
  { value: '2', label: '到付' },
  { value: '3', label: '第三方付' },
]

export default function DeliveryInfoDialog({ open, order, loading, onClose, onConfirm }: DeliveryInfoDialogProps) {
  const [shipDate, setShipDate] = useState('')
  const [carrierId, setCarrierId] = useState<string>(NONE_VALUE)
  const [freightType, setFreightType] = useState<string>(NONE_VALUE)
  const [receiverName, setReceiverName] = useState('')
  const [receiverPhone, setReceiverPhone] = useState('')
  const [receiverAddress, setReceiverAddress] = useState('')
  const [changeReason, setChangeReason] = useState('')

  const carriersQuery = useQuery({
    queryKey: ['carriers', 'active'],
    queryFn: () => getCarriersActiveApi({ skipGlobalError: true }),
    enabled: open,
    staleTime: 60_000,
  })

  useEffect(() => {
    if (!open) return
    setShipDate(order.shipDate ? formatDisplayDate(order.shipDate, '') : '')
    setCarrierId(order.carrierId != null ? String(order.carrierId) : NONE_VALUE)
    setFreightType(order.freightType != null ? String(order.freightType) : NONE_VALUE)
    setReceiverName(order.receiverName ?? '')
    setReceiverPhone(order.receiverPhone ?? '')
    setReceiverAddress(order.receiverAddress ?? '')
    setChangeReason('')
  }, [open, order.shipDate, order.carrierId, order.freightType, order.receiverAddress, order.receiverName, order.receiverPhone])

  const locked = Boolean(order.deliveryInfoLocked)
  const formDisabled = loading || locked
  const carriers = carriersQuery.data ?? []
  const hasCurrentCarrier = carrierId !== NONE_VALUE && carriers.some((c) => String(c.id) === carrierId)

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (formDisabled) return
    onConfirm({
      shipDate: shipDate || null,
      carrierId: carrierId !== NONE_VALUE ? Number(carrierId) : null,
      freightType: freightType !== NONE_VALUE ? Number(freightType) : null,
      receiverName: receiverName.trim(),
      receiverPhone: receiverPhone.trim(),
      receiverAddress: receiverAddress.trim(),
      ...(changeReason.trim() ? { changeReason: changeReason.trim() } : {}),
    })
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !loading) onClose() }}>
      <DialogContent
        aria-busy={loading}
        onEscapeKeyDown={(e) => { if (loading) e.preventDefault() }}
        className="fc-form-dialog max-h-[88dvh] w-[min(94vw,560px)] max-w-none"
      >
        <DialogHeader description="可修改发货日期、承运商、运费方式及收货信息，不影响商品明细、单价、库存与预占；若已打印箱贴/面单或已提交直连运单，须先作废后再改。">
          <DialogTitle className="flex items-center gap-2">
            <Truck className="h-5 w-5 text-primary" />
            修改发货与收货信息
          </DialogTitle>
        </DialogHeader>

        <div className="fc-form-dialog-body">
          {locked && (
            <div role="alert" className="mb-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-5 text-warning-ink">
              {order.deliveryInfoLockReason || '该订单已打印箱贴或运单，不能直接修改发货与物流信息；请先作废对应箱贴或运单后再改。'}
            </div>
          )}
          <form id={FORM_ID} onSubmit={handleSubmit} className="desktop-entry-controls space-y-4 text-sm">
            <fieldset disabled={formDisabled} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="delivery-ship-date">发货日期</Label>
              <DatePicker
                id="delivery-ship-date"
                value={shipDate}
                onChange={setShipDate}
                placeholder="选择发货日期"
                disabled={formDisabled}
              />
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="delivery-carrier">承运商</Label>
                <Select value={carrierId} onValueChange={setCarrierId} disabled={formDisabled}>
                  <SelectTrigger id="delivery-carrier" className="h-9">
                    <SelectValue placeholder="不指定承运商" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE_VALUE}>不指定承运商</SelectItem>
                    {carrierId !== NONE_VALUE && !hasCurrentCarrier && (
                      <SelectItem value={carrierId}>{order.carrier || `承运商 #${carrierId}`}</SelectItem>
                    )}
                    {carriers.map((c) => (
                      <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {carriersQuery.isError && (
                  <p className="text-xs text-warning-ink">承运商列表加载失败，仍可保留当前设置或修改其他字段。</p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="delivery-freight">运费方式</Label>
                <Select value={freightType} onValueChange={setFreightType} disabled={formDisabled}>
                  <SelectTrigger id="delivery-freight" className="h-9">
                    <SelectValue placeholder="未指定" />
                  </SelectTrigger>
                  <SelectContent>
                    {FREIGHT_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="delivery-receiver-name">收货人</Label>
                <Input
                  id="delivery-receiver-name"
                  value={receiverName}
                  onChange={(e) => setReceiverName(e.target.value)}
                  maxLength={30}
                  placeholder="收货人姓名"
                  disabled={loading}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="delivery-receiver-phone">联系电话</Label>
                <Input
                  id="delivery-receiver-phone"
                  value={receiverPhone}
                  onChange={(e) => setReceiverPhone(e.target.value)}
                  maxLength={30}
                  placeholder="手机或座机号"
                  disabled={loading}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="delivery-receiver-address">收货地址</Label>
              <Input
                id="delivery-receiver-address"
                value={receiverAddress}
                onChange={(e) => setReceiverAddress(e.target.value)}
                maxLength={200}
                placeholder="省市区及详细地址"
                disabled={loading}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="delivery-change-reason">修改原因（选填）</Label>
              <Input
                id="delivery-change-reason"
                value={changeReason}
                onChange={(e) => setChangeReason(e.target.value)}
                maxLength={200}
                placeholder="如：客户临时变更收货地址/物流"
                disabled={formDisabled}
              />
            </div>
            </fieldset>
          </form>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={loading}>取消</Button>
          <Button type="submit" form={FORM_ID} disabled={formDisabled}>{loading ? '保存中…' : '保存修改'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
