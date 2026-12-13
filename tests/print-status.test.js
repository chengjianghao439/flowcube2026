#!/usr/bin/env node
'use strict'

/**
 * 打印任务状态判定纯函数测试（无需 DB）。
 *   node tests/print-status.test.js
 *
 * 重点锁住两类「停滞」的归一：TTL 到期与打印客户端失联回收，
 * 对用户都应表现为「超时待确认」而不是普通打印失败 —— 后者会诱导人工重打导致重复出纸。
 */

const path = require('path')
const assert = require('assert')

// 纯函数测试：仅为满足 config/env 的启动校验，不参与任何鉴权
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-not-used-for-auth-0123456789'

const {
  STATUS,
  EXPIRE_MESSAGE,
  CLIENT_OFFLINE_MESSAGE,
  isStalledErrorMessage,
  parseListStatus,
  parsePriority,
  deriveGenericBarcodeStatus,
  deriveInboundBarcodeStatus,
  normalizeBarcodeRecordStatus,
  assertCanCompleteLocalDesktop,
  clientOfflineReclaimSeconds,
} = require(path.resolve(__dirname, '../backend/src/modules/print-jobs/print-jobs.status'))
const { buildPrintStatus, deriveInboundPrintJobState, buildInboundPrintBatches } = require('../backend/src/modules/inbound-tasks/inbound-tasks.status')

const results = []
let failures = 0
function check(desc, fn) {
  try { fn(); results.push(`  ✓ ${desc}`) }
  catch (e) { failures += 1; results.push(`  ✗ ${desc}\n      ${e.message}`) }
}

// ── 停滞消息归一 ────────────────────────────────────────────────────────────
check('TTL 到期与客户端失联回收都识别为停滞', () => {
  assert.strictEqual(isStalledErrorMessage(EXPIRE_MESSAGE), true)
  assert.strictEqual(isStalledErrorMessage(CLIENT_OFFLINE_MESSAGE), true)
})
check('真实打印错误不算停滞（应显示为打印失败，可人工重试）', () => {
  assert.strictEqual(isStalledErrorMessage('打印机缺纸'), false)
  assert.strictEqual(isStalledErrorMessage(''), false)
  assert.strictEqual(isStalledErrorMessage(null), false)
  assert.strictEqual(isStalledErrorMessage(undefined), false)
})
check('两类停滞消息文本不同，便于排障时分辨原因', () => {
  assert.notStrictEqual(EXPIRE_MESSAGE, CLIENT_OFFLINE_MESSAGE)
})

