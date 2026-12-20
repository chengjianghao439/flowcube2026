type PrintStatusKey = 'no_job' | 'awaiting_print' | 'unassigned' | 'queued' | 'printing' | 'success' | 'failed' | 'timeout' | 'cancelled' | 'voided' | 'voided_job' | 'unknown' | string

const BACKEND_CODE_LABELS: Record<string, string> = {
  PRINT_JOB_STATE_CONFLICT: '打印任务状态已变化，请刷新后重试',
  WAREHOUSE_TASK_PRIORITY_STATUS_CONFLICT: '任务状态已变化，无法修改优先级',
  PDA_SESSION_INVALID: '设备登录已失效，请重新登录',
  INVENTORY_NOT_ENOUGH: '库存不足',
  CONTAINER_LOCK_CONFLICT: '该库存条码已被其它任务占用',
  UNAUTHORIZED: '请先登录',
  FORBIDDEN: '没有该操作权限',
  NOT_FOUND: '记录不存在或已被删除',
  CONFLICT: '状态已变化，请刷新后重试',
  REQUEST_TIMEOUT: '请求超时，请稍后重试',
  NETWORK_ERROR: '网络连接失败，请检查网络后重试',
}

const PRINT_STATUS_LABELS: Record<string, string> = {
  no_job: '尚未生成打印任务',
  awaiting_print: '待手动打印',
  unassigned: '未配置打印机，绑定打印机后到打印记录补打',
  queued: '打印任务已生成，等待打印客户端领取',
  printing: '打印中',
  success: '已打印',
  failed: '打印失败，可尝试补打',
  timeout: '打印超时，请确认打印机状态',
  cancelled: '打印任务已取消',
  voided: '条码已作废，不能再补打',
  // 打印任务因容器作废被撤回终结：**不是打印失败，是从未出纸**。刻意不沿用
  // 「打印失败，可尝试补打」——补打入口对作废容器是明确拒绝的。
  voided_job: '未出纸（库存条码已作废）',
  unknown: '打印状态未知',
}

const PDA_ERROR_LABELS: Record<string, string> = {
  容器商品不属于当前任务: '这个货不是当前任务要拣的商品',
  该商品不属于当前任务: '这个货不是当前任务要拣的商品',
  容器仓库与任务仓库不一致: '这个货不在当前任务仓库',
  容器条码不匹配: '条码和系统记录不一致',
  容器状态不可拣货: '这个货当前不能拣',
  容器已被其它任务锁定: '这个货已被其它任务占用',
  CONTAINER_LOCK_CONFLICT: '这个货已被其它任务占用',
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim()
}

function hasChinese(value: string): boolean {
  return /[\u4e00-\u9fa5]/.test(value)
}

function looksLikeTechnicalValue(value: string): boolean {
  return /^[A-Z][A-Z0-9_]+$/.test(value)
    || /^[a-z]+(_[a-z0-9]+)+$/.test(value)
    || /(Error|Exception|Traceback|ECONN|ETIMEDOUT|EAI_AGAIN|undefined|null)/i.test(value)
}

export function formatBackendCode(code: unknown, fallback = '操作失败，请稍后重试'): string {
  const raw = asTrimmedString(code)
  if (!raw) return fallback
  const upper = raw.toUpperCase()
  // Layout validation has a specific, actionable Chinese message supplied by the renderer.
  if (upper === 'LABEL_RENDER_INVALID') return fallback
  if (BACKEND_CODE_LABELS[upper]) return BACKEND_CODE_LABELS[upper]
  // 2026-09-18 审计 P2：这里原本按 `_CONFLICT / _INVALID / _NOT_FOUND / _FORBIDDEN / _ERROR /
  // _FAILED` 后缀批量映射成通用文案，于是**大量具体业务码**（如 AUTH_OLD_PASSWORD_INVALID、
  // INBOUND_PURCHASE_SOURCE_INVALID、OVER_RECEIVE_CONFIRM_REQUIRED）会把后端给出的、可行动的
  // 中文原文替换成「当前操作无效，请刷新后重试」——现场只能反复刷新，不知道该修什么。
  // 现在只保留上面显式登记的码表；未登记的码一律交给调用方传入的 fallback（即后端原文）。
  return fallback
}

// 翻译服务端的固定原因，保留设备回报的具体故障。失败原因不代表可以重新出纸。
export function formatPrintIssue(message: string, statusKey?: PrintStatusKey | null): string {
  const raw = message.trim()
  // 任务过期和未分配打印机共用旧错误文本。按记录的派生状态区分，保留原始故障。
  if (raw === 'no printer available' && statusKey === 'timeout') {
    return '打印回报超时，结果未确认，请先核对工作站队列和现场纸张'
  }
  if (raw === 'no printer available') return '没有可用的打印机'
  if (raw === 'print client went offline') return '打印电脑已离线，请核对现场是否已出纸'
  if (raw === 'container voided') return '库存条码已作废'
  if (raw.startsWith('label render failed:')) return '标签生成失败，请检查打印模板和标签内容'
  return raw
}

