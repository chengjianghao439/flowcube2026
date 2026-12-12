const query = require('./warehouse-tasks.query')
const command = require('./warehouse-tasks.command')
const pick = require('./warehouse-tasks.pick')
const sort = require('./warehouse-tasks.sort')
const check = require('./warehouse-tasks.check')
const pack = require('./warehouse-tasks.pack')
const ship = require('./warehouse-tasks.ship')
const closures = require('./warehouse-tasks.helpers')
const cancelReturn = require('./warehouse-tasks.cancel-return')
const adjust = require('./warehouse-tasks.adjust')
const sortingBin = require('./warehouse-tasks.sorting-bin')
const shortage = require('./warehouse-tasks.shortage')

module.exports = {
  findAll: query.findAll,
  findById: query.findById,
  findEvents: query.findEvents,
  getDebugSnapshot: query.getDebugSnapshot,
  findMyTasks: query.findMyTasks,
  listReturnOutPending: query.listReturnOutPending,
  listPurchaseReturnQueue: query.listPurchaseReturnQueue,
  findMyTaskSkuSummary: query.findMyTaskSkuSummary,
  getTaskStats: query.getTaskStats,
  listAwaitingSortingBin: sortingBin.listAwaitingSortingBin,

  createForSaleOrder: command.createForSaleOrder,
  createForPurchaseReturn: command.createForPurchaseReturn,
  assign: command.assign,
  assignSortingBin: sortingBin.assignSortingBin,
  updatePriority: command.updatePriority,
  cancel: command.cancel,
  cancelForSaleWithinTransaction: command.cancelForSaleWithinTransaction,

  startPicking: pick.startPicking,
  updatePickedQty: pick.updatePickedQty,
  readyToShip: pick.readyToShip,
  readyToShipWithinTransaction: pick.readyToShipWithinTransaction,
  getPickingSaleId: pick.getPickingSaleId,
  lockPickingSales: pick.lockPickingSales,
  getPickSuggestions: pick.getPickSuggestions,
  getPickRoute: pick.getPickRoute,
  getMySkuPickDetail: pick.getMySkuPickDetail,

  sortTask: sort.sortTask,
  sortTaskWithinTransaction: sort.sortTaskWithinTransaction,

  checkDone: check.checkDone,
  checkDoneWithinTransaction: check.checkDoneWithinTransaction,
  checkItems: check.checkItems,

  packDone: pack.packDone,
  packDoneWithinTransaction: pack.packDoneWithinTransaction,

  ship: ship.ship,
  shipWithinTransaction: ship.shipWithinTransaction,
  getShipContext: ship.getShipContext,
  verifyReturnBarcode: ship.verifyReturnBarcode,

  assertTaskPickScanClosure: closures.assertTaskPickScanClosure,
  assertTaskCheckScanClosure: closures.assertTaskCheckScanClosure,
  assertTaskPackagingClosure: closures.assertTaskPackagingClosure,
  assertTaskPackagePrintClosure: closures.assertTaskPackagePrintClosure,

  listPendingCancelReturns: cancelReturn.listPendingCancelReturns,
  getCancelReturnDetail: cancelReturn.getCancelReturnDetail,
  finalizeCancelWithinTransaction: cancelReturn.finalizeCancelWithinTransaction,
  checkCancelReturnClearedAndFinalize: cancelReturn.checkCancelReturnClearedAndFinalize,

  listPendingAdjustments: adjust.listPendingAdjustments,
  getAdjustmentDetail: adjust.getAdjustmentDetail,
  confirmPackageVoid: adjust.confirmPackageVoid,
  confirmContainerReturn: adjust.confirmContainerReturn,

  reportShortage: shortage.reportShortage,
  listShortages: shortage.listShortages,
  listShortagesPaged: shortage.listShortagesPaged,
  getShortageDetail: shortage.getShortageDetail,
  convertShortagesToStockcheckDraft: shortage.convertShortagesToStockcheckDraft,
  dismissShortage: shortage.dismissShortage,
}
