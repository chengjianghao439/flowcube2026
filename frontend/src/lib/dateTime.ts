/**
 * 日期时间展示工具 —— 全站唯一的时间显示入口（261+ 调用点：DataTable 列、详情页、卡片、筛选默认值）。
 *
 * 【时区强制 2026-08-27】所有展示与「今天」计算一律强制北京时间 +08:00，不依赖运行宿主时区：
 *   - 后端连接池 timezone=+08:00 把 DB DATETIME 解析成「北京时刻」的 JS Date（时间轴正确）；
 *   - 但「用本地字段取年月日时分」（getFullYear/getHours）在宿主时区 ≠ +08 时（如美西、UTC 容器、手机改时区）
 *     就会输出错位的字段值。因此统一用 +8h 偏移 + getUTC* 字段法：
 *        beijingFields(date) = getUTC*(date + 8h)
 *     无论宿主时区是什么，取出的都是北京字面量。新增时间显示一律经这里，不要直接 getFullYear/getHours。
 */

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * 把未知值规整为 JS Date（时间轴语义 = “绝对时刻”）：
 *   - Date 实例：原样（时间轴已确定）；
 *   - 数字：毫秒时间戳；
 *   - 无时区后缀的字符串（'YYYY-MM-DD HH:mm:ss'、'YYYY-MM-DD'）：按北京时间 +08:00 解析——
 *     后端在 timezone=+08:00 下把这些字面量原样写库、再解析回「北京时刻」的 Date，前端补上同一偏移，
 *     解析出的绝对时刻与后端语义一致；若交给原生 parse 则会按宿主时区解释，时区错位。
 *   - 带 Z 或 ±HH:MM 后缀的字符串：直接 parse（自含偏移，绝对时刻确定）。
 */
function toDate(value: unknown): Date | null {
  if (!value) return null
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value)
  const str = String(value)
  const hasExplicitZone = /(Z|[+-]\d{2}:?\d{2})$/.test(str.trim())
  if (!hasExplicitZone) {
    // 后端输出的无时区字面量 —— 按北京偏移 +08:00 解释（V8 内建解析在部分 webview
    // 对不同格式的默认时区解释不一致，这里显式统一）。
    const m = str.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/)
    if (m) {
      // 字段先按 UTC 拼装，再 −8h 得到该北京时刻的绝对时间（显示端 beijingFields 会 +8h 展示）
      const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0))
      return new Date(ms - 8 * 3600 * 1000)
    }
  }
  const date = new Date(str)
  return Number.isNaN(date.getTime()) ? null : date
}

/** 北京时间字段（+8h 偏移 + UTC 字段法，不依赖宿主时区） */
function beijingFields(date: Date): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const shifted = new Date(date.getTime() + 8 * 3600 * 1000)
  return {
    y: shifted.getUTCFullYear(),
    mo: shifted.getUTCMonth() + 1,
    d: shifted.getUTCDate(),
    h: shifted.getUTCHours(),
    mi: shifted.getUTCMinutes(),
    s: shifted.getUTCSeconds(),
  }
}

export function formatDisplayDateTime(value: unknown, fallback = '—', precision: 'minute' | 'second' = 'minute'): string {
  const date = toDate(value)
  if (!date) return fallback
  const f = beijingFields(date)
  return `${f.y}-${pad(f.mo)}-${pad(f.d)} ${pad(f.h)}:${pad(f.mi)}${precision === 'second' ? ':' + pad(f.s) : ''}`
}

export function formatDisplayDate(value: unknown, fallback = '—'): string {
  const date = toDate(value)
  if (!date) return fallback
  const f = beijingFields(date)
  return `${f.y}-${pad(f.mo)}-${pad(f.d)}`
}

/**
 * 任意时刻 → 北京日期 YYYY-MM-DD。
 * 与 `formatDisplayDate` 的区别：后者面向展示（可 fallback），本函数面向**计算**
 * （筛选窗口、日期加减、默认值），输入必须是确定的 Date。
 */
export function beijingYmd(date: Date = new Date()): string {
  const f = beijingFields(date)
  return `${f.y}-${pad(f.mo)}-${pad(f.d)}`
}

/**
 * 纯日期加减（YYYY-MM-DD → YYYY-MM-DD），按 UTC 解析/输出。
 * 用于筛选窗口：**不要在 Date 上用 setDate 做加减**——那是宿主时区语义，
 * 非 +08 时区下会偏一天（2026-09-18 收敛）。
 */
export function shiftYmd(ymd: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd))
  if (!m) throw new Error(`shiftYmd 需要 YYYY-MM-DD，收到：${ymd}`)
  const shifted = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) + days * 86400000)
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`
}

/** 北京时间的今天 YYYY-MM-DD（2026-08-21：查询弹窗默认时间统一用这个） */
export function todayYmd(): string {
  return beijingYmd()
}

/**
 * 列表默认筛选窗口：最近 N 天（含今天），北京时间。
 * 销售/采购/收货三个单据列表共用一份算法——此前各写各的，销售按「今天减 6 天」算 7 天，
 * 采购与收货按「今天减 7 天」算成了 8 天，同一个「最近一周」在三个列表里窗口不一样（2026-09-16 修复）。
 */
export function defaultRangeYmds(days = 7): { start: string; end: string } {
  const end = beijingYmd()
  return { start: shiftYmd(end, -(days - 1)), end }
}

/**
 * 北京时间的年月 YYYYMM（会计期间默认值）。
 * 会计期间对时区尤其敏感：宿主不是 +08 时，月初/月末会取到相邻月份，
 * 关账期间跟着错。此前会计模块把这个函数抄了 5 份（2026-09-18 收敛）。
 */
export function beijingPeriod(date: Date = new Date()): string {
  const f = beijingFields(date)
  return `${f.y}${pad(f.mo)}`
}

/** 北京时间的当前小时（0-23）：PDA 首页问候语等按「北京几点」而不是宿主时区的场景 */
export function beijingHour(): number {
  return beijingFields(new Date()).h
}
