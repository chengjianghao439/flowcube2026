import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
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

const FREIGHT_OPTIONS = [
  { value: '', label: '未指定' },
  { value: '1', label: '寄付' },
  { value: '2', label: '到付' },
  { value: '3', label: '第三方付' },
]

export default function DeliveryInfoDialog({ open, order, loading, onClose, onConfirm }: DeliveryInfoDialogProps) {
  const [carrierId, setCarrierId] = useState<string>('')
  const [freightType, setFreightType] = useState<string>('')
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
    setCarrierId(order.carrierId != null ? String(order.carrierId) : '')
    setFreightType(order.freightType != null ? String(order.freightType) : '')
    setReceiverName(order.receiverName ?? '')
    setReceiverPhone(order.receiverPhone ?? '')
    setReceiverAddress(order.receiverAddress ?? '')
    setChangeReason('')
  }, [open, order.carrierId, order.freightType, order.receiverAddress, order.receiverName, order.receiverPhone])

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    onConfirm({
      carrierId: carrierId ? Number(carrierId) : null,
      freightType: freightType ? Number(freightType) : null,
      receiverName: receiverName.trim(),
      receiverPhone: receiverPhone.trim(),
      receiverAddress: receiverAddress.trim(),
      ...(changeReason.trim() ? { changeReason: changeReason.trim() } : {}),
    })
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !loading) onClose() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>修改收货与物流信息</DialogTitle>
          <DialogDescription>
            不影响商品明细、单价、库存与预占；若存在已提交快递平台的直连运单，须先在物流管理页作废原运单。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3 text-sm">
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-xs text-muted-foreground">承运商</span>
              <select
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm"
                value={carrierId}
                onChange={(e) => setCarrierId(e.target.value)}
                disabled={loading}
              >
                <option value="">不指定承运商</option>
                {(carriersQuery.data ?? []).map((c) => (
                  <option key={c.id} value={String(c.id)}>{c.name}</option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-xs text-muted-foreground">运费方式</span>
              <select
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm"
                value={freightType}
                onChange={(e) => setFreightType(e.target.value)}
                disabled={loading}
              >
                {FREIGHT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-xs text-muted-foreground">收货人</span>
              <Input
                value={receiverName}
                onChange={(e) => setReceiverName(e.target.value)}
                maxLength={30}
                placeholder="收货人姓名"
                disabled={loading}
              />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-muted-foreground">联系电话</span>
              <Input
                value={receiverPhone}
                onChange={(e) => setReceiverPhone(e.target.value)}
                maxLength={30}
                placeholder="手机或座机号"
                disabled={loading}
              />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">收货地址</span>
            <Input
              value={receiverAddress}
              onChange={(e) => setReceiverAddress(e.target.value)}
              maxLength={200}
              placeholder="省市区及详细地址"
              disabled={loading}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">修改原因（选填）</span>
            <Input
              value={changeReason}
              onChange={(e) => setChangeReason(e.target.value)}
              maxLength={200}
              placeholder="如：客户临时变更收货地址/物流"
              disabled={loading}
            />
          </label>
          <DialogFooter className="pt-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={loading}>取消</Button>
            <Button type="submit" disabled={loading}>{loading ? '保存中…' : '保存修改'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
