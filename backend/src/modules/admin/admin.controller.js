const AppError = require('../../utils/AppError')

// 管理员补录上架已下线：所有实物上架必须由有效绑定的 PDA 经「扫码上架」执行，
// 不再允许 ERP 或管理员工具绕过 PDA 设备会话直接把容器转为在库。
async function putaway(_req, _res, next) {
  return next(new AppError(
    '管理员补录上架已关闭：实物上架必须使用已绑定的 PDA 经「扫码上架」完成',
    410,
    'ADMIN_PUTAWAY_DEPRECATED',
  ))
}

module.exports = {
  putaway,
}
