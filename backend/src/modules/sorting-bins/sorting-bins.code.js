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

// 与 JavaScript trim 的 25 个空白字符一致。按 utf8mb4 字节比较，避免仓库库表的
// 排序规则把普通空格与其他字符判为相等。只看两端，且须在 ORDER BY/LIMIT 前排除。
const EDGE_BYTES = "('', '09', '0A', '0B', '0C', '0D', '20', 'C2A0', 'E19A80', " +
  "'E28080', 'E28081', 'E28082', 'E28083', 'E28084', 'E28085', 'E28086', 'E28087', 'E28088', 'E28089', 'E2808A', " +
  "'E280A8', 'E280A9', 'E280AF', 'E2819F', 'E38080', 'EFBBBF')"
const ASSIGNABLE_CODE_SQL = `HEX(LEFT(code, 1)) NOT IN ${EDGE_BYTES} AND HEX(RIGHT(code, 1)) NOT IN ${EDGE_BYTES}`

module.exports = { assertSortingBinCode, ASSIGNABLE_CODE_SQL }
