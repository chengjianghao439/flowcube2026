import { expect, test } from 'vitest'
import { originalOutboundBoxes, planOutboundBoxes, type ScannedBoxEntry } from './pdaMiscOutboundAllocation'

const line = (id: number, requiredQty: number, productId = 1) => ({ id, requiredQty, productId, unit: '米' })
const box = (containerId: number, qty: number | string, productId = 1): ScannedBoxEntry => ({
  containerId, productId, productName: '五金', barcode: 'I' + containerId, allowDecimal: true,
  qtyInput: String(qty), unit: '米', containerRemaining: 10,
})

test('同品跨行按百分之一分配，不混商品，删除后由当前输入重新计算', () => {
  const lines = [line(7, 0.1), line(9, 3, 2), line(5, 0.2)]
  const boxes = [box(82, 0.15), box(38, 3, 2), box(58, 0.15)]
  const plan = planOutboundBoxes(lines, boxes)
  expect(plan.complete).toBe(true)
  expect(plan.scans).toEqual([
    { itemId: 7, containerId: 82, qty: 0.1 }, { itemId: 5, containerId: 82, qty: 0.05 },
    { itemId: 9, containerId: 38, qty: 3 }, { itemId: 5, containerId: 58, qty: 0.15 },
  ])
  expect(plan.barcodes).toEqual(['I82', 'I82', 'I38', 'I58'])
  expect(plan.byBox.get(82)).toEqual([{ row: 1, qty: 0.1 }, { row: 3, qty: 0.05 }])
  const original = { docNo: 'CK-009', warehouseId: 9, scans: plan.scans, barcodes: plan.barcodes }
  const before = structuredClone(original)
  expect(originalOutboundBoxes(original)).toMatchObject([
    { barcode: 'I82', total: 0.15, parts: [0.1, 0.05] },
    { barcode: 'I38', total: 3, parts: [3] },
    { barcode: 'I58', total: 0.15, parts: [0.15] },
  ])
  expect(original).toEqual(before)
  const next = planOutboundBoxes(lines, boxes.slice(1))
  expect(next.complete).toBe(false)
  expect(next.needed.get(1)).toBe(0.15)
  expect(next.byBox.get(58)).toEqual(plan.byBox.get(82))
})

test.each(['', '1.001', '-2', '11', '0', 'bad'])('错误箱量 %s 不截断、不沿用旧分配', qty => {
  const plan = planOutboundBoxes([line(1, 2)], [box(4, qty)])
  expect(plan.complete).toBe(false)
  expect(plan.errors.has(4)).toBe(true)
  expect(plan.scans).toEqual([])
  expect(plan.needed.get(1)).toBe(2)
})

test('只允许整数时不把整箱拆成两行非法小数，超量不能自动截断', () => {
  const lines = [line(2, 1.5), line(3, 1.5)]
  const plan = planOutboundBoxes(lines, [{ ...box(4, 3), allowDecimal: false }])
  expect(plan.complete).toBe(false)
  expect(plan.errors.get(4)).toContain('整数')
  const over = planOutboundBoxes(lines, [box(4, 2), box(5, 1.01)])
  expect(over.complete).toBe(false)
  expect(over.errors.get(5)).toContain('超过该商品应出总量')
  expect(over.scans.filter(s => s.containerId === 5)).toEqual([])
})

test('拒绝重复来源箱、重复行标识、不同计量单位和异常应出量', () => {
  const one = line(7, 2)
  expect(planOutboundBoxes([one], [box(3, 1), box(3, 1)]).complete).toBe(false)
  for (const items of [[one, one], [one, { ...line(8, 2), unit: '箱' }], [line(7, 4.001)]]) {
    const plan = planOutboundBoxes(items, [box(3, 4)])
    expect(plan.complete).toBe(false)
    expect(plan.orderError).toBeTruthy()
  }
})

test('逆序的 200 箱有精确对应行时不打散，不把后台 200 条限制误认为 200 个商品', () => {
  const lines = Array.from({ length: 200 }, (_, i) => line(i + 1, (i + 1) / 100))
  const boxes = lines.map(l => box(1000 + l.id, l.requiredQty)).reverse()
  const exact = planOutboundBoxes(lines, boxes)
  expect(exact.complete).toBe(true)
  expect(exact.scans).toHaveLength(200)
  expect(exact.scans[0]).toEqual({ itemId: 200, containerId: 1200, qty: 2 })
  const split = planOutboundBoxes(lines.map(l => ({ ...l, requiredQty: 1 })),
    [box(1, 0.5), box(2, 1.5), ...boxes.slice(2).map(b => box(b.containerId, 1))])
  expect(split.complete).toBe(false)
  expect(split.limitError).toContain('200')
})

test('多行大批量逐行守恒，商品合计超过安全整数时阻断', () => {
  const max = 999999999999.99
  const large = Array.from({ length: 100 }, (_, i) => line(i + 1, max))
  const plan = planOutboundBoxes([large[0]], [{ ...box(1, max), containerRemaining: max }])
  expect(plan.complete).toBe(true)
  expect(plan.scans[0].qty).toBe(max)
  expect(planOutboundBoxes(large, []).orderError).toBeTruthy()
})

test('交错扫描多商品，多种组合下逐行和逐箱都守恒，提交次序可复现', () => {
  // 用固定序列生成两种不同的分拆方式，避免依赖运行环境中的随机源。
  let state = 70919
  const next = (n: number) => {
    state = state * 16807 % 2147483647
    return state % n
  }
  function split(n: number) {
    const counts = []
    while (n) {
      const current = Math.min(next(70) + 1, n)
      counts.push(current / 100)
      n -= current
    }
    return counts
  }
  for (let i = 0; i < 60; i++) {
    const orders = [1, 2, 3].map(productId => ({ productId, count: 100 + next(400) }))
    const items = orders.flatMap(({ productId, count }) => split(count).map((q, j) => line(productId * 1000 + j, q, productId)))
    const boxes = orders.flatMap(({ productId, count }) => split(count).map((q, j) => box(productId * 1000 + j, q, productId)))
    for (let j = boxes.length - 1; j > 0; j--) {
      const other = next(j + 1)
      const current = boxes[other]
      boxes[other] = boxes[j]
      boxes[j] = current
    }
    const { scans, barcodes, complete } = planOutboundBoxes(items, boxes)
    expect(complete).toBe(true)
    expect(planOutboundBoxes(items, boxes).scans).toEqual(scans)
    expect(scans.every(s => s.qty > 0)).toBe(true)
    expect(scans.map(s => 'I' + s.containerId)).toEqual(barcodes)
    for (const item of items) {
      const parts = scans.filter(s => s.itemId === item.id)
      expect(parts.every(s => boxes.find(b => b.containerId === s.containerId)?.productId === item.productId)).toBe(true)
      expect(parts.reduce((n, s) => n + Math.round(s.qty * 100), 0)).toBe(Math.round(item.requiredQty * 100))
    }
    for (const b of boxes) {
      const parts = scans.filter(s => s.containerId === b.containerId)
      expect(parts.reduce((n, s) => n + Math.round(s.qty * 100), 0)).toBe(Math.round(Number(b.qtyInput) * 100))
    }
  }
})
