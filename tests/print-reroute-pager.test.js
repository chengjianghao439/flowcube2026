'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createReroutePager, PAGE_SIZE } = require('../backend/src/modules/print-jobs/reroute-pager')

function batches(count, start = 1n) {
  return Array.from({ length: count }, (_, i) => ({ id: String(start + BigInt(i)) }))
}

function queue(rows, visit = () => 0) {
  const seen = []
  const pages = []
  const bounds = []
  const source = {
    upper: async () => {
      const ceiling = rows.at(-1)?.id ?? '0'
      bounds.push(ceiling)
      return ceiling
    },
    page: async (after, ceiling) => {
      pages.push([after, ceiling])
      return rows.filter(row => BigInt(row.id) > BigInt(after) && BigInt(row.id) <= BigInt(ceiling)).slice(0, 51)
    },
    visit: async row => {
      seen.push(row.id)
      return visit(row)
    },
  }
  return { source, seen, pages, bounds }
}

for (const blocked of [49, 50, 51, 100]) {
  test(`前 ${blocked} 批受阻，第 ${blocked + 1} 批在轮到时整批改派`, async () => {
    const rows = batches(blocked + 1)
    const { source, seen } = queue(rows, row => row.id === String(blocked + 1) ? 2 : 0)
    const tick = createReroutePager(source)
    assert.equal(PAGE_SIZE, 50)
    for (let i = 1; i <= Math.floor(blocked / 50); i++) {
      assert.equal(await tick(), 0)
      assert.equal(seen.length, i * 50)
    }
    assert.equal(await tick(), 2)
    assert.deepEqual(seen, rows.map(row => row.id))
  })
}

test('空页与恰好 50 批均结束周期，下一次从头读取', async () => {
  const rows = []
  const { source, pages, seen } = queue(rows)
  const tick = createReroutePager(source)
  assert.equal(await tick(), 0)
  rows.push(...batches(50))
  await tick()
  rows.push({ id: '51' })
  await tick()
  assert.deepEqual(pages, [['0', '0'], ['0', '50'], ['0', '51']])
  assert.equal(seen[50], '1')
})

test('持续追加任务不延长当前周期，尾页结束后回到队首并纳入新任务', async () => {
  const rows = batches(101)
  const { source, bounds, pages, seen } = queue(rows)
  const tick = createReroutePager(source)
  for (const next of ['102', '103', '104']) {
    await tick()
    rows.push({ id: next })
  }
  assert.deepEqual(seen, rows.slice(0, 101).map(row => row.id))
  await tick()
  await tick()
  await tick()
  assert.deepEqual(bounds, ['101', '104'])
  assert.deepEqual(pages.slice(0, 4), [['0', '101'], ['50', '101'], ['100', '101'], ['0', '104']])
  assert.deepEqual(seen.slice(101), rows.map(row => row.id))
})

test('超过安全整数的游标和上界按十进制字符串原样传递', async () => {
  const rows = batches(52, 9007199254740992n)
  const { source, seen, pages } = queue(rows)
  const tick = createReroutePager(source)
  await tick()
  await tick()
  assert.deepEqual(pages, [['0', rows[51].id], [rows[49].id, rows[51].id]])
  assert.deepEqual(seen, rows.map(row => row.id))
})

test('进程中途重启时新实例从队首检查当前候选', async () => {
  const rows = batches(51)
  const { source, seen, pages } = queue(rows)
  await createReroutePager(source)()
  rows.shift()
  const restarted = createReroutePager(source)
  await restarted()
  assert.deepEqual(pages, [['0', '51'], ['0', '51']])
  assert.deepEqual(seen.slice(50), rows.map(row => row.id))
})

test('中间页查询失败保留原游标和上界，下一次重读该页', async () => {
  const rows = batches(51)
  const { source, seen, bounds, pages } = queue(rows)
  const tick = createReroutePager({
    ...source,
    page: async (after, ceiling) => {
      const result = await source.page(after, ceiling)
      if (pages.length === 2) throw new Error('读取失败')
      return result
    },
  })
  await tick()
  await assert.rejects(tick(), /读取失败/)
  rows.push({ id: '52' })
  await tick()
  assert.deepEqual(bounds, ['51'])
  assert.deepEqual(pages, [['0', '51'], ['50', '51'], ['50', '51']])
  assert.deepEqual(seen, rows.slice(0, 51).map(row => row.id))
})

test('重入共享正在执行的 Promise，串行访问并累计实际改派行数', async () => {
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { source, seen, pages } = queue(batches(2), async row => {
    if (row.id === '1') {
      started.resolve()
      await resume.promise
      return 2
    }
    return 3
  })
  const tick = createReroutePager(source)
  const running = tick()
  await started.promise
  const repeated = tick()
  resume.resolve()
  assert.equal(repeated, running)
  assert.deepEqual(seen, ['1'])
  assert.equal(await running, 5)
  assert.deepEqual(seen, ['1', '2'])
  assert.equal(pages.length, 1)
})

test('单批失败后继续访问并汇总错误，下一页照常执行，回到队首时可重试', async () => {
  const rows = batches(51)
  const failures = [new Error('首批失败'), new Error('第 50 批失败')]
  let retry = false
  const { source, seen } = queue(rows, row => {
    if (row.id === '1' && !retry) throw failures[0]
    if (row.id === '50' && !retry) throw failures[1]
    return 1
  })
  const tick = createReroutePager(source)
  await assert.rejects(tick(), error => {
    assert.ok(error instanceof AggregateError)
    assert.equal(error.message, '改派批次处理失败')
    assert.deepEqual(error.errors, failures)
    return true
  })
  assert.equal(seen.length, 50)
  assert.equal(await tick(), 1)
  assert.deepEqual(seen, rows.map(row => row.id))
  retry = true
  assert.equal(await tick(), 50)
  assert.deepEqual(seen.slice(51), seen.slice(0, 50))
})
