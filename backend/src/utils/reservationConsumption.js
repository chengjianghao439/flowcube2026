'use strict'

const AppError = require('./AppError')

function mismatch() {
  return new AppError('预占明细或在途绑定与本次变更不符，请核对后重试', 409, 'STOCK_RESERVATION_MISMATCH')
}

function units(value) {
  const n = Number(value)
  const hundredths = Math.round(n * 100)
  if (!Number.isSafeInteger(hundredths) || hundredths < 0 || hundredths / 100 !== n) throw mismatch()
  return hundredths
}

// rows 必须是同一事务按 id 升序锁定的有效明细。按量消耗，或只保留指定上限。
// 完整行能合批，最多只有一行部分消耗。累计、扣减均按百分位进行。
function planReservationConsumption(rows, { amount = null, retain = null }) {
  if (amount != null && retain != null) throw mismatch()
  let total = 0
  for (const row of rows) {
    const value = units(row.qty)
    if (!value) throw mismatch()
    total += value
  }
  if (!Number.isSafeInteger(total)) throw mismatch()
  const requested = retain != null ? Math.max(0, total - units(retain)) : amount == null ? total : units(amount)
  let remaining = requested
  const ids = [], entries = []
  let partial = null
  for (const row of rows) {
    if (!remaining) break
    const value = units(row.qty)
    const take = Math.min(value, remaining)
    const entry = { row, taken: take / 100 }
    entries.push(entry)
    if (take === value) ids.push(row.id)
    else partial = entry
    remaining -= take
  }
  const consumed = requested - remaining
  return { ids, partial, entries, consumed: consumed / 100, balance: (total - consumed) / 100, unmatched: remaining / 100 }
}

function checkReservationWrite(result, count = 1) {
  if (result.affectedRows !== count) throw mismatch()
}

async function updateReservationBatches(ids, write) {
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500)
    const [result] = await write(batch)
    checkReservationWrite(result, batch.length)
  }
}

module.exports = { planReservationConsumption, checkReservationWrite, updateReservationBatches }
