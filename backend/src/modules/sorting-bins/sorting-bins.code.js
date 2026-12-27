'use strict'
const AppError = require('../../utils/AppError')

// 校验最终打印与扫码使用的格号，不修改旧记录或中间空格。
function assertSortingBinCode(value) {
  const code = String(value ?? '')
  if (!code) throw new AppError('分拣格编号为空，无法生成条码', 400, 'SORTING_BIN_CODE_EMPTY')
  if (code !== code.trim()) {
    throw new AppError('分拣格编号前后有空白，无法准确扫码，请核对原编号', 400, 'SORTING_BIN_CODE_AMBIGUOUS')
  }
  return code
}

module.exports = { assertSortingBinCode }
