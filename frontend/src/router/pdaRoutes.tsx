import { Navigate, Route, useParams } from 'react-router-dom'
import { PdaProtectedRoute, PdaGuestRoute } from './PdaAuthRoutes'
import PdaLayout from '@/layouts/PdaLayout'
import PdaRoutePermission from '@/components/pda/PdaRoutePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import PdaBindingHydrationGate from './PdaBindingHydrationGate'
import {
  PdaLoginPage,
  PdaIndexPage,
  PdaPickingPage,
  PdaPickingSkuPage,
  PdaTaskPage,
  PdaInboundPage,
  PdaInboundVoidPage,
  PdaReceivePage,
  PdaPutawayPage,
  PdaPackPage,
  PdaStockcheckPage,
  PdaStockInitPage,
  PdaSplitPage,
  PdaFillPage,
  PdaPlasticBoxPage,
  PdaCaseOpsPage,
  PdaSplitRecoveryPage,
  PdaBindPage,
  PdaSettingsPage,
  PdaShipPage,
  PdaPurchaseReturnPage,
  PdaMiscOutboundPage,
  PdaSortPage,
  PdaSortBinDetailPage,
  PdaSaleReturnListPage,
  PdaSaleReturnReceivePage,
  PdaSaleReturnPutawayPage,
  PdaCancelReturnPage,
  PdaAdjustmentPage,
  PdaTransferPage,
  PdaTransferOutPage,
  PdaTransferInPage,
  PdaInventoryQueryPage,
  PdaRackBindingPage,
  PdaMovePage,
  PdaPendingRequestsPage,
} from './pdaPages'

function PdaCheckRedirect() {
  const { id } = useParams<{ id?: string }>()
  const taskId = Number(id)
  const target = Number.isSafeInteger(taskId) && taskId > 0
    ? `/pda/sort?mode=check&taskId=${taskId}`
    : '/pda/sort?mode=check'
  return <Navigate to={target} replace />
}

