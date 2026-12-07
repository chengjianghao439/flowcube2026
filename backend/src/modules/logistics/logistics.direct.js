'use strict'
const crypto = require('node:crypto')
const { failure } = require('./carrier-adapters/direct-common')

const isDirect = code => ['sf', 'deppon'].includes(code)
const WB_STATUS = Object.freeze({ PENDING: 1, FETCHING: 2, FETCHED: 3, FAILED: 4, VOID: 5, UNKNOWN: 6 })
const WB_STATUS_META = Object.freeze({
  1: { label: '待取号', tone: 'active' },
  2: { label: '取号中', tone: 'warning' },
  3: { label: '已取号', tone: 'success' },
  4: { label: '取号失败', tone: 'danger' },
  5: { label: '已作废', tone: 'draft' },
  6: { label: '下单待核实', tone: 'warning' },
})
function json(value, fallback = null) {
  if (typeof value !== 'string') return value ?? fallback
  try { return JSON.parse(value) } catch { return fallback }
}
const CN_PROVINCES = '河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|台湾'
const CN_AUTONOMOUS = '内蒙古自治区|广西壮族自治区|西藏自治区|宁夏回族自治区|新疆维吾尔自治区|内蒙古|广西|西藏|宁夏|新疆'
const DISTRICTLESS_CITIES = '东莞市?|中山市?|儋州市?|嘉峪关市?|三沙市?'
// 行政区划词元：排除数字及路/街/道/镇/号/栋/工业/小区/园区/商场/超市等详细地址字符，防跨镇吞噬或路名误切
const CITY_TOKEN = '[^\\s\\d市区县路街道号栋室镇乡村楼层商超工业小园]{1}[^\\s\\d路街道号栋室镇乡村楼层商超工业小园]{0,9}(?:市|自治州|地区|盟)'
const COUNTY_TOKEN = '[^\\s\\d路街道号栋室镇乡村楼层商超工业小园]{1,8}(?:区|县|市|旗)'
const PROV_PREFIX = `(?:(?:${CN_PROVINCES})(?:省)?|${CN_AUTONOMOUS}|[^\\s\\d路街道号栋室]{2,8}(?:省|自治区))`

