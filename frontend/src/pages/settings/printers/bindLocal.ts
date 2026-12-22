import { payloadClient as api } from '@/api/client'
import { getEffectiveApiOrigin } from '@/config/api'
import { createRequestKey, withRequestKeyHeaders } from '@/lib/requestKey'

import type { PrinterPrintMode } from '@/hooks/usePrinters'

export type PrinterUse = { type: string; areaIds: number[] | null }
type LocalBinding = {
  printerId?: number
  warehouseId: number
  name: string
  type: number
  printMode?: PrinterPrintMode
  uses: PrinterUse[]
  expectedBinding?: { name: string; type: number; printMode?: PrinterPrintMode; warehouseId: number | null; clientId: string | null; uses: PrinterUse[] }
}

export async function bindLocal(input: LocalBinding, authorized: () => boolean) {
  const desktop = window.flowcubeDesktop
  const origin = getEffectiveApiOrigin()
  const requestKey = createRequestKey('printer-bind')
  const config = { baseURL: origin + '/api', skipGlobalError: true, _erpApiFallbackTried: true }
  const check = () => {
    if (!authorized() || origin !== getEffectiveApiOrigin()) throw new Error('当前账号或服务器已切换，请重新打开打印机管理')
  }
  if (!desktop?.getClientInfo || !origin || !desktop.getPrintClientCredential) throw new Error('请更新桌面端后再绑定打印机')
  check()
  let info = await desktop.getClientInfo()
  const stored = await desktop.getPrintClientCredential(origin)
  let credential: string | null = typeof stored === 'string' ? stored : null
  if (stored && typeof stored !== 'string') {
    check()
    const confirmation = await desktop.showMessageBox?.({
      type: 'warning', title: '重新绑定打印机',
      message: '本机原有的打印机绑定信息无法读取，是否重新绑定？',
      detail: '继续后，本机其他打印机可能也需要重新绑定。取消可保留现有设置，稍后重试。',
      buttons: ['重新绑定', '取消'], defaultId: 1, cancelId: 1,
    })
    if (confirmation?.response !== 0) throw new Error('本次未修改打印机绑定')
    check()
  }
  const provision = async () => {
    check()
    if (!desktop.setPrintClientCredential) throw new Error('请更新桌面端后再绑定打印机')
    const result = await api.post<{ credential: string }>('/printers/clients/register',
      { ...info, warehouseId: input.warehouseId }, config)
    await desktop.setPrintClientCredential(origin, result.credential)
    return result.credential
  }
  const save = async () => {
    check()
    if (!credential) credential = await provision()
    check()
    const headers = withRequestKeyHeaders(requestKey, {
      'X-Client-Id': info.clientId, 'X-Print-Client-Credential': credential,
    })
    const result = await api.post<{ warning?: string }>('/printers/bind-local', input, { ...config, headers })
    // 只通知是否沿用了原电脑，不把本机密文或凭据放入 DOM 事件。
    return { warning: result?.warning, reusedClientId: stored === credential ? info.clientId : undefined }
  }
  try {
    return await save()
  } catch (error) {
    const code = (error as { code?: string }).code
    // 仅在用户主动绑定且服务器明确拒绝旧身份时恢复。网络失败、权限变化均不能替换本机身份。
    if (code !== 'PRINT_CLIENT_CREDENTIAL_INVALID' && code !== 'PRINT_CLIENT_ALREADY_REGISTERED') throw error
    check()
    if (!desktop.resetPrintClientIdentity) throw new Error('请更新桌面端后再绑定打印机')
    info = await desktop.resetPrintClientIdentity()
    credential = null
    return save()
  }
}

export const purposes: Record<string, string> = {
  container_label: '库存条码', product_label: '产品条码', rack_label: '货架条码', location_label: '库位条码',
  pick_label: '取货标签', package_label: '箱贴标签', waybill: '电子面单', inventory_label: '库存标签',
}
