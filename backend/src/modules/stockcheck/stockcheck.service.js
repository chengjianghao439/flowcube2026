const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { MOVE_TYPE, writeInventoryLog, writeStockMovementLogs } = require('../../engine/inventoryEngine')
const { assertStockcheckLossSupported, adjustContainersForStockcheck, createContainer, promotePendingContainerToActive, SOURCE_TYPE, CONTAINER_STATUS, lockStockDimension, syncStockFromContainers } = require('../../engine/containerEngine')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { beginResourceOperationRequest, completeOperationRequest, failOperationRequest, creationFingerprint } = require('../../utils/operationRequest')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { assertInScope } = require('../../utils/warehouseScope')
const { assertQtyPrecision, assertQtyPrecisionWith, loadQtyPolicies } = require('../../utils/qtyPrecision')  // 商品级数量精度开关（迁移 254）
const { roundQty } = require('../../utils/unitConversion')
const { findAll, findById, listPendingScanChecks, getScanItems } = require('./stockcheck.query')
const { readDetail } = require('./stockcheck.detail')
const { lockedCandidates, assertSelectedProducts } = require('./stockcheck.candidates')
const { saveItemContainerScans, saveLocationContainerScans } = require('./stockcheck.scan')
const { assertFormalVersion, itemVersion, reviewVersion } = require('./stockcheck.versions')
const { scopeLockedError, lockLocationScope, assertLocationInScope, readCountBooks, bookBaseline, recordCountScope, verifyCount } = require('./stockcheck.scope')
const getEnqueueQtyChangedContainerLabels = () => require('../print-jobs/print-jobs.service').enqueueQtyChangedContainerLabels

const genNo = conn => generateDailyCode(conn, 'SC', 'inventory_checks', 'check_no')

function assertValidActualQty(actualQty) {
  const normalized = Number(actualQty)
  if (!Number.isFinite(normalized) || normalized < 0) {
    throw new AppError('实盘数量必须为大于或等于 0 的数字', 400)
  }
  return normalized
}

/**
 * 盘点账面口径统一入口：
 * - 只统计 ACTIVE 容器（与主库存事实层一致）
 * - 明确排除待上架/空容器/作废容器，避免生成第二套库存口径
 */
async function listBookStocksFromActiveContainers(conn, warehouseId, productIds = null, locationIds = []) {
  const hasFilter = Array.isArray(productIds) && productIds.length > 0
  const [rows] = await conn.query(
    `SELECT
        c.product_id,
        COALESCE(SUM(c.remaining_qty), 0) AS quantity,
        p.code AS product_code,
        p.name AS product_name,
        p.unit,
        p.article_number,
        p.spec,
        p.color
     FROM inventory_containers c
     JOIN product_items p ON c.product_id = p.id
     WHERE c.warehouse_id = ?
       AND c.status = ?
       AND c.deleted_at IS NULL
       AND p.deleted_at IS NULL
       ${locationIds.length ? 'AND c.location_id IN (?)' : ''}
       ${hasFilter ? `AND c.product_id IN (${productIds.map(() => '?').join(',')})` : ''}
     GROUP BY c.product_id, p.code, p.name, p.unit
     HAVING COALESCE(SUM(c.remaining_qty), 0) > 0`,
    [warehouseId, CONTAINER_STATUS.ACTIVE, ...(locationIds.length ? [locationIds] : []), ...(hasFilter ? productIds : [])],
  )
  return rows
}

function formatLocationScopeValue(codes) {
  if (!codes.length) return null
  if (codes.length <= 3) return codes.join('、').slice(0, 64)
  return `${codes.slice(0, 2).join('、')} 等 ${codes.length} 个库位`.slice(0, 64)
}

