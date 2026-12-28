import { useVisibleQuery } from './useVisibleQuery'
import { useWarehouseHandoffQuery } from './useWarehouseHandoffQuery'
import { useEffect, useId, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getSaleListApi, getSaleDetailApi, getSaleReservePreviewApi, createSaleApi, cancelSaleApi, deleteSaleApi, updateSaleDeliveryInfoApi, updateSaleUrgentApi, type UpdateSaleDeliveryInfoParams } from '@/api/sale'
import { useInvalidate } from '@/hooks/useInvalidate'
import { toast } from '@/lib/toast'
import { ApiClientError } from '@/api/client'
import { createRequestKey } from '@/lib/requestKey'
import { showOrderChangeError, useOrderChangeKey } from './useOrderChangeKey'
import { INVENTORY_STALE_TIME, queryKeys } from '@/lib/queryKeys'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { CreateSaleParams, ReserveBasis, ReserveItemOverride, ReserveSplitRequest, ShipItemRequest } from '@/types/sale'
import { captureKitReadOwner } from './useKits'
import { useKitOperation } from './useKitOperation'
import { useActiveWorkspaceTab } from './useActiveWorkspaceTab'
import { commercialReadConfig } from '@/api/sale-commercial'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { hasPermission } from '@/lib/permissions'
import { useOrdinarySaleOperation, type OrdinarySaleBody, type OrdinarySaleKind } from './useOrdinarySaleOperation'

export const useSaleList   = (params: object, summary = false) => useVisibleQuery({ queryKey: queryKeys.sale.list(params, summary), queryFn: ({ signal }) => getSaleListApi(params, summary, signal) })
export function useSaleDetail(id: number, visible = true) {
  const qc = useQueryClient()
  const companyId = useCompanyStore(s => s.companyId)
  const canViewInvoices = useAuthStore(s => hasPermission(s.user?.permissions, PERMISSIONS.INVOICE_VIEW, s.user?.roleId))
  useEffect(() => {
    if (!canViewInvoices) qc.removeQueries({ queryKey: ['sale', id, 'company'] })
  }, [canViewInvoices, id, qc])
  const query = useWarehouseHandoffQuery({
    queryKey: queryKeys.sale.scopedDetail(id, companyId, canViewInvoices),
    queryFn: async ({ signal }) => {
      const order = canViewInvoices ? await getSaleDetailApi(id, { signal, _companyScopeId: companyId }) : await getSaleDetailApi(id)
      return canViewInvoices || !order?.invoices?.length ? order : { ...order, invoices: [] }
    },
    enabled: !!id,
  }, visible)
  // 范围收窄后的刷新拒绝不能继续暴露旧单。临时离线仍保留原销售查看体验。
  const reason = query.error ?? query.failureReason
  if (reason && typeof reason === 'object' && 'status' in reason && [401, 403, 404].includes(Number(reason.status))) return { ...query, data: undefined }
  if (!canViewInvoices && query.data?.invoices?.length) return { ...query, data: { ...query.data, invoices: [] } }
  return query
}
// 占库分仓弹窗打开时才拉取，避免为每个草稿行都请求一次；ATP/可用量属强实时数据，staleTime 固定 0
export const useSaleReservePreview = (id: number, enabled: boolean) =>
  useQuery({ queryKey: queryKeys.sale.reservePreview(id), queryFn: () => getSaleReservePreviewApi(id), enabled: enabled && !!id, staleTime: INVENTORY_STALE_TIME })

export const useCreateSale = () => {
  const invalidate = useInvalidate()
  // 稳定幂等键：整个组件生命周期内复用同一 key（重试/网络回退不建重单），成功后轮换供下次新建
  const keyRef = useRef(createRequestKey('sale'))
  return useMutation({
    mutationFn: (data: CreateSaleParams) => createSaleApi(data, keyRef.current),
    onSuccess: () => {
      invalidate('sale_create')
      toast.success('销售单已创建')
      keyRef.current = createRequestKey('sale')
    },
  })
}