// ── 条码记录状态派生 ────────────────────────────────────────────────────────
check('客户端失联回收的任务 → 超时待确认（而非打印失败）', () => {
  const d = deriveGenericBarcodeStatus({ status: STATUS.FAILED, error_message: CLIENT_OFFLINE_MESSAGE })
  assert.strictEqual(d.statusKey, 'timeout')
  assert.strictEqual(d.printStateLabel, '超时待确认')
})
check('TTL 到期的任务 → 超时待确认', () => {
  const d = deriveGenericBarcodeStatus({ status: STATUS.FAILED, printer_id: 1, error_message: EXPIRE_MESSAGE })
  assert.strictEqual(d.statusKey, 'timeout')
})
check('普通失败仍为打印失败', () => {
  const d = deriveGenericBarcodeStatus({ status: STATUS.FAILED, error_message: '打印机缺纸' })
  assert.strictEqual(d.statusKey, 'failed')
})
check('未配置打印机与真正超时分开，入库/出库/物流采用相同派生', () => {
  for (const derive of [deriveInboundBarcodeStatus, deriveGenericBarcodeStatus]) {
    const base = { status: STATUS.FAILED, print_status: STATUS.FAILED, printer_id: null, error_message: EXPIRE_MESSAGE }
    assert.deepStrictEqual(derive(base), { statusKey: 'unassigned', printStateLabel: '未配置打印机' })
    assert.strictEqual(derive({ ...base, printer_id: 1 }).statusKey, 'timeout')
    assert.strictEqual(derive({ ...base, printer_id: undefined }).statusKey, 'timeout', '旧调用方未查询设备归属时不得反推为无设备')
    assert.strictEqual(derive({ ...base, error_message: CLIENT_OFFLINE_MESSAGE }).statusKey, 'timeout')
    assert.strictEqual(derive({ ...base, error_message: 'label render failed: LABEL_RENDER_INVALID' }).statusKey, 'failed')
  }
  assert.strictEqual(normalizeBarcodeRecordStatus('unassigned'), 'unassigned')
})
check('入库取消优先，真正排队/打印超时仍待人工确认', () => {
  assert.strictEqual(deriveInboundBarcodeStatus({ print_status: STATUS.FAILED, printer_id: null, error_message: EXPIRE_MESSAGE, inbound_task_status: 5 }).statusKey, 'cancelled')
  for (const print_status of [STATUS.PENDING, STATUS.PRINTING]) {
    assert.strictEqual(deriveInboundBarcodeStatus({ print_status, printer_id: 1, print_updated_at: new Date(Date.now() - 31 * 60000) }, { printTimeoutMinutes: 30 }).statusKey, 'timeout')
  }
})
check('收货详情和批次区分缺打印机、排队、超时、失败、回执成功', () => {
  const cases = [
    [{ status: 3, printer_id: null, error_message: EXPIRE_MESSAGE }, 'unassigned'],
    [{ status: 0, printer_id: 10, updated_at: new Date() }, 'queued'],
    [{ status: 1, printer_id: 10, updated_at: new Date() }, 'printing'],
    [{ status: 3, printer_id: 10, error_message: EXPIRE_MESSAGE }, 'timeout'],
    [{ status: 3, printer_id: 10, error_message: CLIENT_OFFLINE_MESSAGE }, 'timeout'],
    [{ status: 3, printer_id: null, error_message: 'label render failed: LABEL_RENDER_FAILED' }, 'failed'],
    [{ status: 3, printer_id: 10, error_message: '打印机缺纸' }, 'failed'],
    [{ status: 2, printer_id: 10 }, 'success'],
  ]
  for (const [row, key] of cases) {
    const state = deriveInboundPrintJobState(row)
    assert.strictEqual(state.statusKey, key)
    assert.strictEqual(buildInboundPrintBatches([{ ...state, id: 1, createdAt: new Date().toISOString() }])[0].statusKey, key)
    assert.strictEqual(buildPrintStatus({ total: 1, [key]: 1 }).key, key)
  }
})
check('完成 / 打印中 / 排队 各自映射正确', () => {
  assert.strictEqual(deriveGenericBarcodeStatus({ status: STATUS.DONE }).statusKey, 'success')
  assert.strictEqual(deriveGenericBarcodeStatus({ status: STATUS.PRINTING }).statusKey, 'printing')
  assert.strictEqual(deriveGenericBarcodeStatus({ status: STATUS.PENDING }).statusKey, 'queued')
})
check('未领取的旧版箱贴单独显示已取消，不计作打印失败或允许核销', () => {
  assert.strictEqual(STATUS.CANCELLED, 5)
  assert.strictEqual(parseListStatus('cancelled'), STATUS.CANCELLED)
  assert.deepStrictEqual(deriveGenericBarcodeStatus({ print_status: 5 }), { statusKey: 'cancelled', printStateLabel: '已取消' })
  assert.throws(() => assertCanCompleteLocalDesktop({ status: 5 }, false), { code: 'PRINT_JOB_COMPLETE_INVALID' })
})
check('箱贴有效性与打印结果无关，未封箱、作废、失效或来源未知均不放行', () => {
  const { packageLabelBlockReason, printJobType } = require('../backend/src/modules/packages/package-label')
  for (const status of [undefined, null, 0, 1, 3, 9]) assert.ok(packageLabelBlockReason(status))
  assert.ok(packageLabelBlockReason(2, new Date()))
  assert.strictEqual(packageLabelBlockReason(2), null)
  assert.strictEqual(printJobType({ ref_type: 'package', job_type: null }), 'package_label')
  assert.strictEqual(printJobType({ ref_type: 'package', job_type: 'waybill' }), 'waybill')
  assert.strictEqual(printJobType({ ref_type: 'inventory_container', job_type: null }), null)
})
check('无打印任务的记录 → no_job（LEFT JOIN 未命中，两种空值形状都不得误判为待派发）', () => {
  // 真实形状：outbound 查询把业务表 status 别名成 package_status，行上只有 print_status=NULL
  assert.strictEqual(deriveGenericBarcodeStatus({ print_status: null }).statusKey, 'no_job')
  assert.strictEqual(deriveGenericBarcodeStatus({ status: null, print_status: null }).statusKey, 'no_job')
  assert.strictEqual(deriveGenericBarcodeStatus({}).statusKey, 'no_job')
})

