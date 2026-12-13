'use strict'

const { z } = require('zod')

const createSchema = z.object({
  deviceName: z.string().trim().min(1, '设备名称不能为空').max(128, '设备名称过长'),
  // 显式 null 表示共用设备，漏传不能默认为共用。
  warehouseId: z.number({ error: '请选择所属仓库或不限仓作业' }).int().positive().nullable(),
})

// 更新时只改传入的字段，省略 warehouseId 沿用锁定行的原仓库。
const updateSchema = createSchema.partial()

const statusSchema = z.object({
  status: z.enum(['active', 'disabled', 'retired'], { error: '设备状态无效' }),
})

module.exports = { createSchema, updateSchema, statusSchema }
