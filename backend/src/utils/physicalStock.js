'use strict'

const units = value => Math.round(Number(value) * 100)

// 现货不足时也要先保留其他单据的现货预占。只在扣完他单份额后截零，
// 若提前把全仓缺口截零再加回本单预占，会把同一份短少同时分给多个订单。
function physicalStockForOrder({ quantity, reserved, bound, ownReserved = 0, ownBound = 0 }) {
  const others = units(reserved) - units(ownReserved)
  const othersInTransit = Math.max(0, units(bound) - units(ownBound))
  const heldForOthers = Math.max(0, others - othersInTransit)
  return Math.max(0, units(quantity) - heldForOthers) / 100
}

module.exports = { physicalStockForOrder }