// 新建盘点单，自动拉取该仓库有库存的商品为盘点明细；异常审查转入时以 status=0（草稿）落库
async function create({ warehouseId, warehouseName, remark, operator, scopeWarehouseIds = null, checkType = 1, scopeType = null, scopeValue = null, productIds = null, locationIds = null, status = 1, sourceType = null, requestKey = null }, borrowedConnection = null) {
  assertInScope(scopeWarehouseIds, warehouseId, '盘点单')
  if (checkType !== 1 && checkType !== 2) throw new AppError('盘点类型无效', 400, 'STOCKCHECK_TYPE_INVALID')
  const type = checkType
  const isCandidateScope = type === 2 && (scopeType === 'abc' || scopeType === 'zone')
  const initialStatus = Number(status) === 0 ? 0 : 1
  const isLocationScope = type === 2 && scopeType === 'location'
  const uniqueLocationIds = isLocationScope
    ? [...new Set((Array.isArray(locationIds) ? locationIds : []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))]
    : []
  const resolvedSourceType = sourceType || (type === 2 && scopeType === 'abc' ? 'cycle' : 'manual')
  if (isLocationScope && !uniqueLocationIds.length) {
    throw new AppError('按库位抽盘至少需要选择一个库位', 400, 'STOCKCHECK_LOCATION_SCOPE_REQUIRED')
  }
  if (type === 2 && !isLocationScope && (!Array.isArray(productIds) || !productIds.length)) {
    throw new AppError('循环抽盘须选择有货商品', 400, 'STOCKCHECK_PRODUCT_SCOPE_REQUIRED')
  }
  const conn = borrowedConnection || await pool.getConnection()
  try {
    if (!borrowedConnection) {
      // The stock read after the product policy locks needs the latest committed data.
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      await conn.beginTransaction()
    }
    const requestState = requestKey ? await require('./stockcheck.create-receipt').beginStockcheckCreate(conn, {
      requestKey,
      userId: operator?.userId ?? null,
      payload: {
        warehouseId,
        checkType: type,
        scopeType: type === 2 ? scopeType : null,
        scopeValue: type === 2 ? scopeValue : null,
        productIds: type === 2 && !isLocationScope ? productIds : null,
        locationIds: isLocationScope ? uniqueLocationIds : null,
        status: initialStatus,
        sourceType: resolvedSourceType,
        remark: remark || null,
      },
    }) : null
    if (requestState?.replay) {
      const receipt = await require('../../utils/creationReplay').readCreationBinding(conn, requestState)
      await require('./stockcheck.create-receipt').assertStockcheckCreateResult(conn, receipt, scopeWarehouseIds, {
        lock: true, warehouseId, action: requestState.action, fingerprint: requestState.fingerprint,
        userId: requestState.userId, legacyBody: requestState.legacyBody,
      })
      if (!borrowedConnection) await conn.rollback()
      return requestState.responseData
    }

    let effectiveProductIds = productIds
    let effectiveScopeValue = type === 2 ? scopeValue : null
    let effectiveWarehouseName = warehouseName
    if (isCandidateScope) {
      const current = await lockedCandidates(conn, warehouseId, scopeType, scopeValue)
      assertSelectedProducts(productIds, current.productIds)
      effectiveScopeValue = current.scopeValue
      effectiveWarehouseName = current.warehouseName
    }
    let scopeLocationIdsJson = null
    if (isLocationScope) {
      const [locRows] = await conn.query(
        `SELECT id, code FROM warehouse_locations
          WHERE id IN (${uniqueLocationIds.map(() => '?').join(',')})
            AND warehouse_id = ? AND status = 1 AND deleted_at IS NULL
          ORDER BY code ASC FOR SHARE`,
        [...uniqueLocationIds, warehouseId],
      )
      if (locRows.length !== uniqueLocationIds.length) {
        throw new AppError('存在无效或不属于所选仓库的库位，请重新选择', 400, 'STOCKCHECK_LOCATION_INVALID')
      }
      effectiveScopeValue = formatLocationScopeValue(locRows.map((l) => l.code))
      scopeLocationIdsJson = JSON.stringify(locRows.map((l) => Number(l.id)))
      const [prodOnLocs] = await conn.query(
        `SELECT DISTINCT product_id FROM inventory_containers
          WHERE warehouse_id = ?
            AND location_id IN (${uniqueLocationIds.map(() => '?').join(',')})
            AND status = ?
            AND remaining_qty > 0
            AND deleted_at IS NULL`,
        [warehouseId, ...uniqueLocationIds, CONTAINER_STATUS.ACTIVE],
      )
      effectiveProductIds = prodOnLocs.map((p) => Number(p.product_id))
      if (!effectiveProductIds.length) {
        throw new AppError('所选库位当前没有在库商品，无需创建盘点单', 400, 'STOCKCHECK_LOCATION_EMPTY')
      }
    }

    const checkNo = await genNo(conn)
    const [r] = await conn.query(
      `INSERT INTO inventory_checks (check_no,warehouse_id,warehouse_name,check_type,scope_type,scope_value,scope_location_ids_json,source_type,status,remark,operator_id,operator_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [checkNo, warehouseId, effectiveWarehouseName, type, type === 2 ? scopeType : null, effectiveScopeValue, scopeLocationIdsJson, resolvedSourceType, initialStatus, remark || null, operator.userId, operator.realName]
    )
    const checkId = r.insertId
    // 盘点账面数必须与主库存事实层一致：只统计 ACTIVE 容器，不信任全容器汇总。
    // 循环抽盘(type=2)只拉命中范围的商品；全盘(type=1)拉全仓（productIds 传 null）。
    const candidates = await listBookStocksFromActiveContainers(conn, warehouseId, type === 2 ? effectiveProductIds : null, uniqueLocationIds)
    const candidateIds = candidates.map(s => Number(s.product_id))
    const uniqueRequestedIds = type === 2 ? [...new Set(effectiveProductIds.map(Number).filter(n => n > 0))] : []
    const policyTargetIds = resolvedSourceType === 'shortage_review'
      ? [...new Set([...candidateIds, ...uniqueRequestedIds])]
      : candidateIds
    const policies = await loadQtyPolicies(conn, policyTargetIds)
    // Lock the discovered products in ascending order before reading the book
    // facts used by this check. Restrict the second read to those locked IDs;
    // stock for a newly appearing SKU belongs to a subsequent check.
    const books = await readCountBooks(conn, { warehouse_id: warehouseId },
      policyTargetIds.map(product_id => ({ product_id })), uniqueLocationIds, 'create')
    let stocks = candidates.map(s => ({ ...s, quantity: books.get(Number(s.product_id)).qty })).filter(s => s.quantity > 0)
    if (resolvedSourceType === 'shortage_review' && uniqueRequestedIds.length) {
      const existingSet = new Set(stocks.map(s => Number(s.product_id)))
      const missingIds = uniqueRequestedIds.filter(pid => !existingSet.has(pid))
      if (missingIds.length) {
        const [prodRows] = await conn.query(
          `SELECT id AS product_id, code AS product_code, name AS product_name, unit
             FROM product_items
            WHERE id IN (${missingIds.map(() => '?').join(',')}) AND deleted_at IS NULL`,
          missingIds,
        )
        stocks = [
          ...stocks,
          ...prodRows.map(p => ({ ...p, quantity: books.get(Number(p.product_id)).qty })),
        ]
      }
    }
    if (isCandidateScope) {
      assertSelectedProducts(uniqueRequestedIds, stocks.map(s => s.product_id))
    }
    if (type === 2 && !stocks.length) throw new AppError('该抽盘范围内没有有货商品，无需盘点', 400)
    // 全盘(1) 同样不能建出 0 明细的空单：PDA 扫码盘点按明细 INNER JOIN 过滤，
    // 空单在 PDA 永远不出现，ERP 打开是空白表格，单据卡在「进行中」无人能收口
    //（2026-09-17 验收 ISSUE-009：开发库 SC20260917005 就是这样卡住的）。
    if (!stocks.length) throw new AppError('该仓库当前没有在库商品，无需创建盘点单', 400)
    for (const s of stocks) assertQtyPrecisionWith(policies.get(Number(s.product_id)), s.quantity, '盘点账面数量')
    if (stocks.length) {
      await conn.query(
        `INSERT INTO inventory_check_items (check_id,product_id,product_code,product_name,unit,book_qty,count_scope_json) VALUES ?`,
        [stocks.map(s => [checkId, s.product_id, s.product_code, s.product_name, s.unit, s.quantity,
          bookBaseline(books.get(Number(s.product_id)))])],
      )
    }
    const result = {
      id: checkId, checkNo, status: initialStatus,
      ...(requestState?.fingerprint && { warehouseId: Number(warehouseId), requestFingerprint: requestState.fingerprint }),
    }
    if (requestState) {
      await completeOperationRequest(conn, requestState, {
        data: result,
        message: initialStatus === 0 ? '盘点草稿已创建' : '创建成功',
        resourceType: 'stockcheck',
        resourceId: checkId,
      })
    }
    if (!borrowedConnection) await conn.commit()
    return result
  } catch (error) {
    if (!borrowedConnection) await conn.rollback()
    throw error
  } finally {
    if (!borrowedConnection) conn.release()
  }
}

// 提交盘点，批量调整库存（仅限审批通过的盘点单，由有效绑定 PDA 执行落账）
async function submit(id, operator, scopeWarehouseIds = null, requestKey = null, pdaWarehouseId = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    assertPdaWarehouse(checkRow, pdaWarehouseId)
    // 幂等（2026-08-22 补）：盘点提交是多表写事务，连点两次/断网重试会重复入账
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'stockcheck.submit',
      userId: operator?.userId ?? null,
      // 与下方 completeOperationRequest 同一组 resourceType/resourceId，旧行兼容判断才有意义
      resourceType: 'stockcheck',
      resourceId: id,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }
    const rule = assertStatusAction('stockcheck', 'submit', checkRow.status)
    const [itemRows] = await conn.query(
      'SELECT * FROM inventory_check_items WHERE check_id=? ORDER BY id ASC', [id])
    const check = {
      id: Number(checkRow.id),
      checkNo: checkRow.check_no,
      warehouseId: Number(checkRow.warehouse_id),
      items: itemRows.map(r => ({
        id:r.id,
        productId:r.product_id,
        productName:r.product_name,
        unit:r.unit,
        bookQty:Number(r.book_qty),
        actualQty:r.actual_qty!=null?Number(r.actual_qty):null,
        diffQty:r.diff_qty!=null?Number(r.diff_qty):null,
      })),
    }
    const unfilled = check.items.filter(i=>i.actualQty===null)
    if(unfilled.length) throw new AppError(`还有 ${unfilled.length} 条明细未填写实盘数量`,400)
    check.items.forEach(item => { item.actualQty = assertValidActualQty(item.actualQty) })
    await assertQtyPrecision(conn, check.items.flatMap(item => [
      { productId:item.productId, qty:item.bookQty, label:'盘点账面数量' },
      { productId:item.productId, qty:item.actualQty, label:'盘点实盘数量' },
      { productId:item.productId, qty:item.diffQty, label:'盘点差异数量' },
    ]))

    // 统一加锁顺序：先按 product_id 升序对每个被盘商品取 inventory_stock 维度锁，再做账面
    // 漂移校验(verifyCount 会 FOR UPDATE 锁容器)与调整。否则本事务是「先容器后 stock」，
    // 与出库(moveStock)/上架(lockStockDimension)的「先 stock 后容器」相反，盘点提交与并发
    // 出库/上架会 ABBA 死锁（见 containerEngine.lockStockDimension 注释）。
    const lockProductIds = [...new Set(check.items.map(i => Number(i.productId)))].sort((a, b) => a - b)
    for (const productId of lockProductIds) {
      await lockStockDimension(conn, productId, check.warehouseId)
    }

    // 先整单锁定并核对正式记录；有明确盘零证据的空清单同样逐箱结算，不能落入全仓 FIFO。
    const byItem = await verifyCount(conn, checkRow, itemRows, true)
    const scanLosses = new Map()
    const scanGains = new Map()
    for (const item of check.items) {
      const { boxes: bookContainers, scans: scanRows, scanDriven, surplusTotal } = byItem.get(Number(item.id))
      if (scanDriven) {
        const scannedMap = new Map(scanRows.map(r => [Number(r.container_id), Number(r.counted_qty)]))
        const losses = []
        const gains = []
        for (const bc of bookContainers) {
          const counted = scannedMap.get(Number(bc.id)) ?? 0
          const remaining = Number(bc.remaining_qty)
          if (counted > remaining + 1e-9) {
            gains.push({
              id: Number(bc.id),
              barcode: bc.barcode,
              containerType: Number(bc.container_type || 1),
              gain: roundQty(counted - remaining),
              nextQty: roundQty(counted),
            })
          } else if (remaining - counted > 1e-9) {
            losses.push({
              id: Number(bc.id),
              barcode: bc.barcode,
              containerType: Number(bc.container_type || 1),
              lose: roundQty(remaining - counted),
              left: roundQty(counted),
            })
          }
        }
        scanLosses.set(item.id, losses)
        scanGains.set(item.id, gains)
        const netLoss = roundQty(
          losses.reduce((sum, l) => sum + l.lose, 0)
          - gains.reduce((sum, g) => sum + g.gain, 0)
          - surplusTotal,
        )
        if (netLoss > 0) await assertStockcheckLossSupported(conn, {
          productId: item.productId, warehouseId: check.warehouseId, lossQty: netLoss, productName: item.productName,
        })
      } else if (item.diffQty < 0) {
        await assertStockcheckLossSupported(conn, {
          productId: item.productId, warehouseId: check.warehouseId, lossQty: -item.diffQty, productName: item.productName,
        })
      }
    }
    // 全部行预检通过后才写库存；激活无码盘盈新容器、更新已有容器盘盈/盘亏。
    for (const item of check.items) {
      const { surplus: itemSurplus, warehouseQty } = byItem.get(Number(item.id))
      const gains = scanGains.get(item.id) || []
      if (scanLosses.has(item.id) || gains.length || itemSurplus.length) {
        const before = warehouseQty
        const losses = scanLosses.get(item.id) || []
        let mutated = false
        if (losses.length) {
          mutated = true
          const states = losses.map(l => l.left === 0 ? CONTAINER_STATUS.EMPTY : CONTAINER_STATUS.ACTIVE)
          const params = []
          let updateSql = 'UPDATE inventory_containers SET remaining_qty = CASE id '
          losses.forEach((l) => { updateSql += 'WHEN ? THEN ? '; params.push(l.id, l.left) })
          updateSql += 'END, status = CASE id '
          losses.forEach((l, i) => { updateSql += 'WHEN ? THEN ? '; params.push(l.id, states[i]) })
          updateSql += 'END WHERE id IN ('
          params.push(...losses.map(l => l.id))
          updateSql += losses.map(() => '?').join(',') + ')'
          await conn.query(updateSql, params)
        }
        if (gains.length) {
          mutated = true
          const params = []
          let updateSql = 'UPDATE inventory_containers SET remaining_qty = CASE id '
          gains.forEach((g) => { updateSql += 'WHEN ? THEN ? '; params.push(g.id, g.nextQty) })
          updateSql += 'END WHERE id IN ('
          params.push(...gains.map(g => g.id))
          updateSql += gains.map(() => '?').join(',') + ')'
          await conn.query(updateSql, params)
        }
        for (const s of itemSurplus) {
          mutated = true
          await promotePendingContainerToActive(conn, Number(s.container_id), item.productId, check.warehouseId)
        }
        if (!mutated) continue
        const after = await syncStockFromContainers(conn, item.productId, check.warehouseId)
        // 单据净额可能为零，但每箱仍有独立出入。按现有调整顺序衔接全仓结余。
        await writeStockMovementLogs(conn, {
          moveType: MOVE_TYPE.STOCKCHECK,
          productId: item.productId,
          warehouseId: check.warehouseId,
          beforeQty: before,
          afterQty: after,
          refType: 'stockcheck',
          refId: check.id,
          refNo: check.checkNo,
          sourceType: SOURCE_TYPE.STOCKCHECK,
          sourceRefId: check.id,
          operatorId: operator.userId,
          operatorName: operator.realName,
        }, [
          ...losses.map(loss => ({
            type: 2, containerId: loss.id, quantity: loss.lose,
            remark: `盘点盘亏 ${check.checkNo}：条码 ${loss.barcode} 账面少 ${loss.lose}${loss.left === 0 ? '（未扫到，整只计亏）' : ''}`,
          })),
          ...gains.map(gain => ({
            type: 1, containerId: gain.id, quantity: gain.gain,
            remark: `盘点盘盈 ${check.checkNo}：条码 ${gain.barcode} 实盘多 ${gain.gain}`,
          })),
          ...itemSurplus.map(s => ({
            type: 1, containerId: Number(s.container_id), quantity: Number(s.qty),
            remark: `盘点无码盘盈建标 ${check.checkNo}：条码 ${s.barcode} 库位 ${s.location_code}`,
          })),
        ])
        const reprintContainers = [
          ...losses.filter((loss) => loss.left > 0).map((loss) => ({
            containerId: loss.id,
            barcode: loss.barcode,
            containerType: loss.containerType,
            qty: loss.left,
            productName: item.productName,
            requestPurpose: 'reprint',
            jobUniqueKey: `stockcheck_loss_${check.id}_${loss.id}`,
          })),
          ...gains.map((gain) => ({
            containerId: gain.id,
            barcode: gain.barcode,
            containerType: gain.containerType,
            qty: gain.nextQty,
            productName: item.productName,
            requestPurpose: 'reprint',
            jobUniqueKey: `stockcheck_gain_exist_${check.id}_${gain.id}`,
          })),
        ]
        if (reprintContainers.length) {
          await getEnqueueQtyChangedContainerLabels()({
            conn,
            warehouseId: check.warehouseId,
            createdBy: operator?.userId ?? null,
            containers: reprintContainers,
          })
        }
        continue
      }

      if (item.diffQty === 0) continue

      // 容器路径：盘盈创建新容器，盘亏 FIFO 扣减容器，同步刷新缓存
      const { before, after, createdContainerId, createdBarcode, createdQty, primaryDeductContainerId, deducted } = await adjustContainersForStockcheck(conn, {
        productId:    item.productId,
        productName:  item.productName,
        warehouseId:  check.warehouseId,
        diffQty:      item.diffQty,
        unit:         item.unit,
        sourceRefType: 'stockcheck',
        sourceRefId:  check.id,
        sourceRefNo:  check.checkNo,
        remark:       `盘点调整 ${check.checkNo}`,
      })

      // 规则：非散件盒盘盈新建或盘亏后留有余量，一律自动打印新数量标签。
      const labelTargets = []
      if (item.diffQty > 0 && createdContainerId && createdBarcode) {
        labelTargets.push({
          containerId: createdContainerId,
          barcode: createdBarcode,
          containerType: 1,
          qty: createdQty || item.diffQty,
          productName: item.productName,
          requestPurpose: 'initial',
          jobUniqueKey: `stockcheck_gain_${check.id}_${createdContainerId}`,
        })
      } else if (item.diffQty < 0 && Array.isArray(deducted)) {
        for (const d of deducted) {
          if (Number(d.remainingAfter) > 0) {
            labelTargets.push({
              containerId: d.containerId,
              barcode: d.barcode,
              containerType: d.containerType,
              qty: d.remainingAfter,
              productName: item.productName,
              requestPurpose: 'reprint',
              jobUniqueKey: `stockcheck_deduct_${check.id}_${d.containerId}`,
            })
          }
        }
      }
      if (labelTargets.length) {
        await getEnqueueQtyChangedContainerLabels()({
          conn,
          warehouseId: check.warehouseId,
          createdBy: operator?.userId ?? null,
          containers: labelTargets,
        })
      }

      const containerId = item.diffQty > 0 ? createdContainerId : primaryDeductContainerId

      // 写库存变动日志
      await writeInventoryLog(conn, {
        moveType: MOVE_TYPE.STOCKCHECK,
        type: item.diffQty > 0 ? 1 : 2,     // 盘盈=1(入库方向), 盘亏=2(出库方向)
        productId: item.productId,
        warehouseId: check.warehouseId,
        quantity: Math.abs(item.diffQty),
        beforeQty: before,
        afterQty: after,
        refType: 'stockcheck',
        refId: check.id,
        refNo: check.checkNo,
        containerId,
        sourceType: SOURCE_TYPE.STOCKCHECK,
        sourceRefId: check.id,
        remark: `盘点调整 ${check.checkNo}（差异 ${item.diffQty > 0 ? '+' : ''}${item.diffQty}）`,
        operatorId: operator.userId,
        operatorName: operator.realName,
      })
    }
    await compareAndSetStatus(conn, {
      table: 'inventory_checks',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '盘点单',
    })
    // 提交时刻固化盘点行不含税单位成本快照（供会计盘盈/盘亏凭证读取，防止历史凭证随均价漂移）
    await conn.query(
      `UPDATE inventory_check_items ici
       JOIN product_items p ON p.id = ici.product_id
       SET ici.unit_cost_snapshot = COALESCE(NULLIF(p.avg_cost, 0), NULLIF(p.cost_price, 0), 0)
       WHERE ici.check_id = ? AND ici.unit_cost_snapshot IS NULL`,
      [id],
    )
    // 循环盘覆盖游标：本单涉及商品刷新 last_counted_at（全盘/抽盘都写，统一游标）。同事务、不碰库存。
    for (const pid of lockProductIds) {
      await conn.query(
        `INSERT INTO inventory_count_coverage (warehouse_id,product_id,last_counted_at,last_check_id)
         VALUES (?,?,NOW(),?)
         ON DUPLICATE KEY UPDATE last_counted_at=NOW(), last_check_id=VALUES(last_check_id)`,
        [check.warehouseId, pid, id],
      )
    }
    await completeOperationRequest(conn, requestState, {
      data: { id: Number(id), checkNo: check.checkNo },
      message: '盘点已提交',
      resourceType: 'stockcheck',
      resourceId: Number(id),
    })
    await conn.commit()
    try {
      const { notifyFulfillment } = require('../fulfillment/fulfillment.refresh')
      for (const pid of lockProductIds) {
        notifyFulfillment('stock', `${pid}:${Number(check.warehouseId)}`)
      }
    } catch { /* 事务已提交，履约刷新异常不回滚盘点结果 */ }
  } catch(e){ await conn.rollback(); throw e }
  finally { conn.release() }
}

function assertPdaWarehouse(checkRow, warehouseId) {
  if (!warehouseId) throw new AppError('请先在 PDA 上选择作业仓库', 403, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
  if (Number(warehouseId) !== Number(checkRow.warehouse_id)) {
    throw new AppError('当前作业仓库与盘点单仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
  }
}

async function refreshItem(id, itemId, scopeWarehouseIds, { operator, pdaWarehouseId, requestKey, expectedFormalVersion } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    assertPdaWarehouse(checkRow, pdaWarehouseId)
    if (!requestKey?.trim() || requestKey.length > 80) throw new AppError('请重新发起重盘', 400, 'REQUEST_KEY_INVALID')
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey, action: 'stockcheck.refresh', userId: operator.userId, resourceType: 'stockcheck', resourceId: id,
    })
    if (requestState.replay) {
      const original = requestState.responseData
      if (original?.checkId !== id || original.itemId !== itemId || original.previousVersion !== expectedFormalVersion) {
        throw new AppError('重盘请求与原明细不一致，请核对最新记录', 409, 'REQUEST_KEY_CONFLICT')
      }
      await conn.rollback()
      return original
    }
    assertStatusAction('stockcheck', 'edit', checkRow.status)
    const scope = await lockLocationScope(conn, checkRow)
    const [[item]] = await conn.query(
      'SELECT id, product_id, product_name, actual_qty, count_scope_json FROM inventory_check_items WHERE id=? AND check_id=? FOR UPDATE',
      [itemId, id],
    )
    if (!item) throw new AppError('盘点明细不存在', 404)
    const books = await readCountBooks(conn, checkRow, [item], scope, 'refresh')
    const book = books.get(Number(item.product_id))
    if (book.boxes.some(box => box.locked_by_task_id != null)) throw scopeLockedError()
    // 重盘会清除该行已有实盘，不能用打开旧页面时的选择覆盖另一台 PDA 的新结果。
    const [rows] = await conn.query(
      'SELECT container_id, counted_qty, scanned_location_id, expected_location_id, location_mismatch FROM inventory_check_item_containers WHERE check_item_id=? ORDER BY container_id FOR UPDATE',
      [item.id],
    )
    assertFormalVersion(itemVersion(item, rows), expectedFormalVersion, '商品')
    await conn.query(
      'UPDATE inventory_check_items SET book_qty=?, actual_qty=NULL, diff_qty=NULL, count_scope_json=? WHERE id=?',
      [book.qty, bookBaseline(book, item), item.id],
    )
    // 账面变了说明期间有出入库，之前扫的那一轮已不可信，必须重扫
    await conn.query('DELETE FROM inventory_check_item_containers WHERE check_item_id=?', [item.id])
    const data = { checkId: id, itemId: Number(item.id), productName: item.product_name, bookQty: book.qty, previousVersion: expectedFormalVersion }
    await completeOperationRequest(conn, requestState, {
      data, message: '重盘账面已刷新', resourceType: 'stockcheck', resourceId: id,
    })
    await conn.commit()
    return data
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// 确认下发草稿盘点单（0→1）：下发前按最新在库容器刷新账面数，随后出现在 PDA 扫码盘点池
async function confirmDraft(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    const rule = assertStatusAction('stockcheck', 'confirm', checkRow.status)
    const scope = await lockLocationScope(conn, checkRow)
    const [items] = await conn.query(
      'SELECT id, product_id FROM inventory_check_items WHERE check_id=? ORDER BY id ASC FOR UPDATE',
      [id],
    )
    if (!items.length) throw new AppError('草稿盘点单没有商品明细，无法下发', 400)
    const books = await readCountBooks(conn, checkRow, items, scope, 'refresh')
    const caseParts = []
    const caseParams = []
    const baselines = []
    const ids = []
    for (const it of items) {
      const book = books.get(Number(it.product_id))
      caseParts.push('WHEN ? THEN ?')
      caseParams.push(it.id, book.qty)
      baselines.push(it.id, bookBaseline(book))
      ids.push(it.id)
    }
    if (ids.length) {
      await conn.query(
        `UPDATE inventory_check_items
            SET book_qty = CASE id ${caseParts.join(' ')} END,
                actual_qty = NULL,
                diff_qty = NULL, count_scope_json = CASE id ${caseParts.join(' ')} END
          WHERE id IN (${ids.map(() => '?').join(',')})`,
        [...caseParams, ...baselines, ...ids],
      )
    }
    await compareAndSetStatus(conn, {
      table: 'inventory_checks',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '盘点单',
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// 草稿态移除单行商品
async function removeDraftItem(id, itemId, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, columns: 'id, status, warehouse_id', entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    assertStatusAction('stockcheck', 'removeDraftItem', checkRow.status)
    const [[item]] = await conn.query(
      'SELECT id FROM inventory_check_items WHERE id=? AND check_id=? FOR UPDATE',
      [itemId, id],
    )
    if (!item) throw new AppError('盘点明细不存在', 404)
    await conn.query('DELETE FROM inventory_check_items WHERE id=?', [itemId])
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function cancel(id, scopeWarehouseIds = null, { draftOnly = false, pdaWarehouseId, operator, requestKey } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, columns: 'id, status, warehouse_id', entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    if (!draftOnly) assertPdaWarehouse(checkRow, pdaWarehouseId)
    const request = await beginResourceOperationRequest(conn, {
      requestKey, action: draftOnly ? 'stockcheck.cancel-draft' : 'stockcheck.cancel',
      userId: operator?.userId, resourceType: 'stockcheck', resourceId: id,
    })
    if (request.replay) {
      await conn.commit()
      return
    }
    // 以锁住的单据状态为准，电脑上已经打开的旧草稿不能取消已下发的任务。
    if (draftOnly) {
      if (Number(checkRow.status) !== 0) throw new AppError('盘点单已不是草稿，请刷新查看', 409, 'STOCKCHECK_NOT_DRAFT')
    } else {
      if (Number(checkRow.status) === 0) throw new AppError('盘点任务尚未下发', 409, 'STOCKCHECK_NOT_ISSUED')
    }
    const rule = assertStatusAction('stockcheck', 'cancel', checkRow.status)
    if (!draftOnly) {
      const [surplusRows] = await conn.query(
        `SELECT c.id AS container_id FROM inventory_check_surplus_entries e
         JOIN inventory_containers c ON c.id=e.container_id AND c.source_ref_type='stockcheck_surplus'
           AND c.source_ref_id=e.check_id AND c.warehouse_id=? AND c.status=? AND c.deleted_at IS NULL
         WHERE e.check_id=? ORDER BY c.id FOR UPDATE`,
        [checkRow.warehouse_id, CONTAINER_STATUS.PENDING_PUTAWAY, id],
      )
      if (surplusRows.length) {
        const ids = surplusRows.map(row => row.container_id)
        await conn.query(
          'UPDATE inventory_containers SET status = ? WHERE id IN (?) AND status = ?',
          [CONTAINER_STATUS.VOID, ids, CONTAINER_STATUS.PENDING_PUTAWAY],
        )
        await require('../print-jobs/print-jobs.service').voidPendingPrintJobsForContainers(conn, ids)
      }
    }
    await compareAndSetStatus(conn, {
      table: 'inventory_checks',
      id,
      fromStatus: [Number(checkRow.status)],
      toStatus: rule.to,
      entityName: '盘点单',
    })
    await completeOperationRequest(conn, request, {
      resourceType: 'stockcheck', resourceId: id, data: null, message: draftOnly ? '已取消草稿' : '已取消盘点',
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * PDA 盘点完毕，提交审批（无论是否有差异均须审批）。
 */
async function requestApproval(id, _operator, scopeWarehouseIds = null, pdaWarehouseId = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    assertPdaWarehouse(checkRow, pdaWarehouseId)
    const rule = assertStatusAction('stockcheck', 'requestApproval', checkRow.status)
    await verifyCount(conn, checkRow)
    await compareAndSetStatus(conn, {
      table: 'inventory_checks',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '盘点单',
      extraSet: { approval_requested_at: new Date(), reject_reason: null },
    })
    // 已持盘点单行锁。回传同一事务读到的提审结果，避免提交后再查失败或读到他人的后续审批。
    const detail = await readDetail(conn, id, scopeWarehouseIds)
    await conn.commit()
    return detail
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// 同一张盘点单可驳回后再次送审。审批与驳回都按查看时的正式数量及扫码版本核对。
async function reviewCount(id, action, operator, scopeWarehouseIds, pdaWarehouseId, { expectedReviewVersion, requestKey, reason } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const check = await lockStatusRow(conn, { table: 'inventory_checks', id, entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, check.warehouse_id, '盘点单')
    assertPdaWarehouse(check, pdaWarehouseId)
    const approving = action === 'approveDiff'
    const request = await beginResourceOperationRequest(conn, {
      requestKey, action: approving ? 'stockcheck.approve' : 'stockcheck.reject',
      userId: operator?.userId, resourceType: 'stockcheck', resourceId: id,
    })
    const rejectReason = !approving && reason ? String(reason).trim().slice(0, 500) : null
    if (request.replay) {
      const original = request.responseData
      if (original?.checkId !== id || original.reviewVersion !== expectedReviewVersion || original.rejectReason !== rejectReason) {
        throw new AppError('审批内容与原请求不一致，请刷新盘点单', 409, 'REQUEST_KEY_CONFLICT')
      }
      await conn.commit()
      return original
    }
    const rule = assertStatusAction('stockcheck', action, check.status)
    const [items] = await conn.query('SELECT * FROM inventory_check_items WHERE check_id=? ORDER BY id ASC', [id])
    const scansByItem = new Map(items.map(item => [Number(item.id), []]))
    if (items.length) {
      const [rows] = await conn.query(
        `SELECT check_item_id, container_id, counted_qty, scanned_location_id, expected_location_id, location_mismatch
           FROM inventory_check_item_containers WHERE check_item_id IN (?) ORDER BY id`, [[...scansByItem.keys()]],
      )
      for (const row of rows) scansByItem.get(Number(row.check_item_id)).push(row)
    }
    if (reviewVersion(check, items, scansByItem) !== expectedReviewVersion) {
      throw new AppError('盘点结果已变化，请刷新后重新核对', 409, 'STOCKCHECK_REVIEW_CHANGED')
    }
    if (approving) await verifyCount(conn, check, items)
    await compareAndSetStatus(conn, {
      table: 'inventory_checks', id, fromStatus: rule.from, toStatus: rule.to, entityName: '盘点单',
      extraSet: approving
        ? { approved_by: operator.userId, approved_by_name: operator.realName, approved_at: new Date(), reject_reason: null }
        : { reject_reason: rejectReason },
    })
    const data = { id, checkId: id, status: rule.to, reviewVersion: expectedReviewVersion, rejectReason }
    await completeOperationRequest(conn, request, {
      resourceType: 'stockcheck', resourceId: id, data, message: approving ? '已确认盘点结果' : '已驳回盘点结果',
    })
    await conn.commit()
    return data
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function approveDiff(id, operator, scopeWarehouseIds, pdaWarehouseId, options) {
  return reviewCount(id, 'approveDiff', operator, scopeWarehouseIds, pdaWarehouseId, options)
}

async function rejectDiff(id, { operator, reason } = {}, scopeWarehouseIds, pdaWarehouseId, options) {
  return reviewCount(id, 'rejectDiff', operator, scopeWarehouseIds, pdaWarehouseId, { ...options, reason })
}

/**
 * PDA 无现成条码的盘盈建标：按商品 + 扫描库位生成 PENDING_PUTAWAY 新容器与待手动打印标签，
 * 须复扫新标签确认，且在审批通过且 PDA 执行 submit 后才会正式转 ACTIVE 计入现货。
 */
async function registerSurplusEntry(id, itemId, { locationId, qty, remark = null }, operator, scopeWarehouseIds = null, pdaWarehouseId = null, requestKey = null) {
  const conn = await pool.getConnection()
  let validatingRequest = null
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    if (pdaWarehouseId == null) throw new AppError('设备尚未绑定仓库，无法登记盘盈', 403, 'PDA_WAREHOUSE_REQUIRED')
    if (Number(pdaWarehouseId) !== Number(checkRow.warehouse_id)) {
      throw new AppError('当前 PDA 设备绑定仓库与盘点单仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    if (requestKey?.length > 80) throw new AppError('请求键过长，请核对原操作', 400, 'REQUEST_KEY_INVALID')
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey, action: 'stockcheck.surplus', userId: operator.userId, resourceType: 'stockcheck', resourceId: id,
    })
    if (requestState.enabled && !requestState.replay) {
      await conn.query('SAVEPOINT before_surplus')
      validatingRequest = requestState
    }
    const { assertQtyScale } = require('../../utils/qtyPrecision')
    const rawQty = Number(qty)
    assertQtyScale(rawQty, '盘盈建标数量')
    if (!(rawQty > 0)) throw new AppError('盘盈数量必须大于 0', 400)
    const surplusQty = roundQty(rawQty)
    const note = remark?.trim() || null
    // 同一单内可以连续登记两箱同样的实物。指纹只比对原键内容，不能用来区分两次登记。
    const requestFingerprint = creationFingerprint({ itemId, locationId, qty: surplusQty, remark: note })
    if (requestState.replay) {
      const original = requestState.responseData
      if (original?.checkId !== id || original.requestFingerprint !== requestFingerprint) {
        throw new AppError('请求键对应的盘盈内容不同，请先核对原登记', 409, 'STOCKCHECK_SURPLUS_REQUEST_CONFLICT')
      }
      await conn.rollback()
      return original
    }
    if (rawQty > 9999999999.99) throw new AppError('单箱盘盈数量不能超过 9999999999.99', 400, 'QTY_INVALID')
    assertStatusAction('stockcheck', 'edit', checkRow.status)
    const [[item]] = await conn.query(
      'SELECT * FROM inventory_check_items WHERE id = ? AND check_id = ? FOR UPDATE',
      [itemId, id],
    )
    if (!item) throw new AppError('盘点明细不存在', 404)
    const [[loc]] = await conn.query(
      'SELECT id, warehouse_id, code FROM warehouse_locations WHERE id = ? AND deleted_at IS NULL AND status = 1 FOR SHARE',
      [locationId],
    )
    if (!loc) throw new AppError('目标库位不存在或已停用', 404)
    const scope = await lockLocationScope(conn, checkRow)
    assertLocationInScope(scope, locationId)
    if (Number(loc.warehouse_id) !== Number(checkRow.warehouse_id)) {
      throw new AppError(`库位 ${loc.code} 不属于本盘点仓库`, 400, 'LOCATION_WAREHOUSE_MISMATCH')
    }
    await assertQtyPrecision(conn, [{ productId: item.product_id, qty: rawQty, label: '盘盈建标数量' }])
    const books = await readCountBooks(conn, checkRow, [item], scope)
    const book = books.get(Number(item.product_id))
    // 建标本身不能代替现场清点，尤其不能将另一个尚未盘过的库位算成盘亏。
    const evidence = recordCountScope(checkRow, item, book)
    const complete = !book.boxes.length || (item.count_scope_json != null && item.actual_qty != null)

    validatingRequest = null
    const created = await createContainer(conn, {
      productId: Number(item.product_id),
      warehouseId: Number(checkRow.warehouse_id),
      locationId: Number(loc.id),
      initialQty: surplusQty,
      unit: item.unit,
      sourceType: SOURCE_TYPE.STOCKCHECK,
      sourceRefId: id,
      sourceRefType: 'stockcheck_surplus',
      sourceRefNo: checkRow.check_no,
      // 容器备注限 200 个字符，按 Unicode 码点取摘要。盘盈明细和指纹保留全文。
      remark: note ? [...note].slice(0, 200).join('') : `盘点无码盘盈建标 ${checkRow.check_no}`,
      containerStatus: CONTAINER_STATUS.PENDING_PUTAWAY,
    })

    // 打印模块已将渲染失败降级为可补打记录。写库异常必须和容器、回执一起回滚。
    const printRes = await getEnqueueQtyChangedContainerLabels()({
      conn,
      warehouseId: Number(checkRow.warehouse_id),
      createdBy: operator.userId,
      retainUnassignedJobId: true,
      containers: [{
        containerId: created.containerId,
        barcode: created.barcode,
        containerType: 1,
        qty: surplusQty,
        productName: item.product_name,
        requestPurpose: 'initial',
        jobUniqueKey: `stockcheck_surplus_new_${id}_${created.containerId}`,
      }],
    })
    const printJobId = printRes.printJobByContainerId[created.containerId] ?? null

    const [ins] = await conn.query(
      `INSERT INTO inventory_check_surplus_entries
         (check_id, check_item_id, product_id, location_id, location_code, qty, container_id, barcode, print_job_id, remark, created_by, created_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, itemId, Number(item.product_id), Number(loc.id), loc.code, surplusQty,
        created.containerId, created.barcode, printJobId, note,
        operator?.userId ?? null, operator?.realName ?? null,
      ],
    )

    const [[scanSum]] = await conn.query(
      'SELECT COALESCE(SUM(counted_qty), 0) AS total FROM inventory_check_item_containers WHERE check_item_id = ?',
      [itemId],
    )
    const [[surplusSum]] = await conn.query(
      'SELECT COALESCE(SUM(qty), 0) AS total FROM inventory_check_surplus_entries WHERE check_item_id = ?',
      [itemId],
    )
    const actualQty = roundQty(Number(scanSum?.total || 0) + Number(surplusSum?.total || 0))
    await conn.query(
      'UPDATE inventory_check_items SET actual_qty = ?, diff_qty = ?, count_scope_json = ? WHERE id = ?',
      [complete ? actualQty : null, complete ? roundQty(actualQty - Number(item.book_qty)) : null, JSON.stringify(evidence), itemId],
    )
    const result = {
      checkId: id,
      itemId,
      locationId,
      requestFingerprint,
      surplusId: Number(ins.insertId),
      containerId: created.containerId,
      barcode: created.barcode,
      locationCode: loc.code,
      qty: surplusQty,
      printJobId,
      actualQty: complete ? actualQty : null,
    }
    await completeOperationRequest(conn, requestState, { data: result, resourceType: 'stockcheck', resourceId: id })
    await conn.commit()
    return result
  } catch (e) {
    // 只有已授权、首次占键且尚未开始建箱的业务拒绝可确认为未执行。重放冲突及写入故障均不改回执。
    if (validatingRequest && e instanceof AppError && [400, 404, 409].includes(e.statusCode)) {
      try {
        await conn.query('ROLLBACK TO SAVEPOINT before_surplus')
        await failOperationRequest({ ...validatingRequest, conn, errorMessage: e.message })
        await conn.commit()
      } catch (failure) {
        await conn.rollback()
        throw failure
      }
    } else {
      await conn.rollback()
    }
    throw e
  } finally {
    conn.release()
  }
}

