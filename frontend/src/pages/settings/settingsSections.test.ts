import { expect, test } from 'vitest'
import type { SettingItem } from '@/api/settings'
import { groupSettings } from './settingsSections'

const setting = (key_name: string, value: string | null, type = 'text'): SettingItem => ({
  key_name,
  value,
  type,
  label: key_name,
  remark: null,
})

test('公司信息与业务参数按固定分组归类，并自动屏蔽单据编号与停用项', () => {
  const items = [
    setting('company_name', '极序供应链有限公司'),
    setting('company_phone', '400-800-9900'),
    setting('company_bank_name', '招商银行'),
    setting('default_warehouse', '21', 'warehouse'),
    setting('price_rate_a', '15', 'number'),
    // 历史单据编号前缀与已移除的业务参数不应出现在公司信息表单
    setting('code_prefix_sale', 'SL'),
    setting('low_stock_threshold', '10', 'number'),
    setting('inbound_putaway_timeout_hours', '48', 'number'),
    setting('purchase_approval_threshold', '5000', 'number'),
    setting('future_rule', '1'),
  ]
  const groups = groupSettings(items)
  expect(groups.map(g => g.id)).toEqual(['company_basic', 'company_contact', 'company_finance', 'business'])
  expect(groups.find(g => g.id === 'company_basic')?.items.map(i => i.key_name)).toEqual(['company_name'])
  expect(groups.find(g => g.id === 'company_contact')?.items.map(i => i.key_name)).toEqual(['company_phone'])
  expect(groups.find(g => g.id === 'company_finance')?.items.map(i => i.key_name)).toEqual(['company_bank_name'])
  expect(groups.find(g => g.id === 'business')?.items.map(i => i.key_name)).toEqual(['default_warehouse', 'price_rate_a'])
})

test('Logo 与时间戳等独立托管项不会进入常规表单，空分组会被省略', () => {
  expect(
    groupSettings([
      setting('company_logo', 'private-image', 'image'),
      setting('company_logo_updated_at', 'now', 'timestamp'),
      setting('code_prefix_purchase', 'PC'),
    ]),
  ).toEqual([])
  expect(groupSettings([setting('price_rate_b', '25', 'number')])).toEqual([
    { id: 'business', title: '业务参数', items: [setting('price_rate_b', '25', 'number')] },
  ])
})
