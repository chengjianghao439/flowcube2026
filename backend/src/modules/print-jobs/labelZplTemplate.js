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

async function renderTemplate(template, vars) {
  if (!template) return null
  const { layout, paperSize } = template
  if (layout.format === 'zpl') return applyZplTemplate(layout.body.trim(), vars)
  return (await renderLabelAsync({ layout, data: vars, paperSize, preview: false })).zpl
}

async function getLabelZplFromDefaultTemplate(templateType, vars, db = pool) {
  return renderTemplate(await findDefaultLabel(Number(templateType), db), vars)
}

// 每个批次创建一个渲染函数。只在首张可印标签上取模板，不跨请求缓存布局或标签内容。
function createDefaultLabelRenderer(templateType, db) {
  let pending
  return async vars => {
    pending ??= findDefaultLabel(Number(templateType), db)
    return renderTemplate(await pending, vars)
  }
}

module.exports = {
  applyZplTemplate,
  sanitizeZplValue,
  generateZplFromElements,
  getLabelZplFromDefaultTemplate,
  createDefaultLabelRenderer,
  MM_TO_DOT,
}
