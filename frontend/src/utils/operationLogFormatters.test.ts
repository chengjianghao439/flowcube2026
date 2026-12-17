import { expect, test } from 'vitest'
import { formatApiPath, formatModuleName, formatOperationResult, isSensitivePath, OPERATION_LOG_MODULE_OPTIONS } from './operationLogFormatters'

test('销售派发和仓库实物出库显示不同操作阶段', () => {
  expect(formatApiPath('/api/sale/3/ship', 'POST', 200)).toBe('销售单 · 发起出库')
  expect(formatApiPath('/api/warehouse-tasks/4/ship', 'POST', 200)).toBe('仓库任务出库')
})

test('业务模块可以单独筛选，旧模块名称保持可见，流式响应完成不代表每张卡执行成功', () => {
  const values = OPERATION_LOG_MODULE_OPTIONS.map(item => item.value)
  expect(new Set(values).size).toBe(values.length)
  for (const [name, title] of [
    ['pda-devices', 'PDA 设备'], ['pda', 'PDA 作业'], ['assistant', '小满'], ['finance', '资金'],
    ['supplier-refunds', '供应商退款'], ['stock-outbound-orders', '其他出库'], ['return-tasks', '退货任务'],
    ['kits', '成套配件'], ['fulfillment', '履约'], ['price-change', '商品改价申请'], ['knowledge', '知识库'],
    ['warehouse', '仓库'], ['sales', '销售'], ['system', '系统'],
  ]) {
    expect(values).toContain(name)
    expect(formatModuleName(name)).toBe(title)
  }
  for (const endpoint of ['sessions/1/turns/stream', 'chat-stream', 'proposals/1/approve-stream', 'proposals/batch-approve-stream', 'proposals/1/reject-stream']) {
    const path = '/api/assistant/' + endpoint
    expect(formatOperationResult(path, 200)).toBe('流式响应完成')
    expect(formatOperationResult(path, 503)).toBe('服务不可用')
    expect(formatOperationResult(path, null)).toBe('待确认')
  }
  expect(formatOperationResult('/api/assistant/sessions', 200)).toBe('成功')
  expect(formatOperationResult('/api/stockcheck/1', 200)).toBe('成功')
})

test('已登记的设备重置动作按实际含义显示，异常访问仍标记敏感', () => {
  const path = '/api/pda-devices/3/reset-secret'
  expect(formatApiPath(path, 'POST', 200)).toBe('PDA 设备 · 重置密钥')
  expect(formatApiPath(path + '/', 'POST', 403)).toBe('PDA 设备 · 重置密钥')
  expect(isSensitivePath(path)).toBe(true)
  expect(formatOperationResult(path, 403)).toBe('已拦截')
  expect(formatApiPath(path, 'GET', 404)).toBe('外部探测敏感路径')
  for (const route of [path + '/other', path.replace('/3/', '/abc/'), path.replace('/3/', '/0/'), '/api/private/secret']) {
    expect(formatApiPath(route, 'POST', 404)).toBe('外部探测敏感路径')
  }
})
