import type { AxiosRequestConfig } from 'axios';
import { payloadClient as client } from './client';
import { collectAllRecords } from './allRecords';
import type { PaginatedData } from '@/types';
import type { RefundAck, RefundApplicationAck, SupplierRefund, SupplierRefundSource } from '@/types/supplier-refund';
const listSupplierRefundsApi = (params: {
    page: number;
    pageSize: number;
    status?: number;
}, config: AxiosRequestConfig) => client.get<{
    list: SupplierRefund[];
    total: number;
    page: number;
    pageSize: number;
}>('/supplier-refunds', { ...config, params, listMode: 'paged' });
/** 列表专用：把原顶层分页元数据交给共享有界收集器，不改变旧分页 API。 */
export const listAllSupplierRefundsApi = (config: AxiosRequestConfig, current: () => boolean, status?: number) =>
    collectAllRecords<PaginatedData<SupplierRefund>>(async page => {
        if (!current()) throw Error('原供应商退款读取上下文已变化，请主动刷新核对');
        const pageSize = 200;
        const batch = await listSupplierRefundsApi({ page, pageSize, ...(status === undefined ? {} : { status }) }, config);
        if (!current()) throw Error('原供应商退款读取上下文已变化，请主动刷新核对');
        // 旧服务可能忽略 status。不得再过滤当前批次后将其作为完整查询结果。
        if (status !== undefined) {
            if (!Array.isArray(batch.list) || batch.list.some(row => row?.status !== status))
                throw Error('返回的退款单与所选阶段不符，请重试或返回快速筛选。');
            const expectedSize = Math.min(pageSize, Math.max(0, batch.total - (page - 1) * pageSize));
            if (batch.page !== page || batch.pageSize !== pageSize || !Number.isSafeInteger(batch.total)
                || batch.total < 0 || batch.list.length !== expectedSize)
                throw Error('退款单分页信息不一致，请重新查询。');
        }
        return { list: batch.list, pagination: { page: batch.page, pageSize: batch.pageSize, total: batch.total } };
    }, config.signal);
export const supplierRefundSourceApi = (purchaseReturnId: number, config: AxiosRequestConfig) => client.get<SupplierRefundSource>('/supplier-refunds/source', { ...config, params: { purchaseReturnId } });
export const supplierRefundDetailApi = (id: number, config: AxiosRequestConfig) => client.get<SupplierRefund>(`/supplier-refunds/${id}`, config);
export const postSupplierRefundApi = (path: string, body: object, key: string, config: AxiosRequestConfig) => client.post<RefundAck | RefundApplicationAck>(path, body, { ...config, headers: { ...config.headers, 'X-Request-Key': key }, automaticReplay: false, _erpApiFallbackTried: true, skipGlobalError: true });
export const ownSupplierRefundApi = (uuid: string, params: {
    action: string;
    requestKey: string;
}, config: AxiosRequestConfig) => client.get<{
    status: 'success' | 'pending' | 'not_found';
    resourceType?: string;
    resourceId?: number;
    data?: RefundAck;
}>(`/supplier-refunds/operations/${uuid}`, { ...config, params });