type ReserveVariables = {id:number;basis?:ReserveBasis;items?:ReserveItemOverride[];splits?:ReserveSplitRequest[]}
type ReleaseVariables = {id:number;basis?:ReserveBasis;items?:ReserveItemOverride[]}
type ShipVariables = {id:number;items?:ShipItemRequest[]}
const ordinaryEvents = {reserve:'sale_reserve',release:'sale_reserve',ship:'sale_ship'} as const
const ordinaryMessages = {reserve:'库存已占用',release:'库存已释放',ship:'已发起出库'} as const
function useSaleWriter(saleId?: number | null) {
  const invalidate = useInvalidate()
  const active = useActiveWorkspaceTab()
  const write = useOrdinarySaleOperation(saleId ?? 0, active)
  async function recover(retry: boolean) {
    const answer = await (retry ? write.retry() : write.queryOriginal())
    if (answer.status === 'success' && 'query' in answer) {
      invalidate(ordinaryEvents[answer.query.kind])
      toast.success('原操作已确认成功，请核对原订单')
    }
    return answer
  }
  return {
    saleId, invalidate,
    recovery: { ...write, queryOriginal: () => recover(false), retry: () => recover(true) },
  }
}

type SaleWriter = ReturnType<typeof useSaleWriter>

function useOrdinaryMutation<P extends { id: number }>(
  { saleId, invalidate, recovery }: SaleWriter,
  kind: OrdinarySaleKind,
  body: (v: P) => OrdinarySaleBody,
  onError?: (e: unknown, v: P) => void,
) {
  const mutation = useMutation({
    mutationFn: async (v: P) => {
      if (v.id !== saleId) throw Error('当前订单已变化，请回原单核对')
      return (await recovery.run(kind, body(v))).data
    },
    onSuccess: () => {
      invalidate(ordinaryEvents[kind])
      toast.success(ordinaryMessages[kind])
    },
    onError: (e: unknown, v: P) => {
      if (onError) onError(e, v)
      else toast.error(e instanceof Error ? e.message : '原操作结果待确认，请查询')
    },
  })
  return { ...mutation, recovery }
}

function useReleaseMutation(writer: SaleWriter) {
  return useOrdinaryMutation<ReleaseVariables>(writer, 'release', v => ({
    ...(v.items?.length ? { items: v.items } : {}),
    ...v.basis,
  }))
}

export function useSaleAllocation(saleId: number) {
  // 先释放后占库的两步共用同一订单的待确认记录，仍然分别生成请求键。
  const writer = useSaleWriter(saleId)
  const release = useReleaseMutation(writer)
  const reserve = useOrdinaryMutation<ReserveVariables>(writer, 'reserve', v => ({
    ...(v.items?.length ? { items: v.items } : {}),
    ...(v.splits?.length ? { splits: v.splits } : {}),
    ...v.basis,
  }), e => {
    if (e instanceof ApiClientError && e.code === 'STOCK_SHORTAGE') return
    if (e instanceof ApiClientError && e.code === 'CREDIT_LIMIT_EXCEEDED') {
      toast.error('客户授信额度不足，请在超额放行申请中提交审批，批准后再占库')
      return
    }
    toast.error(e instanceof Error ? e.message : '占库结果待确认，请查询原操作')
  })
  return { reserve, release }
}

export const useReleaseSale = (saleId?: number | null) => useReleaseMutation(useSaleWriter(saleId))

export function useShipSale(saleId?: number | null) {
  const writer = useSaleWriter(saleId)
  return useOrdinaryMutation<ShipVariables>(writer, 'ship', v => v.items?.length ? { items: v.items } : {}, e => {
    if (e instanceof ApiClientError && e.code === 'CREDIT_LIMIT_EXCEEDED') {
      toast.error(e.message || '客户授信额度不足，无法发送库房。请先收款或在超额放行申请中提交审批，批准后再发送库房')
      return
    }
    toast.error(e instanceof Error ? e.message : '发起出库结果待确认，请查询原操作')
  })
}