// ── 回收阈值 ────────────────────────────────────────────────────────────────
check('客户端失联回收阈值须大于 30s 在线判定阈值（避免误伤正在打印的任务）', () => {
  assert.ok(clientOfflineReclaimSeconds() > 30, `实得 ${clientOfflineReclaimSeconds()}`)
})

// ── 本机核销前置校验 ────────────────────────────────────────────────────────
check('已完成任务重复核销直接放行（幂等）', () => {
  assert.doesNotThrow(() => assertCanCompleteLocalDesktop({ status: STATUS.DONE }, false))
})
check('已失败任务不可核销为完成', () => {
  assert.throws(() => assertCanCompleteLocalDesktop({ status: STATUS.FAILED }, false), /已失败/)
})
check('已被工作站领取的任务不可本机核销（防两条路径各打一次）', () => {
  assert.throws(() => assertCanCompleteLocalDesktop({ status: STATUS.PRINTING }, false), /打印工作站/)
})
check('带 ackToken 的待打印任务不可本机核销', () => {
  assert.throws(() => assertCanCompleteLocalDesktop({ status: STATUS.PENDING }, true), /工作站/)
})

// ── 入参归一 ────────────────────────────────────────────────────────────────
check('列表状态筛选支持别名与数字', () => {
  assert.strictEqual(parseListStatus('pending'), STATUS.PENDING)
  assert.strictEqual(parseListStatus('success'), STATUS.DONE)
  assert.strictEqual(parseListStatus('done'), STATUS.DONE)
  assert.strictEqual(parseListStatus('failed'), STATUS.FAILED)
  assert.strictEqual(parseListStatus('awaiting_print'), STATUS.AWAITING_PRINT)
  assert.strictEqual(parseListStatus(4), STATUS.AWAITING_PRINT)
  assert.strictEqual(parseListStatus(2), STATUS.DONE)
  assert.strictEqual(parseListStatus(''), undefined)
  assert.strictEqual(parseListStatus(null), undefined)
})
check('待手动打印（status=4）入库与通用均派生 awaiting_print 且不受超时影响', () => {
  const old = new Date(Date.now() - 120 * 60 * 1000).toISOString()
  const inbound = deriveInboundBarcodeStatus({ print_status: STATUS.AWAITING_PRINT, print_updated_at: old })
  assert.strictEqual(inbound.statusKey, 'awaiting_print')
  assert.strictEqual(inbound.printStateLabel, '待手动打印')
  const generic = deriveGenericBarcodeStatus({ print_status: STATUS.AWAITING_PRINT })
  assert.strictEqual(generic.statusKey, 'awaiting_print')
  assert.strictEqual(generic.printStateLabel, '待手动打印')
})
check('优先级仅 high/1 视为高优，其余归零', () => {
  assert.strictEqual(parsePriority('high'), 1)
  assert.strictEqual(parsePriority(1), 1)
  assert.strictEqual(parsePriority('1'), 1)
  assert.strictEqual(parsePriority('normal'), 0)
  assert.strictEqual(parsePriority(undefined), 0)
})

console.log('打印任务状态判定测试：')
console.log(results.join('\n'))
if (failures > 0) { console.error(`\n${failures} 个断言失败`); process.exit(1) }
console.log(`\n全部通过（${results.length} 项）`)
