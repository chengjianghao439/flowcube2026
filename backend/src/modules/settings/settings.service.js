const { createHash } = require('node:crypto')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { buildBeijingTimestamp, parseImageDataUrl } = require('../../utils/imageUpload')

/**
 * 可维护的企业信息与业务参数白名单（按展示顺序排列）。
 *
 * 2026-12-04 架构拆分：
 * - 单据编号前缀（code_prefix_*）与库存预警阈值、收货超时阈值、采购审批阈值等无用/内部参数
 *   不再对外展示、也不接受通过设置页写入；
 * - 数据库内仍保留历史行（不物理 DELETE），确保 codeGenerator.js 等后端读库逻辑继续保持
 *   既有单号连续性且随时可回滚；
 * - 业务参数仅保留默认仓库（default_warehouse）与 A/B/C/D 四档加价率（price_rate_a..d）。
 */
const MANAGED_COMPANY_KEYS = [
  'company_name',
  'company_short_name',
  'company_tax_no',
  'company_legal_person',
  'company_contact',
  'company_phone',
  'company_email',
  'company_website',
  'company_address',
  'company_bank_name',
  'company_bank_account',
  'company_intro',
  'company_invoice_note',
]

const MANAGED_BUSINESS_KEYS = [
  'default_warehouse',
  'price_rate_a',
  'price_rate_b',
  'price_rate_c',
  'price_rate_d',
]

const MANAGED_SPECIAL_KEYS = [
  'company_logo',
  'company_logo_updated_at',
]

const VISIBLE_SETTING_ORDER = [
  ...MANAGED_COMPANY_KEYS,
  ...MANAGED_BUSINESS_KEYS,
  ...MANAGED_SPECIAL_KEYS,
]

const VISIBLE_SETTING_KEYS = new Set(VISIBLE_SETTING_ORDER)
const PRICE_RATE_KEYS = new Set(['price_rate_a', 'price_rate_b', 'price_rate_c', 'price_rate_d'])
const TEXTAREA_KEYS = new Set(['company_intro', 'company_invoice_note'])

async function getAll() {
  const [rows] = await pool.query(
    "SELECT key_name, IF(key_name='company_logo', '', value) AS value, label, type, remark FROM sys_settings ORDER BY id ASC"
  )
  const orderIndex = new Map(VISIBLE_SETTING_ORDER.map((k, idx) => [k, idx]))
  const visibleRows = rows
    .filter(r => VISIBLE_SETTING_KEYS.has(r.key_name))
    .sort((a, b) => (orderIndex.get(a.key_name) ?? 999) - (orderIndex.get(b.key_name) ?? 999))
  const map = {}
  visibleRows.forEach(r => { map[r.key_name] = { value: r.value, label: r.label, type: r.type, remark: r.remark } })
  // company_logo 的 value 是 base64 data URL（可达 ~2.8MB），不进列表响应——
  // 前端读 logo 走专门的 /settings/logo（元数据）+ /settings/logo/image（图片流），
  // 这里把 value 置空只保留 meta，避免页面一次拉动几 MB。
  const list = visibleRows.map(r => (r.key_name === 'company_logo' ? { ...r, value: '' } : r))
  const mapSafe = {}
  Object.entries(map).forEach(([k, v]) => { mapSafe[k] = k === 'company_logo' ? { ...v, value: '' } : v })
  return { list, map: mapSafe }
}

/**
 * 批量保存设置项。必须在事务里：这是「一个表单一次提交」的语义，
 * 逐条裸更新时中途失败会存下半套设置——用户看到的是保存失败，实际前几项已经生效了。
 *
 * 安全（2026-08-22 加固）：key 白名单——只允许更新系统声明的设置键，
 * 防持 settings.update 权限者塞任意 key_name（如把审批阈值置 0 关闭审批）。
 * 白名单 = 当前 sys_settings 表里已有的键；新增键需走迁移 seed。
 * 2026-08-25 再收紧：type='image'/'timestamp' 的键（公司 Logo）禁止走本批量接口——
 * 它们有独立的校验链路（POST /settings/logo 的位图魔术字节校验，禁用 SVG），
 * 且基础参数表单一次提交会把整组键（含 logo 键的空值）打进来，不拦会误清 Logo。
 */