export const useCancelSale = (scope?: string) => {
  const invalidate = useInvalidate()
  const instance=useId(), [owner]=useState(captureKitReadOwner), active=useActiveWorkspaceTab()
  type Body={id:number;changeReason?:string}
  const write=useKitOperation<Body,null>(owner,scope || `sale-cancel-mounted:${instance}`,{
    isCurrent:()=>active,
    execute:(body,query,originalOwner)=>cancelSaleApi(body.id,query.requestKey,body.changeReason,commercialReadConfig(originalOwner)),
    validate:data=>data===null,
    mayWrite:()=>{const auth=useAuthStore.getState();return hasPermission(auth.user?.permissions,PERMISSIONS.SALE_ORDER_CANCEL,auth.user?.roleId)},
  })
  function confirmed(){invalidate('sale_cancel');toast.success('取消已提交，请核对订单与仓库归还进度')}
  const mutation=useMutation({
    mutationFn:async(input:number|Body)=>{
      const value=typeof input==='number'?{id:input}:input
      const reason=value.changeReason?.trim()
      const body={id:value.id,...(reason?{changeReason:reason}:{})}
      const answer=await write.submit(body,{kind:'cancel',action:`sale.cancel:${body.id}`,resourceType:'sale_order',resourceId:body.id})
      if(!answer || !write.canApply(answer)) throw new Error('原取消未确认，请核对当前原因与原操作结果')
      return answer.data
    },
    onSuccess:confirmed,
  })
  async function recover(retry:boolean){
    const answer=await(retry?write.retry():write.queryOriginal())
    if(!answer)return false
    if(answer.queryOnly){toast.success('原取消结果已核实，请自行刷新原单；当前输入保留');return false}
    if(!write.canApply(answer))return false
    confirmed();return true
  }
  return {...mutation,recovery:{...write,queryOriginal:()=>recover(false),retry:()=>recover(true)}}
}

export const useUpdateSaleDeliveryInfo = (saleId?: number | null) => {
  const invalidate = useInvalidate()
  const keyRef = useRef(createRequestKey('sale-delivery'))
  return useMutation({
    mutationFn: (data: UpdateSaleDeliveryInfoParams) => {
      if (!saleId) throw new Error('销售单无效')
      return updateSaleDeliveryInfoApi(saleId, data, keyRef.current)
    },
    onSuccess: (res) => {
      invalidate('sale_update')
      const extra = res?.syncedWaybillCount
        ? `（已同步 ${res.syncedWaybillCount} 条未提交运单）`
        : (res?.voidedWaybillCount ? `（已自动作废 ${res.voidedWaybillCount} 条未提交直连运单）` : '')
      toast.success(`收货与物流信息已更新${extra}`)
      keyRef.current = createRequestKey('sale-delivery')
    },
    onError: (e: unknown) => {
      toast.error(e instanceof Error ? e.message : '更新收货与物流信息失败')
    },
  })
}

export const useUpdateSaleUrgent = (saleId?: number | null) => {
  const invalidate = useInvalidate()
  const submit = useOrderChangeKey('sale-urgent')
  const scope = `${useId()}:${saleId}`
  return useMutation({
    mutationFn: (isUrgent: boolean) => {
      if (!saleId) throw new Error('销售单无效')
      return submit(saleId, [isUrgent], key => updateSaleUrgentApi(saleId, isUrgent, key))
    },
    onSuccess: (res) => {
      invalidate('sale_update')
      const suffix = res?.syncedTaskCount ? `（已同步 ${res.syncedTaskCount} 个进行中仓库任务）` : ''
      toast.success(`${res?.isUrgent ? '设置加急' : '取消加急'}已确认${suffix}`, undefined, scope)
    },
    onError: (error) => showOrderChangeError(error, '修改加急状态', scope),
  })
}

export const useDeleteSale = () => {
  const invalidate = useInvalidate()
  const keyRef = useRef(createRequestKey('sale-delete'))
  return useMutation({
    mutationFn: (id: number) => deleteSaleApi(id, keyRef.current),
    onSuccess: () => { invalidate('sale_delete'); toast.success('销售单已删除'); keyRef.current = createRequestKey('sale-delete') },
  })
}