// ERP 浏览器与独立 PDA 构建共用同一份路由、认证及权限定义。
export function pdaRoutes() {
  return <>
          <Route element={<PdaBindingHydrationGate />}>
          {/* ── PDA 游客路由 ── */}
          <Route element={<PdaGuestRoute />}>
            <Route path="/pda/login" element={<PdaLoginPage />} />
          </Route>

          {/*
            PDA 必须挂在 path="/pda" 树下（相对子路径），不能写一堆绝对路径 /pda/xxx 挂在无 path 的父级上，
            否则在部分 React Router 版本里会与 ERP 的 path="/*" 抢匹配，误入 AppLayout →「页面未注册」。
          */}
          <Route path="/pda" element={<PdaProtectedRoute />}>
            <Route element={<PdaLayout />}>
              <Route index element={<PdaIndexPage />} />
              <Route path="inbound" element={<PdaRoutePermission title="收货订单" required={[PERMISSIONS.INBOUND_ORDER_VIEW]}><PdaInboundPage /></PdaRoutePermission>} />
              <Route path="inbound-void" element={<PdaRoutePermission title="收货撤回" mode="any" required={[PERMISSIONS.INBOUND_ORDER_VIEW, PERMISSIONS.INBOUND_ORDER_VOID_EXECUTE]}><PdaInboundVoidPage /></PdaRoutePermission>} />
              <Route path="receive/:id" element={<PdaRoutePermission title="收货登记" required={[PERMISSIONS.INBOUND_ORDER_VIEW]}><PdaReceivePage /></PdaRoutePermission>} />
              <Route path="putaway/:id" element={<PdaRoutePermission title="扫码上架" required={[PERMISSIONS.INBOUND_ORDER_VIEW]}><PdaPutawayPage /></PdaRoutePermission>} />
              <Route path="putaway" element={<PdaRoutePermission title="扫码上架" required={[PERMISSIONS.INBOUND_ORDER_VIEW]}><PdaPutawayPage /></PdaRoutePermission>} />
              <Route path="picking" element={<PdaRoutePermission title="拣货任务" required={[PERMISSIONS.WAREHOUSE_TASK_VIEW]}><PdaPickingPage /></PdaRoutePermission>} />
              <Route path="picking/sku/:productId" element={<PdaRoutePermission title="按商品拣货" required={[PERMISSIONS.WAREHOUSE_TASK_VIEW]}><PdaPickingSkuPage /></PdaRoutePermission>} />
              <Route path="task/:id" element={<PdaRoutePermission title="扫码拣货" required={[PERMISSIONS.WAREHOUSE_TASK_VIEW]}><PdaTaskPage /></PdaRoutePermission>} />
              <Route path="check/:id" element={<PdaRoutePermission title="复核作业" required={[PERMISSIONS.WAREHOUSE_TASK_VIEW]}><PdaCheckRedirect /></PdaRoutePermission>} />
              <Route path="check" element={<PdaRoutePermission title="复核作业" required={[PERMISSIONS.WAREHOUSE_TASK_VIEW]}><PdaCheckRedirect /></PdaRoutePermission>} />
              <Route path="pack/:id" element={<PdaRoutePermission title="打包作业" required={[PERMISSIONS.WAREHOUSE_TASK_VIEW]}><PdaPackPage /></PdaRoutePermission>} />
              <Route path="pack" element={<PdaRoutePermission title="打包作业" required={[PERMISSIONS.WAREHOUSE_TASK_VIEW]}><PdaPackPage /></PdaRoutePermission>} />
              {/* 散件盒作业：扫 B 还原整件（主语义）；旧 I→散件盒方向保留为同页另一分支 */}
              <Route path="split" element={<PdaRoutePermission title="拆箱与散件盒作业" required={[PERMISSIONS.INVENTORY_CONTAINER_SPLIT]}><PdaSplitPage /></PdaRoutePermission>} />
              <Route path="plastic-box" element={<PdaRoutePermission title="散件盒" mode="any" required={[PERMISSIONS.INVENTORY_CONTAINER_SPLIT, PERMISSIONS.INVENTORY_VIEW]}><PdaPlasticBoxPage /></PdaRoutePermission>} />
              <Route path="case-ops" element={<PdaRoutePermission title="整件拆合" mode="any" required={[PERMISSIONS.INVENTORY_CONTAINER_SPLIT, PERMISSIONS.INVENTORY_VIEW]}><PdaCaseOpsPage /></PdaRoutePermission>} />
              {/* 本人原拆分查询沿request-status契约；设备仍必需，重试在页面和handler守原SPLIT。 */}
              <Route path="split-recovery" element={<PdaRoutePermission title="拆分结果核对" required={[]} allowNonOperator><PdaSplitRecoveryPage /></PdaRoutePermission>} />
              {/* 放货：扫整件来源 → 扫目标盒 → 全部放入 */}
              <Route path="fill" element={<PdaRoutePermission title="散件盒放货" required={[PERMISSIONS.INVENTORY_CONTAINER_SPLIT]}><PdaFillPage /></PdaRoutePermission>} />
              <Route path="stockcheck/:id" element={<PdaRoutePermission title="扫码盘点" required={[PERMISSIONS.STOCKCHECK_VIEW]}><PdaStockcheckPage /></PdaRoutePermission>} />
              <Route path="stockcheck" element={<PdaRoutePermission title="扫码盘点" required={[PERMISSIONS.STOCKCHECK_VIEW]}><PdaStockcheckPage /></PdaRoutePermission>} />
              <Route path="stock-init" element={<PdaRoutePermission title="期初核实" mode="any" required={[PERMISSIONS.STOCK_INIT_EXECUTE, PERMISSIONS.STOCKCHECK_VIEW, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.IMPORT_STOCK_EXECUTE, PERMISSIONS.STOCK_INIT_APPROVE]}><PdaStockInitPage /></PdaRoutePermission>} />
              {/* 设备绑定与系统设置不挂业务权限：任何能登录 PDA 的操作员都要能绑定和调整本机设置 */}
              <Route path="bind" element={<PdaBindPage />} />
              <Route path="settings" element={<PdaSettingsPage />} />
              <Route path="pending-requests" element={<PdaRoutePermission title="待确认操作" required={[]} allowNonOperator><PdaPendingRequestsPage /></PdaRoutePermission>} />
              <Route path="ship/:id" element={<PdaRoutePermission title="出库确认" mode="any" required={[PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_SHIP]}><PdaShipPage /></PdaRoutePermission>} />
              <Route path="ship" element={<PdaRoutePermission title="出库确认" mode="any" required={[PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_SHIP]}><PdaShipPage /></PdaRoutePermission>} />
              <Route path="purchase-return" element={<PdaRoutePermission title="采购退货" required={[PERMISSIONS.WAREHOUSE_TASK_VIEW]}><PdaPurchaseReturnPage /></PdaRoutePermission>} />
              <Route path="misc-outbound" element={<PdaRoutePermission title="其他报废出库" mode="any" required={[PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.INVENTORY_DISPOSAL_VIEW, PERMISSIONS.STOCK_OUTBOUND_EXECUTE, PERMISSIONS.INVENTORY_DISPOSAL_EXECUTE]}><PdaMiscOutboundPage /></PdaRoutePermission>} />
              <Route path="sort" element={<PdaRoutePermission title="分拣复核" mode="any" required={[PERMISSIONS.SORTING_BIN_VIEW, PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_SORT, PERMISSIONS.WAREHOUSE_TASK_CHECK]}><PdaSortPage /></PdaRoutePermission>} />
              <Route path="sort/bin/:binId" element={<PdaRoutePermission title="分拣格明细" mode="any" required={[PERMISSIONS.SORTING_BIN_VIEW, PERMISSIONS.WAREHOUSE_TASK_VIEW]}><PdaSortBinDetailPage /></PdaRoutePermission>} />
              <Route path="cancel-return" element={<PdaRoutePermission title="拣货退回" required={[PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN_VIEW]}><PdaCancelReturnPage /></PdaRoutePermission>} />
              <Route path="cancel-return/:id" element={<PdaRoutePermission title="拣货退回确认" required={[PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN_VIEW]}><PdaCancelReturnPage /></PdaRoutePermission>} />
              <Route path="adjustments" element={<PdaRoutePermission title="改单截停" required={[PERMISSIONS.WAREHOUSE_TASK_ADJUST_VIEW]}><PdaAdjustmentPage /></PdaRoutePermission>} />
              <Route path="adjustments/:id" element={<PdaRoutePermission title="改单归还" required={[PERMISSIONS.WAREHOUSE_TASK_ADJUST_VIEW]}><PdaAdjustmentPage /></PdaRoutePermission>} />
              <Route path="transfer" element={<PdaRoutePermission title="调拨执行" required={[PERMISSIONS.TRANSFER_ORDER_VIEW]}><PdaTransferPage /></PdaRoutePermission>} />
              <Route path="transfer-out/:id" element={<PdaRoutePermission title="调出仓扫码出库" required={[PERMISSIONS.TRANSFER_ORDER_VIEW]}><PdaTransferOutPage /></PdaRoutePermission>} />
              <Route path="transfer-in/:id" element={<PdaRoutePermission title="调入仓扫码入库" required={[PERMISSIONS.TRANSFER_ORDER_VIEW]}><PdaTransferInPage /></PdaRoutePermission>} />
              {/* 只读库存查询（无决策入口）：仅需库存查看权限 */}
              <Route path="inventory-query" element={<PdaRoutePermission title="库存查询" required={[PERMISSIONS.INVENTORY_VIEW]} allowNonOperator><PdaInventoryQueryPage /></PdaRoutePermission>} />
              {/* 商品绑货架（扫货架码/库位码 + 扫商品码绑定；同仓只读可看，写操作需库房执行权限） */}
              <Route path="rack-binding" element={<PdaRoutePermission title="商品绑货架" mode="any" required={[PERMISSIONS.RACK_VIEW, PERMISSIONS.RACK_UPDATE, PERMISSIONS.LOCATION_VIEW, PERMISSIONS.LOCATION_UPDATE, PERMISSIONS.INVENTORY_CONTAINER_MOVE]}><PdaRackBindingPage /></PdaRoutePermission>} />
              {/* 同仓库内移库（调整在库容器库位，不动库存数量） */}
              <Route path="move" element={<PdaRoutePermission title="库内移库" required={[PERMISSIONS.INVENTORY_CONTAINER_MOVE]}><PdaMovePage /></PdaRoutePermission>} />
              <Route path="sale-return" element={<PdaRoutePermission title="销售退货" required={[PERMISSIONS.RETURN_ORDER_VIEW]}><PdaSaleReturnListPage /></PdaRoutePermission>} />
              <Route path="sale-return/:id/receive" element={<PdaRoutePermission title="退货收货" required={[PERMISSIONS.RETURN_ORDER_VIEW]}><PdaSaleReturnReceivePage /></PdaRoutePermission>} />
              <Route path="sale-return/:id/putaway" element={<PdaRoutePermission title="退货上架" required={[PERMISSIONS.RETURN_ORDER_VIEW]}><PdaSaleReturnPutawayPage /></PdaRoutePermission>} />
            </Route>
          </Route>

          </Route>

  </>
}
