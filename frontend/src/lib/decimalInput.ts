/** 从非空原始输入识别有效小数位。忽略尾零并处理科学计数法，非法输入返回 null。 */
export function decimalPlaces(text: string): number | null {
  const parts = text.match(/^[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/)
  if (!parts || !(parts[1] || parts[2]) || !Number.isFinite(Number(text))) return null
  const digits = parts[1] + (parts[2] || '')
  if (!/[1-9]/.test(digits)) return 0
  const trailingZeros = digits.length - digits.replace(/0+$/, '').length
  return Math.max(0, (parts[2]?.length || 0) - Number(parts[3] || 0) - trailingZeros)
}
