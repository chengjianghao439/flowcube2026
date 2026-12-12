'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createSchema, updateSchema } = require('../backend/src/modules/pda-devices/pda-devices.schema')
const { clientCapabilitiesSchema } = require('../backend/src/modules/system/client-capabilities.schema')

const output = path.resolve(__dirname, '../frontend/src/generated/device-contracts.ts')

// 只翻译当前三个扁平契约所需的 JSON Schema 子集。不能将 enum 等限制悄悄抹成 string。
function fieldType(field, location) {
  const only = (...keys) => Object.keys(field).every(key => keys.includes(key))
  if (field.type === 'string' && only('type', 'minLength', 'maxLength')) return 'string'
  if (field.type === 'integer' && only('type', 'exclusiveMinimum', 'maximum')) return 'number'
  if (field.type === 'boolean' && only('type')) return 'boolean'
  if (field.type === 'number' && Number.isSafeInteger(field.const) && only('type', 'const')) return String(field.const)
  if (only('anyOf') && field.anyOf?.length === 2) {
    const [value, nullable] = field.anyOf
    if (nullable.type === 'null' && Object.keys(nullable).length === 1) return fieldType(value, location) + ' | null'
  }
  throw new Error('无法生成字段类型 ' + location)
}

function renderType(name, schema, io) {
  const definition = schema.toJSONSchema({ io })
  const { type, properties, required = [] } = definition
  if (type !== 'object' || !properties || definition.additionalProperties ||
      Object.keys(definition).some(key => !['$schema', 'type', 'properties', 'required', 'additionalProperties'].includes(key))) {
    throw new Error('无法生成对象类型 ' + name)
  }
  const fields = Object.entries(properties).map(([key, field]) => {
    if (!/^[a-zA-Z_]\w*$/.test(key) || /secret/i.test(key)) throw new Error('不允许生成该字段，请核对 ' + name)
    const optional = required.includes(key) ? '' : '?'
    return key + optional + ': ' + fieldType(field, name + '.' + key)
  })
  return 'export type ' + name + ' = { ' + fields.join('; ') + ' }'
}

function generateDeviceContracts() {
  return [
    '// 由 node scripts/generate-device-contracts.cjs 生成，请勿手改。',
    '',
    renderType('CreatePdaDevice', createSchema, 'input'),
    renderType('UpdatePdaDevice', updateSchema, 'input'),
    renderType('ClientCapabilities', clientCapabilitiesSchema, 'output'),
    '',
  ].join('\n')
}

function checkDeviceContracts(text) {
  if (text !== generateDeviceContracts()) {
    throw new Error('frontend/src/generated/device-contracts.ts 与后端定义不一致，请执行 node scripts/generate-device-contracts.cjs')
  }
}

if (require.main === module) {
  const args = process.argv.slice(2)
  try {
    if (args.length === 0) {
      fs.writeFileSync(output, generateDeviceContracts())
    } else if (args.length === 1 && args[0] === '--check') {
      checkDeviceContracts(fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : null)
    } else {
      throw new Error('用法 node scripts/generate-device-contracts.cjs [--check]')
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = { renderType, checkDeviceContracts }
