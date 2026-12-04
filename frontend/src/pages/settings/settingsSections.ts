import type { SettingItem } from '@/api/settings'

export const COMPANY_BASIC_KEYS = [
  'company_name',
  'company_short_name',
  'company_tax_no',
  'company_legal_person',
  'company_intro',
] as const

export const COMPANY_CONTACT_KEYS = [
  'company_contact',
  'company_phone',
  'company_email',
  'company_website',
  'company_address',
] as const

export const COMPANY_FINANCE_KEYS = [
  'company_bank_name',
  'company_bank_account',
  'company_invoice_note',
] as const

export const PRICE_RATE_KEYS = [
  'price_rate_a',
  'price_rate_b',
  'price_rate_c',
  'price_rate_d',
] as const

export const BUSINESS_PARAM_KEYS = [
  'default_warehouse',
  ...PRICE_RATE_KEYS,
] as const

export type CompanySectionId = 'company_basic' | 'company_contact' | 'company_finance' | 'business'

export interface SettingsSection {
  id: CompanySectionId
  title: string
  items: SettingItem[]
}

const BASIC_SET = new Set<string>(COMPANY_BASIC_KEYS)
const CONTACT_SET = new Set<string>(COMPANY_CONTACT_KEYS)
const FINANCE_SET = new Set<string>(COMPANY_FINANCE_KEYS)
const BUSINESS_SET = new Set<string>(BUSINESS_PARAM_KEYS)

const ORDER_INDEX = new Map<string, number>([
  ...COMPANY_BASIC_KEYS,
  ...COMPANY_CONTACT_KEYS,
  ...COMPANY_FINANCE_KEYS,
  ...BUSINESS_PARAM_KEYS,
].map((key, idx) => [key, idx]))

/**
 * 将企业信息与精简后的业务参数分组：
 * - 剔除 image / timestamp（Logo 走独立上传接口）；
 * - 业务参数只保留默认仓库（default_warehouse）与 A/B/C/D 加价比例（price_rate_a..d），
 *   单据编号与其余无用参数不展示；
 * - 任何未来新增的 `company_*` 键归入「工商基础信息」，保留原始 key/label/value 契约。
 */
export function groupSettings(items: SettingItem[]): SettingsSection[] {
  const sections: SettingsSection[] = [
    { id: 'company_basic', title: '工商基础信息', items: [] },
    { id: 'company_contact', title: '联系与地址', items: [] },
    { id: 'company_finance', title: '开票与银行信息', items: [] },
    { id: 'business', title: '业务参数', items: [] },
  ]

  for (const item of items) {
    if (item.type === 'image' || item.type === 'timestamp') continue
    if (BASIC_SET.has(item.key_name)) {
      sections[0].items.push(item)
    } else if (CONTACT_SET.has(item.key_name)) {
      sections[1].items.push(item)
    } else if (FINANCE_SET.has(item.key_name)) {
      sections[2].items.push(item)
    } else if (BUSINESS_SET.has(item.key_name)) {
      sections[3].items.push(item)
    } else if (item.key_name.startsWith('company_')) {
      sections[0].items.push(item)
    }
  }

  for (const section of sections) {
    section.items.sort((a, b) => (ORDER_INDEX.get(a.key_name) ?? 999) - (ORDER_INDEX.get(b.key_name) ?? 999))
  }

  return sections.filter(section => section.items.length > 0)
}
