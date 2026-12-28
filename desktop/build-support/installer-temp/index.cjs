'use strict'

// electron-winstaller only calls track() then promisify(mkdir)('si-').
// Delegate lifetime and cleanup to the same temp-file manager used by electron-builder.
const { TmpDir } = require('temp-file')
let tracked
exports.track = () => { tracked ??= new TmpDir('electron-winstaller') }
exports.mkdir = (prefix, callback) => {
  if (!tracked || !/^[a-zA-Z0-9_-]+$/.test(prefix)) {
    callback(new Error('无效的安装包临时目录请求'))
    return
  }
  tracked.createTempDir({ prefix }).then(dir => callback(null, dir), callback)
}