export function formatPrintStatus(statusKey?: PrintStatusKey | null, stateLabel?: string | null, errorMessage?: string | null): string {
  const key = asTrimmedString(statusKey)
  if (key && PRINT_STATUS_LABELS[key]) return PRINT_STATUS_LABELS[key]
  const rawLabel = asTrimmedString(stateLabel)
  if (rawLabel && hasChinese(rawLabel) && !looksLikeTechnicalValue(rawLabel)) return rawLabel
  if (asTrimmedString(errorMessage)) return '打印失败，可尝试补打'
  return '打印状态未知'
}

export function formatPdaErrorMessage(message: unknown, fallback = '扫码失败，请检查条码或任务状态'): string {
  const raw = asTrimmedString(message)
  if (!raw) return fallback
  if (PDA_ERROR_LABELS[raw]) return PDA_ERROR_LABELS[raw]
  for (const [needle, label] of Object.entries(PDA_ERROR_LABELS)) {
    if (raw.includes(needle)) return label
  }
  if (/^[A-Z][A-Z0-9_]+$/.test(raw)) return formatBackendCode(raw, fallback)
  if (!hasChinese(raw) || looksLikeTechnicalValue(raw)) return fallback
  return raw
}

/** PDA 已接管视觉反馈时，从统一 API 错误或原始网络错误中保留可操作的中文原因。 */
export function formatPdaActionError(error: unknown, fallback = '操作失败，请重试'): string {
  const e = error as { message?: unknown; response?: { message?: unknown; data?: { message?: unknown } } } | null
  return formatPdaErrorMessage(e?.response?.data?.message ?? e?.response?.message ?? e?.message, fallback)
}

export const PDA_INVENTORY_NOT_FOUND = '未找到可用的库存条码，请核对条码后重试'
export const PDA_TRANSFER_IN_TRANSIT = '调拨在途，请到「调拨执行」入库'

/** 仅统一两条库存读取接口的已知未命中；权限、网络和其它中文原因保持。 */
export function formatPdaInventoryError(error: unknown, fallback = '条码查询失败'): string {
  const e = error as { code?: unknown; response?: { code?: unknown; data?: { code?: unknown } } } | null
  const message = formatPdaActionError(error, fallback)
  const code = e?.response?.data?.code ?? e?.response?.code ?? e?.code
  return code === 'INVENTORY_BARCODE_NOT_FOUND'
    || message === '库存条码不存在或已失效'
    || message === '未找到该条码对应的库存条码'
    ? PDA_INVENTORY_NOT_FOUND : message
}

export function formatErrorMessage(messageOrCode: unknown, fallback = '操作失败，请检查网络或联系管理员'): string {
  const raw = asTrimmedString(messageOrCode)
  if (!raw) return fallback
  const codeLabel = formatBackendCode(raw, '')
  if (codeLabel) return codeLabel
  if (hasChinese(raw) && !looksLikeTechnicalValue(raw)) return raw
  return fallback
}

/**
 * 后端通用错误码**不得覆盖后端自己的中文原因**。
 *
 * 后端对未带业务码的 4xx 曾兜底 CONFLICT/BUSINESS_ERROR 之类的通用码，前端一旦
 * 优先用通用码渲染，就会把「箱贴仍待确认：箱号 L000493 尚未打印完成，请先收口
 * 打印任务」「该容器 5 件超出调拨单剩余可调量 1 件，无法整箱扫码」这类**唯一可
 * 操作的提示**替换成「状态已变化，请刷新后重试」，现场反复刷新永远无效
 * （2026-09-17 验收 ISSUE-003 / ISSUE-016）。
 *
 * 规则：只有具体业务码（如 PDA_WAREHOUSE_MISMATCH、CONTAINER_LOCK_CONFLICT）
 * 才允许覆盖后端文案；通用码一律以后端中文原文优先，原文不可用时才退回兜底文案。
 */
const GENERIC_ERROR_CODES = new Set([
  'CONFLICT',
  'BUSINESS_ERROR',
  'INTERNAL_ERROR',
  'ERROR',
  'UNKNOWN',
])

export function resolveApiErrorMessage(
  code: unknown,
  serverMessage: unknown,
  fallback = '操作失败，请稍后重试',
): string {
  const serverText = formatErrorMessage(serverMessage, fallback)
  const rawCode = asTrimmedString(code)
  if (!rawCode) return serverText
  if (GENERIC_ERROR_CODES.has(rawCode.toUpperCase())) return serverText
  return formatBackendCode(rawCode, serverText)
}

export function formatPrinterSource(source?: string | null): string {
  if (source === 'client') return '打印客户端'
  if (source === 'local_desktop') return '本机系统'
  if (source === 'manual') return '手动添加'
  return '手动添加'
}
