-- 迁移 313：丰富企业信息配置键并补充默认仓库业务参数（幂等）
-- 保持单据前缀等历史行在库内不动（供 codeGenerator 继续运行），由 settings.service 白名单控制前端可见项。

INSERT IGNORE INTO `sys_settings` (`key_name`, `value`, `label`, `type`, `remark`) VALUES
  ('company_name', '', '企业全称', 'text', '营业执照上的企业全称，用于打印单据与对账单抬头'),
  ('company_short_name', '', '企业简称', 'text', '企业日常简短称呼'),
  ('company_tax_no', '', '统一社会信用代码', 'text', '企业税号 / 统一社会信用代码，用于开票与财务对账'),
  ('company_legal_person', '', '法定代表人', 'text', '企业法定代表人姓名'),
  ('company_contact', '', '企业联系人', 'text', '对外业务主要联系人'),
  ('company_phone', '', '联系电话', 'text', '企业客服电话或对外联系电话'),
  ('company_email', '', '联系邮箱', 'text', '企业官方联系与对账邮箱'),
  ('company_website', '', '企业官网', 'text', '企业官方网站地址'),
  ('company_address', '', '企业地址', 'text', '企业注册或主要办公与发货地址'),
  ('company_bank_name', '', '开户银行', 'text', '企业对公收款开户银行名称'),
  ('company_bank_account', '', '银行账号', 'text', '企业对公银行账号'),
  ('company_intro', '', '企业简介', 'textarea', '主营业务范围与企业补充说明'),
  ('company_invoice_note', '', '开票与对账备注', 'textarea', '开票要求、汇款附言等对外补充说明'),
  ('default_warehouse', '', '默认仓库', 'warehouse', '系统默认业务仓库（留空表示不预设默认仓库）'),
  ('price_rate_a', '10', '价格A加价率', 'number', '商品价格A = 进价 × (1 + 该百分比/100)'),
  ('price_rate_b', '20', '价格B加价率', 'number', '商品价格B = 进价 × (1 + 该百分比/100)'),
  ('price_rate_c', '30', '价格C加价率', 'number', '商品价格C = 进价 × (1 + 该百分比/100)'),
  ('price_rate_d', '40', '价格D加价率', 'number', '商品价格D = 进价 × (1 + 该百分比/100)');
