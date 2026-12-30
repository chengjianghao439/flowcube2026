import type { Location, UpdateLocationParams } from '@/types/locations'

export const segments = [
  ['zone', '库区'], ['aisle', '通道'], ['rack', '货架'], ['level', '层'], ['position', '位'],
] as const

type Segment = typeof segments[number][0]

function buildCode(draft: Record<Segment, string>) {
  const [zone, aisle, rack, level, position] = segments.map(([key], i) => {
    const value = draft[key].trim()
    return i && value ? value.padStart(2, '0') : value
  })
  return zone && aisle && rack && level && position ? zone + aisle + '-' + rack + '-' + level + position : ''
}

export function locationDraft(row: Location | null = null) {
  return {
    original: row,
    warehouseId: row?.warehouseId ?? 0, name: row?.name ?? '',
    zone: row?.zone ?? '', aisle: row?.aisle ?? '', rack: row?.rack ?? '',
    level: row?.level ?? '', position: row?.position ?? '',
    capacity: row ? row.capacity == null ? null : String(row.capacity) : '0',
    status: row ? row.status : 1, remark: row?.remark ?? '',
  }
}

export type LocationDraft = ReturnType<typeof locationDraft>

export function inspectLocation(form: LocationDraft) {
  const { original, capacity } = form
  const missingSegments = segments.filter(([key]) => !form[key].trim()).map(([, label]) => label)
  const legacy = !!original && segments.some(([key]) => !original[key]?.trim())
  const addressChanged = !original || segments.some(([key]) => form[key].trim() !== (original[key] ?? '').trim())
  const generated = buildCode(form)
  const code = !addressChanged ? original.code : generated || (legacy ? original.code : '')
  const addressError = legacy && addressChanged && !generated
    ? '改址时请补齐全部分段，或恢复原地址以保留手写编码。'
    : Array.from(code).length > 20 ? '库位编码不能超过 20 个字符，请缩短地址分段。' : ''
  const missing = [
    !form.warehouseId && '选择仓库',
    !legacy && missingSegments.length > 0 && '填写「' + missingSegments.join('、') + '」',
  ].filter(Boolean).join('并')
  const capacityError = capacity !== null && (!/^\d+$/.test(capacity.trim()) || Number(capacity) > 4294967295)
    ? '请输入 0 到 4294967295 之间的整数。' : ''
  const invalidVersion = original?.editVersion !== undefined
    && (typeof original.editVersion !== 'string' || !/^[a-f0-9]{64}$/.test(original.editVersion))
  const formError = invalidVersion ? '版本信息不完整，请刷新后重新打开库位。'
    : ![1, 2].includes(form.status) ? '库位状态无效，请核对启停状态。' : ''
  const ready = Boolean(code && !missing && !addressError && !capacityError && !formError)
  return { code, legacy, missing, addressError, capacityError, formError, ready }
}

export function locationCommand(form: LocationDraft): UpdateLocationParams {
  const { original, capacity, name, remark, ...rest } = form
  const { ready, code } = inspectLocation(form)
  if (!ready) throw new Error('请核对库位资料')
  return {
    ...rest, code,
    ...(original?.name === undefined && !name ? {} : { name }),
    ...(original?.remark == null && !remark ? {} : { remark }),
    ...(capacity === null ? {} : { capacity: Number(capacity) }),
    ...(original?.editVersion ? { expectedVersion: original.editVersion } : {}),
  }
}
