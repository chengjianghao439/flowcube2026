const { builtinLayout } = require('../print-templates/builtin-layouts')

// 仅在没有可用的库内模板时使用，队列中的历史任务继续使用已保存的点阵。
function defaultLabelLayout(type) {
  const id = Number(type)
  if (!Number.isInteger(id) || id < 5 || id > 11) throw new Error('未知标签类型')
  return builtinLayout(id)
}
module.exports = { defaultLabelLayout }
