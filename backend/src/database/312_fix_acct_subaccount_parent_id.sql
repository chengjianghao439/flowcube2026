-- 修复 206_fixed_assets / 208_hr_payroll 预置二级科目缺失 parent_id 的问题（幂等条件式订正）
-- 注意：6602「管理费用」仍被费用报销（expense_pay）直接记账，故仅回填子科目 parent_id，保持 6602.is_leaf = 1。

UPDATE acct_accounts child
JOIN acct_accounts parent
  ON parent.company_id = child.company_id
 AND parent.code = '2211'
 AND parent.deleted_at IS NULL
SET child.parent_id = parent.id
WHERE child.code IN ('221101', '221102')
  AND child.parent_id IS NULL
  AND child.deleted_at IS NULL;

UPDATE acct_accounts child
JOIN acct_accounts parent
  ON parent.company_id = child.company_id
 AND parent.code = '2241'
 AND parent.deleted_at IS NULL
SET child.parent_id = parent.id
WHERE child.code IN ('224101', '224102')
  AND child.parent_id IS NULL
  AND child.deleted_at IS NULL;

UPDATE acct_accounts child
JOIN acct_accounts parent
  ON parent.company_id = child.company_id
 AND parent.code = '6602'
 AND parent.deleted_at IS NULL
SET child.parent_id = parent.id
WHERE child.code IN ('660201', '660202', '660203')
  AND child.parent_id IS NULL
  AND child.deleted_at IS NULL;
