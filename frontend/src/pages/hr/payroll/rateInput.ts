/** DECIMAL(16,2) 去掉展示用的尾零，保留所有非零分位。 */
export function baseInputText(raw: string): string {
  return raw.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')
}

/** 判断原文能否按分无损保存。按十进制移动小数点，避免先转 Number 丢失分位。 */
export function rateBaseValue(text: string): number | string | null {
  const raw = text.trim().replace(/^\./, '0.')
  const match = /^(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(raw)
  if (!match) return null
  const fraction = match[2] ?? ''
  const digits = (match[1] + fraction).replace(/^0+/, '')
  if (!digits) return 0
  const shift = 2 + Number(match[3] ?? 0) - fraction.length
  const length = digits.length + shift
  if (length < 1 || length > 16 || (shift < 0 && /[1-9]/.test(digits.slice(length)))) return null
  const cents = digits.slice(0, length).padEnd(length, '0').padStart(3, '0')
  const fixed = cents.slice(0, -2) + '.' + cents.slice(-2)
  const numeric = Number(fixed)
  // JSON 与数据库驱动使用数字的十进制序列化结果。仅不能原样往返时传固定两位原文。
  return String(numeric) === baseInputText(fixed) ? numeric : fixed
}
