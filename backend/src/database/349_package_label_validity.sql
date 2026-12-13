-- 箱贴失效不改变已确认的打印结果，也不替换原请求键。未领取即取消使用状态 5。
SET @package_label_ddl = IF(NOT EXISTS (
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'print_jobs' AND COLUMN_NAME = 'package_label_invalidated_at'
), 'ALTER TABLE print_jobs ADD COLUMN package_label_invalidated_at DATETIME NULL COMMENT ''箱贴失效时间''', 'SELECT 1');
PREPARE package_label_stmt FROM @package_label_ddl;
EXECUTE package_label_stmt;
DEALLOCATE PREPARE package_label_stmt;

-- 旧入口能给未封箱和已作废箱子登记任务。只撤销尚未领取的任务，保留历史结果与领取证据。
UPDATE print_jobs j
JOIN packages p ON p.id = j.ref_id
SET j.package_label_invalidated_at = NOW(),
    j.status = IF(j.status IN (0, 4), 5, j.status),
    j.updated_at = j.updated_at
WHERE j.ref_type = 'package' AND (j.job_type = 'package_label' OR j.job_type IS NULL)
  AND p.status IN (1, 3) AND j.package_label_invalidated_at IS NULL;
