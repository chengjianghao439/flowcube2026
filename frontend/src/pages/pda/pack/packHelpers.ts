import type { PackagePrintJob } from '@/api/packages'

export function readPositiveId(value: string | undefined | null): number {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : 0
}

export function packageLabelTraceMessage(job?: PackagePrintJob | null): string {
  const hint = job?.dispatchHint ?? null
  if (hint?.clientOnline) return '箱贴已加入打印队列'
  if (hint?.code === 'client_not_bound') return '箱贴已入队，打印机未绑定客户端'
  return '箱贴已入队，打印客户端离线'
}
