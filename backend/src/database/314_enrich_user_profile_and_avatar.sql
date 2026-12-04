-- 迁移 314：丰富 sys_users 个人资料字段与头像二进制存储（幂等）

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sys_users' AND COLUMN_NAME = 'phone') = 0,
  'ALTER TABLE `sys_users` ADD COLUMN `phone` VARCHAR(30) NULL COMMENT ''联系电话'' AFTER `avatar`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sys_users' AND COLUMN_NAME = 'email') = 0,
  'ALTER TABLE `sys_users` ADD COLUMN `email` VARCHAR(100) NULL COMMENT ''电子邮箱'' AFTER `phone`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sys_users' AND COLUMN_NAME = 'job_title') = 0,
  'ALTER TABLE `sys_users` ADD COLUMN `job_title` VARCHAR(60) NULL COMMENT ''岗位/职务'' AFTER `email`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sys_users' AND COLUMN_NAME = 'bio') = 0,
  'ALTER TABLE `sys_users` ADD COLUMN `bio` VARCHAR(200) NULL COMMENT ''个人简介'' AFTER `job_title`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sys_users' AND COLUMN_NAME = 'avatar_data') = 0,
  'ALTER TABLE `sys_users` ADD COLUMN `avatar_data` MEDIUMTEXT NULL COMMENT ''头像图片 base64 data URL'' AFTER `bio`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sys_users' AND COLUMN_NAME = 'avatar_updated_at') = 0,
  'ALTER TABLE `sys_users` ADD COLUMN `avatar_updated_at` VARCHAR(20) NULL COMMENT ''头像更新时间戳（缓存刷新用）'' AFTER `avatar_data`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;
