'use strict'

const { createHash } = require('node:crypto')
const AppError = require('../../utils/AppError')

const segments = ['zone', 'aisle', 'rack', 'level', 'position']

// 只根据可编辑资料和库位身份比较。条码数量变化不应使一张正在填写的表单失效。
function editVersion(row) {
  const fields = [row.id, row.warehouse_id, row.code, ...segments.map(key => row[key]),
    row.name, row.capacity, row.status, row.remark]
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

function text(value, label, max) {
  if (typeof value !== 'string' || Array.from(value).length > max) {
    throw new AppError(label + '应为不超过 ' + max + ' 个字符的文本', 400)
  }
  return value
}

function unsigned(value, label) {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
  if (!Number.isSafeInteger(n) || n < 0 || n > 4294967295) throw new AppError(label + '必须是 0 至 4294967295 的整数', 400)
  return n
}

function details(data, previous) {
  const name = data.name === undefined ? previous?.name ?? '' : text(data.name, '库位名称', 100)
  const remark = data.remark === undefined ? (previous ? previous.remark : '') : text(data.remark, '备注', 200)
  const capacity = data.capacity === undefined ? previous?.capacity ?? 0 : unsigned(data.capacity, '容量')
  const status = data.status === undefined ? previous?.status ?? 1 : unsigned(data.status, '库位状态')
  if (![1, 2].includes(status)) throw new AppError('请选择启用或停用', 400)
  return { name, remark, capacity, status }
}

function address(data, editing = false) {
  const raw = segments.map(key => {
    const value = data[key] ?? ''
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : text(value, '库位编码分段', 20).trim()
  })
  const [zone, aisle, rack, level, position] = raw.map((s, i) => i && s ? s.padStart(2, '0') : s)
  const generated = raw.every(Boolean) ? zone + aisle + '-' + rack + '-' + level + position : ''
  const supplied = data.code === undefined ? '' : text(data.code, '库位编码', 20)
  if (editing && supplied && supplied !== generated) return { code: supplied, rack: raw[2], legacy: raw }
  if (!generated) throw new AppError('库位编码字段不完整', 400)
  if (supplied && supplied !== generated) throw new AppError('库位编码与分段不一致', 400)
  return { code: text(generated, '库位编码', 20), zone, aisle, rack, level, position }
}

function applyEdit(data, target, current) {
  if (data.expectedVersion !== undefined) {
    if (typeof data.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(data.expectedVersion)) {
      throw new AppError('库位版本无效，请刷新列表', 400)
    }
    if (data.expectedVersion !== editVersion(current)) throw new AppError('库位资料已变更，请刷新后重新核对', 409, 'LOCATION_CHANGED')
  }
  // 历史手写编码只能在原仓、原码、原分段全部一致时原样保留。补齐五段即可走正常改址流程。
  if (target.legacy) {
    if (current.code !== target.code || Number(current.warehouse_id) !== Number(data.warehouseId)
      || segments.some((key, i) => String(current[key] ?? '').trim() !== target.legacy[i])) {
      throw new AppError('保留原编码时不能修改地址，请补齐全部分段后重试', 400)
    }
    target = current
  }
  return { ...target, ...details(data, current) }
}

module.exports = { editVersion, details, address, applyEdit }
