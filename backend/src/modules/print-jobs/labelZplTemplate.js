// 沿用打印任务的事务连接。画布经光栅服务绘制，手写指令只替换一次变量。
const { pool } = require('../../config/db')
const { findDefaultLabel } = require('../print-templates/print-templates.service')
const { renderLabelAsync } = require('./labelRasterService')
const {
  applyZplTemplate,
  sanitizeZplValue,
  generateZplFromElements,
  MM_TO_DOT,
} = require('./labelZpl')

async function getLabelZplFromDefaultTemplate(templateType, vars, db = pool) {
  const template = await findDefaultLabel(Number(templateType), db)
  if (!template) return null
  const { layout, paperSize } = template
  if (layout.format === 'zpl') return applyZplTemplate(layout.body.trim(), vars)
  return (await renderLabelAsync({ layout, data: vars, paperSize, preview: false })).zpl
}

module.exports = {
  applyZplTemplate,
  sanitizeZplValue,
  generateZplFromElements,
  getLabelZplFromDefaultTemplate,
  MM_TO_DOT,
}
