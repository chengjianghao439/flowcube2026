import type { SortingBin } from '@/api/sorting-bins'

// 保留原码用于核查。不能把旧号 trim 后当作另一个可分配格。
export function needsBinCodeReview(code: string) {
  return !code || code !== code.trim()
}

export function canAssignSortingBin(bin: SortingBin) {
  return bin.status === 1 && bin.currentTaskId == null && !needsBinCodeReview(bin.code)
}

export const BIN_CODE_NOTICE = '格号为空或首尾有空白，请核对原编号。'