async function updateMany(updates) {
  const entries = Object.entries(updates || {})
  if (!entries.length) return
  const [knownRows] = await pool.query('SELECT key_name, type FROM sys_settings')
  const knownKeys = new Set(knownRows.map(r => r.key_name))
  const specialTypes = new Set(knownRows.filter(r => r.type === 'image' || r.type === 'timestamp').map(r => r.key_name))
  specialTypes.add('company_logo_version')
  for (const [key] of entries) {
    if (!knownKeys.has(key)) {
      throw new AppError(`未知设置项：${key}`, 400, 'SETTINGS_KEY_NOT_ALLOWED')
    }
    if (specialTypes.has(key)) {
      throw new AppError(`设置项 ${key} 有独立上传/时间戳管理，请勿通过此处修改`, 400, 'SETTINGS_KEY_SPECIAL')
    }
  }
  // 已下线/历史兼容键（如单据编号前缀等）静默忽略而不是报错，避免旧客户端提交整体失败。
  const writableEntries = entries.filter(([key]) => VISIBLE_SETTING_KEYS.has(key) && !specialTypes.has(key))
  if (!writableEntries.length) return

  const normalizedEntries = []
  for (const [key, rawValue] of writableEntries) {
    const strVal = rawValue == null ? '' : String(rawValue).trim()
    const maxLen = TEXTAREA_KEYS.has(key) ? 500 : 200
    if (strVal.length > maxLen) {
      throw new AppError(`设置项 ${key} 长度不能超过 ${maxLen} 个字符`, 400, 'SETTINGS_VALUE_TOO_LONG')
    }
    if (key === 'company_email' && strVal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(strVal)) {
      throw new AppError('企业联系邮箱格式不正确', 400, 'SETTINGS_EMAIL_INVALID')
    }
    if (PRICE_RATE_KEYS.has(key)) {
      const num = Number(strVal)
      if (strVal === '' || !Number.isFinite(num) || num < 0 || num > 1000) {
        throw new AppError('加价比例需为 0 至 1000 之间的有效数字', 400, 'SETTINGS_PRICE_RATE_INVALID')
      }
      normalizedEntries.push([key, String(num)])
      continue
    }
    if (key === 'default_warehouse') {
      if (strVal === '') {
        normalizedEntries.push([key, ''])
        continue
      }
      const wid = Number(strVal)
      if (!Number.isInteger(wid) || wid <= 0) {
        throw new AppError('默认仓库无效，请重新选择', 400, 'SETTINGS_WAREHOUSE_INVALID')
      }
      const [whRows] = await pool.query(
        'SELECT id FROM inventory_warehouses WHERE id = ? AND deleted_at IS NULL AND is_active = 1 LIMIT 1',
        [wid],
      )
      if (!whRows.length) {
        throw new AppError('所选默认仓库不存在或已停用', 400, 'SETTINGS_WAREHOUSE_INVALID')
      }
      normalizedEntries.push([key, String(wid)])
      continue
    }
    normalizedEntries.push([key, strVal])
  }

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    for (const [key, value] of normalizedEntries) {
      await conn.query('UPDATE sys_settings SET value=? WHERE key_name=?', [value, key])
    }
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// ─── 品牌 Logo ────────────────────────────────────────────────────────────

// base64 上限：前端限制 2MB 文件 → base64 ≈ 2.8MB + data URL 前缀，留 2 倍余量
const LOGO_DATA_URL_MAX_LENGTH = 12 * 1024 * 1024

function logoContentVersion(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * 读取公司 Logo 元数据（公开接口，登录页/PDA 未登录也需展示）。
 *
 * 返回 { url, updatedAt }：
 * - 保留旧版 v 时间戳，新上传的图片再附内容版本，区分同一秒内的两次替换。
 * - 未上传（空值）返回 url:''，前端回退默认图标+文字。
 * 图片二进制由 getLogoImage 输出；本端点只给 <img src> 用的 URL 与 React Query 的查询值。
 */
async function getLogo() {
  // 一次取回时间和版本。旧版尚无摘要，或图片比版本记录更新时，只判断是否有图。
  const [[row]] = await pool.query(
    `SELECT (SELECT value FROM sys_settings WHERE key_name='company_logo_updated_at') AS stamp,
            COALESCE(
              (SELECT NULLIF(v.value, '') FROM sys_settings v
                 JOIN sys_settings img ON img.key_name='company_logo' AND img.updated_at <= v.updated_at
                   AND OCTET_LENGTH(img.value)>0
                WHERE v.key_name='company_logo_version'),
              (SELECT '' FROM sys_settings WHERE key_name='company_logo' AND OCTET_LENGTH(value)>0)
            ) AS logo_version`
  )
  const updatedAt = row.stamp || null
  if (row.logo_version == null) return { url: '', updatedAt }
  const v = updatedAt ? encodeURIComponent(updatedAt) : ''
  const content = /^[a-f0-9]{64}$/.test(row.logo_version) ? `&h=${row.logo_version}` : ''
  return { url: `/api/settings/logo/image?v=${v}${content}`, updatedAt }
}

/**
 * 返回 Logo 的真实二进制 response（不挂 authMiddleware，见 routes 注释）。
 * 前端 <img> 直接 src 本端点；二进制不能走 successResponse 信封。
 */
async function getLogoImage() {
  const [rows] = await pool.query("SELECT value FROM sys_settings WHERE key_name='company_logo'")
  const dataUrl = rows[0]?.value || ''
  return dataUrl
}

// 只取印在单据上的对外资料，不能把完整设置或开票 / 银行信息交给模板。
async function getPrintCompanyInfo() {
  const keys = ['company_name', 'company_contact', 'company_phone', 'company_address']
  const [rows] = await pool.query('SELECT key_name, value FROM sys_settings WHERE key_name IN (?)', [keys])
  const values = Object.fromEntries(rows.map(row => [row.key_name, String(row.value ?? '').trim().replace(/\s+/g, ' ')]))
  return {
    companyName: values.company_name || '',
    companyContactLine: [values.company_contact, values.company_phone].filter(Boolean).join('　'),
    companyAddress: values.company_address || '',
  }
}

/**
 * 保存公司 Logo（data URL）。
 *
 * 校验与 key 白名单不同：本函数只接受「已通过 controller 图片校验」的 data URL，
 * 这里再兜一道格式与长度防线（service 是 SQL 与业务规则的唯一入口，不能信任入参）。
 * 图片、北京时间（YYYYMMDDHHMMSS）与内容版本一起提交。
 */
async function updateLogo(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    throw new AppError('Logo 数据格式不正确', 400, 'LOGO_INVALID')
  }
  if (dataUrl.length > LOGO_DATA_URL_MAX_LENGTH) {
    throw new AppError('Logo 文件过大', 400, 'LOGO_TOO_LARGE')
  }
  const image = parseImageDataUrl(dataUrl)
  if (!image?.buffer.length) throw new AppError('Logo 数据格式不正确', 400, 'LOGO_INVALID')
  const version = logoContentVersion(image.buffer)
  const [rows] = await pool.query("SELECT key_name FROM sys_settings WHERE key_name='company_logo'")
  if (!rows.length) {
    // 迁移 218 会 seed 该键；此处兜底防「迁移未跑而代码已上线」的部署竞态
    throw new AppError('Logo 设置项不存在：请先执行数据库迁移', 500, 'LOGO_SETTING_MISSING')
  }
  const [tsRows] = await pool.query("SELECT key_name FROM sys_settings WHERE key_name='company_logo_updated_at'")
  const timestamp = buildBeijingTimestamp()
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await conn.query('UPDATE sys_settings SET value=? WHERE key_name=?', [dataUrl, 'company_logo'])
    await conn.query('UPDATE sys_settings SET value=? WHERE key_name=?', [
      tsRows.length ? timestamp : '',
      'company_logo_updated_at',
    ])
    await conn.query(
      `INSERT INTO sys_settings (key_name, value, label, type)
       VALUES ('company_logo_version', ?, 'Logo 内容版本', 'text')
       ON DUPLICATE KEY UPDATE value=?, updated_at=CURRENT_TIMESTAMP`,
      [version, version],
    )
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  getAll,
  updateMany,
  getLogo,
  getLogoImage,
  logoContentVersion,
  getPrintCompanyInfo,
  updateLogo,
  MANAGED_COMPANY_KEYS,
  MANAGED_BUSINESS_KEYS,
  VISIBLE_SETTING_KEYS,
}
