/** 实物标签只折叠 ASCII 英文字母的大小写，与后端验码一致。 */
export function labelCode(code: string): string {
  return code.trim().replace(/[a-z]/g, ch => ch.toUpperCase())
}
