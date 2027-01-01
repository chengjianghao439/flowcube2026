// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import roles from '../../../../tests/fixtures/qa-roles-approved-20261021.json'
import { hasPermission, type PermissionRequirement } from '@/lib/permissions'
import { addWidget, WIDGET_MAP, buildDefaultLayout, buildAllLayout, mergeLayout } from './registry'

const layoutFor = (code: string, permissions: string[], roleId = 99) =>
  buildDefaultLayout(code, (p: PermissionRequirement) => hasPermission(permissions, p, roleId), roleId)
const first: Record<string, string> = {
  admin: 'board-workbench', warehouse: 'board-warehouse', purchaser: 'board-incoming',
  sales: 'board-sales-actions', viewer: 'board-sales-actions',
  preset_warehouse_operator: 'board-warehouse', preset_stock_controller: 'board-checks',
  preset_purchase_manager: 'board-incoming', preset_sales_manager: 'board-sales-actions',
  preset_finance_specialist: 'chart-receivable-due', preset_accountant: 'chart-receivable-due',
  preset_customer_service: 'board-sales-actions',
}
describe('岗位仪表盘', () => {
  it.each(roles.roles.filter(r => r.code !== 'smoke_limited'))('$name 有业务入口且不提升权限', role => {
    const recommended = layoutFor(role.code, role.after, role.id)
    const visible = recommended.widgets.filter(w => w.visible)
    expect(visible[0]?.id).toBe(first[role.code])
    expect(visible.length).toBeGreaterThanOrEqual(2)
    expect(visible.length).toBeLessThanOrEqual(4)
    for (const w of visible) {
      const def = WIDGET_MAP[w.id]
      expect(['fun','system']).not.toContain(def.category)
      expect(!def.permission || hasPermission(role.after, def.permission, role.id)).toBe(true)
    }
    expect(mergeLayout(null, recommended)).toEqual(recommended)
    expect(mergeLayout({ widgets: [] }, recommended).widgets.every(w => !w.visible)).toBe(true)
  })

  it('自建岗位及已撤权岗位只按现有能力推荐', () => {
    const pick = (code: string, permissions: string[]) =>
      layoutFor(code, ['dashboard.view', ...permissions]).widgets.filter(w => w.visible).map(w => w.id)
    expect(pick('custom', ['purchase.order.view'])).toContain('board-incoming')
    expect(pick('sales', ['payment.view'])).toContain('chart-receivable-due')
    expect(pick('admin', [])).toEqual(['board-business-risk'])
    expect(pick('__proto__', ['warehouse.task.view'])).toContain('board-warehouse')
    expect(pick('preset_finance_specialist', ['payment.view'])).not.toContain('list-pending-approvals')
  })

  it('组件库和全部预览不再提供重复摘要、跨单位合计和娱乐卡', () => {
    const ids = buildAllLayout().widgets.map(w => w.id)
    expect(ids).toContain('fun-todo')
    expect(ids).toContain('list-pending-approvals')
    for (const id of ['kpi-approval-count', 'kpi-scan-today', 'kpi-receivable', 'kpi-payable', 'kpi-total-qty',
      'kpi-pending-sale', 'kpi-pending-purchase', 'chart-io-trend', 'fun-year', 'fun-wooden-fish',
      'fun-fortune', 'fun-slacking', 'system-version']) expect(ids).not.toContain(id)
    expect(new Set(ids.map(id => WIDGET_MAP[id].title)).size).toBe(ids.length)
  })
})

it('主动添加合并卡时沿用第一张旧卡的位置和宽度，隐藏或无权的偏好不被删除', () => {
  const old = [
    { id: 'fun-todo', visible: true, w: 2 },
    { id: 'kpi-receivable', visible: true, w: 3 },
    { id: 'list-collect-top', visible: true, w: 2 },
    { id: 'chart-aging', visible: false, w: 4 },
    { id: 'chart-receivable-due', visible: false, w: 2 },
  ]
  const allowed = Object.fromEntries(old.map(w => [w.id, true]))
  expect(addWidget(old, 'chart-receivable-due', allowed)).toEqual([
    old[0], { id: 'chart-receivable-due', visible: true, w: 3 }, old[3],
  ])
  expect(addWidget(old, 'kpi-receivable', allowed)).toEqual(old)
  expect(addWidget(old, 'board-checks', allowed)).toEqual(old)
  const mixed = [{ id: 'kpi-pending-sale', visible: true, w: 3 }]
  expect(addWidget(mixed, 'board-sales-actions', { 'board-sales-actions': true })[0]).toEqual(mixed[0])
})