async function confirmSurplusBarcode(id, surplusId, { barcode }, scopeWarehouseIds = null, pdaWarehouseId = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    assertPdaWarehouse(checkRow, pdaWarehouseId)
    const [[entry]] = await conn.query(
      'SELECT * FROM inventory_check_surplus_entries WHERE id = ? AND check_id = ? FOR UPDATE',
      [surplusId, id],
    )
    if (!entry) throw new AppError('盘盈建标记录不存在', 404)
    assertLocationInScope(await lockLocationScope(conn, checkRow), entry.location_id)
    if (String(barcode || '').trim().toUpperCase() !== String(entry.barcode || '').trim().toUpperCase()) {
      throw new AppError(`扫描条码与盘盈新建条码 ${entry.barcode} 不一致`, 400, 'SURPLUS_BARCODE_MISMATCH')
    }
    // 取消会作废未入库的条码。仍持有盘点单行锁时核对状态，已确认的同码重试只读原结果。
    if (entry.label_confirmed_at == null) {
      assertStatusAction('stockcheck', 'edit', checkRow.status)
      await conn.query(
        'UPDATE inventory_check_surplus_entries SET label_confirmed_at = NOW() WHERE id = ?',
        [surplusId],
      )
    }
    await conn.commit()
    return { surplusId: Number(surplusId), barcode: entry.barcode, confirmed: true }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = { findAll, findById, create, confirmDraft, removeDraftItem, requestApproval, approveDiff, rejectDiff, registerSurplusEntry, confirmSurplusBarcode, submit, refreshItem, cancel, listPendingScanChecks, getScanItems, saveItemContainerScans, saveLocationContainerScans }
