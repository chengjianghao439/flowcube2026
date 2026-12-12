const AppError = require('../../utils/AppError')

// 历史面单也可能用 package 关联箱子。只有箱贴和未记录用途的早期箱贴参与封箱核对。
const PACKAGE_LABEL_SQL = "ref_type = 'package' AND (job_type = 'package_label' OR job_type IS NULL)"
const CURRENT_PACKAGE_LABEL_SQL = `${PACKAGE_LABEL_SQL} AND package_label_invalidated_at IS NULL`

function isPackageLabel(job) {
  return job.ref_type === 'package' && (job.job_type === 'package_label' || job.job_type == null)
}

function printJobType(row) {
  return isPackageLabel(row) ? 'package_label' : row.job_type
}

// 两个补打入口、释放、重试和列表共用。幂等回放只读原回执，须由调用方先复核范围。
function packageLabelBlockReason(status, invalidatedAt = null) {
  if (Number(status) === 3) return '箱子已作废'
  if (Number(status) !== 2) return '请先完成封箱'
  if (invalidatedAt != null) return '原箱贴已失效，请使用重新封箱后的记录'
  return null
}

function assertPackageSealed(status) {
  const reason = packageLabelBlockReason(status)
  if (reason) throw new AppError(reason, 400, 'PACKAGE_NOT_FINISHED')
}

// 调用方已在同一事务内依次锁定仓库任务和箱。状态 0、4 未领取，只取消这些任务。
// 已领取的保留令牌让电脑回报原结果。失效标记使它无论何时回报都不能抵作新箱贴。
async function invalidatePackageLabels(conn, packageIds) {
  if (!packageIds.length) return
  await conn.query(
    `UPDATE print_jobs
     SET package_label_invalidated_at = NOW(), status = IF(status IN (0, 4), 5, status), updated_at = updated_at
     WHERE ${CURRENT_PACKAGE_LABEL_SQL} AND ref_id IN (?)`,
    [packageIds],
  )
}

async function reopenPackage(conn, packageId) {
  await conn.query('UPDATE packages SET status=1, ship_verified_at=NULL, ship_verified_by=NULL WHERE id=?', [packageId])
  await invalidatePackageLabels(conn, [packageId])
}

module.exports = {
  PACKAGE_LABEL_SQL, CURRENT_PACKAGE_LABEL_SQL, isPackageLabel, printJobType, packageLabelBlockReason,
  assertPackageSealed, invalidatePackageLabels, reopenPackage,
}
