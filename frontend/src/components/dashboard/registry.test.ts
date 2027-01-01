// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { WIDGETS, buildAllLayout, buildDefaultLayout, mergeLayout, DASHBOARD_SECTIONS } from './registry'

const legacyOnly = [
  'kpi-approval-count', 'kpi-total-qty', 'kpi-pending-purchase', 'kpi-pending-sale', 'kpi-shipped-today',
  'kpi-scan-today', 'kpi-receivable', 'kpi-payable', 'kpi-account-balance', 'kpi-credit-warning',
  'chart-io-trend', 'list-low-stock', 'list-collect-top', 'fun-wooden-fish', 'fun-offwork', 'fun-holiday',
  'fun-quote', 'fun-slacking', 'fun-fortune', 'fun-year', 'system-version',
]
const catalog = WIDGETS.filter(w => !legacyOnly.includes(w.id))

describe('全部仪表盘布局', () => {
  it('新默认收敛一个关注区在前；任意合法旧默认形状及空布局不自动迁移', () => {
    expect(buildDefaultLayout().widgets.find(w => w.id === 'board-workbench')).toMatchObject({ visible: true, w: 4 })
    const oldIds = ['kpi-pending-sale', 'kpi-shipped-today', 'kpi-receivable', 'kpi-approval-count', 'board-sales-actions', 'board-business-risk', 'chart-sale-trend', 'chart-receivable-due']
    const old = { widgets: oldIds.map(id => ({ id, visible: true, w: WIDGETS.find(w => w.id === id)!.defaultW })) }
    expect(mergeLayout(old).widgets.slice(0, old.widgets.length)).toEqual(old.widgets)
    expect(mergeLayout({ widgets: [] }).widgets.every(w => !w.visible)).toBe(true)
    expect(buildDefaultLayout().widgets.filter(w => w.visible).map(w => w.id)).toEqual(['board-workbench', 'board-business-risk', 'list-pending-approvals', 'chart-sale-trend'])
    const custom = { widgets: old.widgets.map((w, i) => i === 0 ? { ...w, w: 2 } : w) }
    expect(mergeLayout(custom).widgets.find(w => w.id === 'board-workbench')?.visible).toBe(false)
  })
  it('包含全部可选卡片且每张只出现一次，兼容旧卡不进入新预览', () => {
    const layout = buildAllLayout()
    expect(layout.widgets).toHaveLength(catalog.length)
    expect(layout.widgets.map(w => w.id).sort()).toEqual(catalog.map(w => w.id).sort())
    expect(new Set(layout.widgets.map(w => w.id)).size).toBe(catalog.length)
    expect(layout.widgets.every(w => w.visible && w.w >= 1 && w.w <= 4)).toBe(true)
  })
  it('全部预览为工作台和到货看板留整行，库存总价值与其他半宽卡片配对', () => {
    const widths = Object.fromEntries(buildAllLayout().widgets.map(w => [w.id, w.w]))
    expect(widths).toMatchObject({ 'board-workbench': 4, 'board-incoming': 4, 'kpi-total-value': 2 })
    expect(buildDefaultLayout().widgets.find(w => w.id === 'chart-sale-trend')?.w).toBe(2)
  })
  it('全部展示及随后隐藏一张卡片的布局不会被旧趣味卡片标记重置', () => {
    const all = buildAllLayout()
    expect(mergeLayout(all)).toEqual(all)
    const custom = { widgets: all.widgets.map(w => w.id === 'chart-receivable-due' ? { ...w, visible: false, w: 3 } : w) }
    expect(mergeLayout(custom)).toEqual(custom)
  })
  it('业务分区和已停用的兼容项完整覆盖全部注册卡片且没有重复', () => {
    const ids = DASHBOARD_SECTIONS.flatMap(s => s.widgetIds)
    expect([...ids, ...legacyOnly].sort()).toEqual(WIDGETS.map(w => w.id).sort())
    expect(new Set(ids).size).toBe(ids.length)
  })
})
