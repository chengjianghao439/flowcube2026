const { createSnapshotCache } = require('./inventory.snapshot-cache')
const AppError = require('../../utils/AppError')

function restart() {
  return new AppError('列表已失效，请刷新后重新加载', 409, 'PROCUREMENT_SNAPSHOT_RESTART')
}

/** 仅供只读采购预览分页；保留序列化 Buffer，避免缓存整棵可变业务对象。 */
function createProcurementSnapshots(options) {
  const cache = createSnapshotCache(options, {
    restart,
    tooLarge: () => new AppError('结果过多，请缩小筛选范围后重试', 413, 'PROCUREMENT_PREVIEW_TOO_LARGE'),
  })
  function save(binding, result) {
    const payload = Buffer.from(JSON.stringify({ binding, result }))
    return cache.save([payload], result.list.length)
  }
  function read(snapshotId, binding) {
    const { parts, expiresAt } = cache.read(snapshotId)
    const stored = JSON.parse(parts[0].toString())
    if (stored.binding !== binding) throw restart()
    return { result: stored.result, expiresAt }
  }
  return { save, read, prune: cache.prune }
}

module.exports = { createProcurementSnapshots, restart }
