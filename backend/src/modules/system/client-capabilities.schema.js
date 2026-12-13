'use strict'

const { z } = require('zod')

const CLIENT_CAPABILITIES_VERSION = 1

// 本服务必须完整声明能力，兼容其他版本响应由客户端解码时处理。
const clientCapabilitiesSchema = z.strictObject({
  schemaVersion: z.literal(CLIENT_CAPABILITIES_VERSION),
  sharedPdaWarehouse: z.boolean(),
  disabledPdaDelete: z.boolean(),
  printerAreas: z.boolean(),
})

module.exports = { CLIENT_CAPABILITIES_VERSION, clientCapabilitiesSchema }
