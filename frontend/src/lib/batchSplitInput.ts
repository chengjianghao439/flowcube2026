import { quantityInputError, roundQuantity } from '@/lib/qtyStep'

export interface BatchSplitValidationResult {
  valid: boolean
  boxCount: number | null
  perBoxQty: number | null
  previewTotal: number
  error: string | null
}

/**
 * 采购收货与退货质检「等量批量分箱」共享校验：
 * - 箱数必须为原始正整数（拒绝 2.9、0、100.9 等，不再 Math.floor 静默取整）
 * - 每箱数量遵循商品小数策略与项目两位小数规则
 */
export function validateBatchSplitInput(
  boxCountRaw: string,
  perBoxRaw: string,
  options: { maxBoxes?: number; allowDecimalPerBox?: boolean } = {},
): BatchSplitValidationResult {
  const maxBoxes = options.maxBoxes ?? 100
  const allowDecimalPerBox = options.allowDecimalPerBox ?? true
  const countStr = boxCountRaw.trim()
  const perBoxStr = perBoxRaw.trim()

  let boxCount: number | null = null
  if (countStr !== '') {
    if (!/^[1-9]\d*$/.test(countStr)) {
      const asNum = Number(countStr)
      if (Number.isFinite(asNum) && !Number.isInteger(asNum)) {
        return { valid: false, boxCount: null, perBoxQty: null, previewTotal: 0, error: `箱数须为正整数（1–${maxBoxes}），不能输入小数` }
      }
      return { valid: false, boxCount: null, perBoxQty: null, previewTotal: 0, error: `箱数须为 1–${maxBoxes} 的正整数` }
    }
    const parsed = Number(countStr)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxBoxes) {
      return { valid: false, boxCount: null, perBoxQty: null, previewTotal: 0, error: `箱数须为 1–${maxBoxes} 的正整数` }
    }
    boxCount = parsed
  }

  let perBoxQty: number | null = null
  if (perBoxStr !== '') {
    const qtyErr = quantityInputError(perBoxStr, !allowDecimalPerBox)
    if (qtyErr) {
      return { valid: false, boxCount, perBoxQty: null, previewTotal: 0, error: `每箱数量：${qtyErr}` }
    }
    const parsedPerBox = Number(perBoxStr.replace(/,/g, ''))
    if (!Number.isFinite(parsedPerBox) || parsedPerBox <= 0) {
      return { valid: false, boxCount, perBoxQty: null, previewTotal: 0, error: '每箱数量须大于 0' }
    }
    perBoxQty = parsedPerBox
  }

  if (boxCount === null || perBoxQty === null) {
    return { valid: false, boxCount, perBoxQty, previewTotal: 0, error: null }
  }

  return {
    valid: true,
    boxCount,
    perBoxQty,
    previewTotal: roundQuantity(boxCount * perBoxQty),
    error: null,
  }
}
