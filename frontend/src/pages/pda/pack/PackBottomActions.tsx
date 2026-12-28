import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import { Button } from '@/components/ui/button'
import { WT_STATUS } from '@/constants/warehouseTaskStatus'
import type { Package } from '@/api/packages'
import type { WarehouseTask } from '@/api/warehouse-tasks'

export function PackBottomActions({
  activeTab,
  openBox,
  selectedDoneBox,
  taskDetail,
  allBoxesDone,
  unprintedCount,
  remainingTotalQty,
  unpackedRowCount,
  anySubmitBlocked,
  onlineBlocked,
  pkgLoading,
  pkgError,
  addSubmitting,
  finishPending,
  finishSubmitBlocked,
  finalizePending,
  finalizeSubmitBlocked,
  createPending,
  onScan,
  onDuplicateScan,
  onStaleInput,
  onFinishBox,
  onFinalize,
  onCreateBox,
  onSwitchToPack,
}: {
  activeTab: 'pack' | 'done'
  openBox: Package | null
  selectedDoneBox: Package | null
  taskDetail: WarehouseTask
  allBoxesDone: boolean
  unprintedCount: number
  remainingTotalQty: number
  unpackedRowCount: number
  anySubmitBlocked: boolean
  onlineBlocked: boolean
  pkgLoading: boolean
  pkgError: boolean
  addSubmitting: boolean
  finishPending: boolean
  finishSubmitBlocked: boolean
  finalizePending: boolean
  finalizeSubmitBlocked: boolean
  createPending: boolean
  onScan: (raw: string) => Promise<PdaScanOutcome>
  onDuplicateScan: () => void
  onStaleInput: () => void
  onFinishBox: (pkgId: number) => void
  onFinalize: () => void
  onCreateBox: () => void
  onSwitchToPack: () => void
}) {
  const finalizeBtn = (
    <Button
      size="pda"
      type="button"
      className="h-auto w-full whitespace-normal px-3 py-2 font-semibold leading-tight"
      onClick={onFinalize}
      disabled={finalizePending || finalizeSubmitBlocked || anySubmitBlocked || unprintedCount > 0}
    >
      {finalizePending
        ? '处理中…'
        : unprintedCount > 0
          ? `请先完成箱贴打印（${unprintedCount} 箱待打）`
          : '完成打包并进入待出库'}
    </Button>
  )

  return (
    <PdaBottomBar>
      {activeTab === 'pack' ? (
        openBox ? (
          <div className="space-y-2">
            {openBox.items.length > 0 && (
              <Button
                size="pda"
                className="w-full"
                onClick={() => onFinishBox(openBox.id)}
                disabled={finishPending || finishSubmitBlocked || anySubmitBlocked || onlineBlocked}
              >
                {finishPending ? '封箱中…' : '装完此箱'}
              </Button>
            )}
            <PdaScanner
              onScan={onScan}
              scanTarget={`${taskDetail.warehouseId}:${taskDetail.id}:${openBox.id}`}
              onStaleInput={onStaleInput}
              placeholder={`扫码装入 ${openBox.barcode}`}
              busy={addSubmitting}
              disabled={anySubmitBlocked || onlineBlocked || pkgLoading || pkgError}
              onDuplicate={onDuplicateScan}
            />
          </div>
        ) : allBoxesDone ? (
          finalizeBtn
        ) : (
          <Button
            size="pda"
            className="w-full"
            onClick={onCreateBox}
            disabled={createPending || anySubmitBlocked || onlineBlocked || pkgLoading || pkgError}
          >
            {createPending ? '创建中…' : '＋ 新建箱子'}
          </Button>
        )
      ) : selectedDoneBox ? (
        taskDetail.status === WT_STATUS.PACKING && remainingTotalQty > 0 ? (
          <PdaScanner
            onScan={onScan}
            scanTarget={`${taskDetail.warehouseId}:${taskDetail.id}:${selectedDoneBox.id}`}
            onStaleInput={onStaleInput}
            placeholder={`扫码补装 ${selectedDoneBox.barcode}`}
            busy={addSubmitting}
            disabled={anySubmitBlocked || onlineBlocked || pkgLoading || pkgError}
            onDuplicate={onDuplicateScan}
          />
        ) : (
          <p className="py-1 text-center text-xs text-muted-foreground">
            {taskDetail.status === WT_STATUS.PACKING
              ? '订单商品已全部装齐，删除明细后可重新扫码补装'
              : '当前任务已完成打包，明细仅供查看'}
          </p>
        )
      ) : allBoxesDone ? (
        finalizeBtn
      ) : (
        <Button
          size="pda"
          variant="outline"
          className="w-full"
          onClick={onSwitchToPack}
        >
          {unpackedRowCount > 0
            ? `去「装箱」页继续装（还剩 ${unpackedRowCount} 种）`
            : '返回「装箱」页完成当前箱'}
        </Button>
      )}
    </PdaBottomBar>
  )
}
