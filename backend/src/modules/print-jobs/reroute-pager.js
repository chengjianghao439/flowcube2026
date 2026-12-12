'use strict'

const PAGE_SIZE = 50

function createReroutePager({ upper, page, visit, observe }) {
  let after = '0'
  let ceiling = null
  let active = null

  function record(event, rows) {
    // 仅传分类和行数，不把批次内容、数据库异常或游标交给统计。
    try { observe?.(event, rows)?.catch?.(() => {}) } catch {}
  }

  async function run() {
    record('scan')
    let candidates
    try {
      // 冻结周期上界，持续新增的任务留到下一周期。
      if (ceiling === null) ceiling = await upper()
      candidates = await page(after, ceiling)
    } catch (error) {
      record('scanFailure')
      throw error
    }
    const rows = candidates.slice(0, PAGE_SIZE)
    const errors = []
    let moved = 0
    for (const row of rows) {
      record('visit')
      const outcome = { unmatched: false }
      try {
        const changed = await visit(row, outcome)
        moved += changed
        // 事务成功提交后才计入改派。对已领取、原机恢复等跳过单列。
        if (changed > 0) record('rerouted', changed)
        else record(outcome.unmatched ? 'unmatched' : 'skipped')
      } catch (error) {
        record('failed')
        errors.push(error)
      }
    }

    // 第 51 批仅用于判断是否继续。先推进，再报告本页失败，避免反复卡在同一批。
    if (candidates.length > PAGE_SIZE) {
      after = String(rows.at(-1).id)
    } else {
      after = '0'
      ceiling = null
    }
    if (errors.length) throw new AggregateError(errors, '改派批次处理失败')
    return moved
  }

  return function tick() {
    if (!active) active = Promise.resolve().then(run).finally(() => { active = null })
    return active
  }
}

module.exports = { createReroutePager, PAGE_SIZE }