function addressParts(value) {
  const address = String(value || '').trim()
  const sar = address.match(/^(香港|澳门)(?:特别行政区)?\s*(.+)$/)
  if (sar) return { province: `${sar[1]}特别行政区`, city: `${sar[1]}特别行政区`, county: '', address: sar[2] }
  const municipality = address.match(new RegExp(`^(北京|上海|天津|重庆)(?:市)?\\s*(?:\\1市)?\\s*(?:市辖区)?\\s*(${COUNTY_TOKEN})\\s*(.+)$`))
  if (municipality) return { province: municipality[1], city: `${municipality[1]}市`, county: municipality[2], address: municipality[3] }
  // 优先匹配不设区的地级市（东莞、中山、儋州、嘉峪关、三沙），防止详细地址含"工业区/小区/园区"被误吞为区县
  const dlRegex = new RegExp(`^(${PROV_PREFIX})\\s*(${DISTRICTLESS_CITIES})\\s*(.+)$`)
  const dlMatch = address.match(dlRegex)
  if (dlMatch) {
    const city = dlMatch[2].endsWith('市') ? dlMatch[2] : `${dlMatch[2]}市`
    return { province: dlMatch[1], city, county: '', address: dlMatch[3] }
  }
  // 标准省/自治区 + 市 + 区/县 + 详细地址（兼容省略"省"字如"广东深圳市南山区..."）
  const provRegex = new RegExp(`^(${PROV_PREFIX})\\s*(${CITY_TOKEN})\\s*(${COUNTY_TOKEN})\\s*(.+)$`)
  const match = address.match(provRegex)
  if (match) return { province: match[1], city: match[2], county: match[3], address: match[4] }
  // 缺区县但有省+市
  const cityOnlyRegex = new RegExp(`^(${PROV_PREFIX})\\s*(${CITY_TOKEN})\\s*(.+)$`)
  const cityOnly = address.match(cityOnlyRegex)
  if (cityOnly) return { province: cityOnly[1], city: cityOnly[2], county: '', address: cityOnly[3] }
  return { province: '', city: '', county: '', address }
}
function splitPackages(packages) {
  const result = []
  for (let offset = 0; offset < packages.length; offset += 30) result.push(packages.slice(offset, offset + 30))
  return result
}
function credentialBinding(credential) {
  return { appId: credential?.appId || '', mode: credential?.mode || 'sandbox', apiBase: credential?.apiBase || '', queryApiBase: credential?.queryApiBase || '' }
}
function createDirectWorker({ pool, getAdapter, getCredential }) {
  async function process(id) {
    let payload, adapter, lease, lookup = false
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      // 与打包完成保持 task → waybill 的锁顺序，任务取消不能穿过领取窗口。
      const [[owner]] = await conn.query('SELECT warehouse_task_id FROM logistics_waybills WHERE id = ?', [id])
      if (owner?.warehouse_task_id) await conn.query('SELECT id FROM warehouse_tasks WHERE id = ? FOR UPDATE', [owner.warehouse_task_id])
      const [[row]] = await conn.query(
        `SELECT w.*, c.credential_ref, c.monthly_account, c.shipping_product, c.shipping_delivery_type,
                c.waybill_enabled, c.is_active, c.deleted_at AS carrier_deleted,
                wt.status AS task_status, wt.deleted_at AS task_deleted, wt.cancel_requested_at, wt.adjustment_requested_at
         FROM logistics_waybills w LEFT JOIN carriers c ON c.id = w.carrier_id
         LEFT JOIN warehouse_tasks wt ON wt.id = w.warehouse_task_id
         WHERE w.id = ? FOR UPDATE`, [id])
      if (!row || !isDirect(row.platform_code) || ![1, 6].includes(Number(row.status))) { await conn.commit(); return }
      const saved = json(row.direct_request)
      lookup = !!saved || Number(row.status) === 6
      if (!lookup && (!row.waybill_enabled || !row.is_active || row.carrier_deleted || row.cancel_requested_at || row.adjustment_requested_at)) { await conn.commit(); return }
      try {
        adapter = getAdapter(row.platform_code)
        if (!adapter?.lookupOrder) throw failure('该平台没有可用的原单查询接口')
        if (lookup && !saved) throw failure('历史运单缺少下单快照，请在平台核实，不能自动重新下单')
        const credentialRef = saved?.credentialRef || row.credential_ref
        const credential = getCredential(credentialRef)
        if (saved) {
          if (Object.entries(credentialBinding(credential)).some(([key, value]) => saved.binding?.[key] !== value)) throw failure('下单后平台账号或环境已变更，请恢复原凭据组后核实原单')
          payload = { ...saved, credential }
        } else {
          if (![6, 7].includes(Number(row.task_status)) || row.task_deleted) throw failure('任务已取消或需要重新打包，不能按原箱数下单')
          const shipment = json(row.shipment_json, {})
          const packages = shipment.packages || []
          if (!packages.length) throw failure('缺少实际打包件数，请核实打包批次')
          const [live] = await conn.query('SELECT id FROM packages WHERE warehouse_task_id = ? AND status = 2 AND id IN (?)', [row.warehouse_task_id, packages.map(p => p.id)])
          if (live.length !== packages.length || new Set(packages.map(p => Number(p.id))).size !== packages.length) throw failure('打包箱子已变更，请完成重新打包后再下单')
          payload = {
            waybill: { waybillNo: row.waybill_no, freightType: row.freight_type, packageCount: packages.length },
            shipment,
            carrier: { monthlyAccount: row.monthly_account, productCode: shipment.productCode || row.shipping_product, deliveryType: shipment.deliveryType || row.shipping_delivery_type },
            credentialRef, binding: credentialBinding(credential), credential,
          }
          payload.preparedRequest = adapter.prepareOrder(payload)
        }
      } catch (error) {
        await conn.query('UPDATE logistics_waybills SET status = ?, error_message = ?, last_tried_at = NOW(), retry_count = LEAST(retry_count + 1, 250) WHERE id = ?', [lookup ? 6 : 4, error.uncertain === false ? error.message.slice(0, 500) : '下单配置不完整，请检查承运商和寄收件资料', id])
        await conn.commit()
        return
      }
      lease = crypto.randomUUID()
      const { credential: _credential, ...snapshot } = payload
      // 保存可重放的原始业务报文，不含 appKey/checkword；提交后才允许外部 HTTP。
      await conn.query(`UPDATE logistics_waybills SET direct_request = ?, request_key = ?, status = 2,
        last_tried_at = NOW(), error_message = NULL WHERE id = ?`, [JSON.stringify(snapshot), lease, id])
      await conn.commit()
    } catch (error) {
      await conn.rollback()
      throw error
    } finally { conn.release() }

    try {
      const result = await (lookup ? adapter.lookupOrder(payload) : adapter.createOrder(payload))
      // 凭 lease CAS：过期 worker 不覆盖人工操作或后续恢复结果。
      await pool.query(`UPDATE logistics_waybills SET status = 3, tracking_no = ?, tracking_numbers = ?,
        error_message = NULL, print_data_ref = 'official_platform'
        WHERE id = ? AND status = 2 AND request_key = ?`, [result.trackingNo, JSON.stringify(result.trackingNos), id, lease])
    } catch (error) {
      // 一旦快照提交，任何异常都只查原单，包括本地回写失败与进程恢复。
      await pool.query(`UPDATE logistics_waybills SET status = ?, error_message = ?, retry_count = LEAST(retry_count + 1, 250)
        WHERE id = ? AND status = 2 AND request_key = ?`, [6, error.uncertain === true ? error.message.slice(0, 500) : '下单结果尚未核实，请查询原单，系统不会重复提交', id, lease])
    }
  }
  async function run() {
    await pool.query(`UPDATE logistics_waybills SET status = 6, request_key = NULL,
      error_message = '下单进程中断，等待查询原单', retry_count = LEAST(retry_count + 1, 250)
      WHERE platform_code IN ('sf','deppon') AND status = 2 AND last_tried_at < NOW() - INTERVAL 120 SECOND`)
    const [rows] = await pool.query(`SELECT w.id FROM logistics_waybills w LEFT JOIN carriers c ON c.id = w.carrier_id
      LEFT JOIN warehouse_tasks wt ON wt.id = w.warehouse_task_id
      WHERE w.platform_code IN ('sf','deppon') AND
      ((w.status = 1 AND c.waybill_enabled = 1 AND c.is_active = 1 AND c.deleted_at IS NULL
         AND wt.status IN (6,7) AND wt.deleted_at IS NULL AND wt.cancel_requested_at IS NULL AND wt.adjustment_requested_at IS NULL)
       OR (w.status = 6 AND w.retry_count < 5 AND (w.last_tried_at IS NULL OR w.last_tried_at < NOW() - INTERVAL 60 SECOND)))
      ORDER BY w.id LIMIT 20`)
    for (const row of rows) await process(row.id)
  }
  return { process, run }
}
module.exports = { isDirect, WB_STATUS, WB_STATUS_META, json, addressParts, splitPackages, createDirectWorker }
