/**
 * 仓库任务出库前留证照片（强制拍照闭环）
 *
 * 约定：
 * - 仅允许位图（image/jpeg、image/png、image/webp），经魔术字节校验拒绝 SVG 与伪造文件；
 * - 单任务最多上传 6 张，同任务同 sha256 幂等返回既有记录；
 * - 出库完成（status >= 7）后照片永久锁定，禁止删除或覆盖；
 * - 全部读取/上传/删除均经 assertTaskScope 校验用户仓库范围与 PDA 设备绑定仓。
 */
const crypto = require('node:crypto')
const multer = require('multer')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { successResponse } = require('../../utils/response')
const { hasValidImageMagicBytes } = require('../../utils/imageUpload')
const { assertTaskScope } = require('./warehouse-tasks.helpers')
const { WT_STATUS } = require('../../constants/warehouseTaskStatus')

const MAX_PHOTO_BYTES = 5 * 1024 * 1024
const MAX_PHOTOS_PER_TASK = 6
const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp'])

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PHOTO_BYTES, files: 1 },
})

const handleShipPhotoUpload = (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return next(new AppError('单张出库照片不能超过 5 MB，请压缩或重拍后上传', 400, 'SHIP_PHOTO_TOO_LARGE'))
      }
      return next(new AppError(err.message || '上传照片失败', 400))
    }
    next()
  })
}

function fmtPhoto(r) {
  return {
    id: Number(r.id),
    taskId: Number(r.task_id),
    saleOrderId: r.sale_order_id != null ? Number(r.sale_order_id) : null,
    warehouseId: Number(r.warehouse_id),
    mimeType: r.mime_type,
    byteSize: Number(r.byte_size),
    sha256: r.sha256,
    remark: r.remark || null,
    uploadedBy: r.uploaded_by != null ? Number(r.uploaded_by) : null,
    uploadedByName: r.uploaded_by_name || null,
    createdAt: r.created_at,
  }
}

async function listShipPhotosByTask(conn, taskId) {
  const [rows] = await conn.query(
    `SELECT id, task_id, sale_order_id, warehouse_id, mime_type, byte_size, sha256,
            remark, uploaded_by, uploaded_by_name, created_at
       FROM warehouse_task_ship_photos
      WHERE task_id = ?
      ORDER BY id ASC`,
    [taskId],
  )
  return rows.map(fmtPhoto)
}

async function listShipPhotos(taskId, { scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const tid = Number(taskId)
  if (!Number.isSafeInteger(tid) || tid <= 0) throw new AppError('任务编号无效', 400)
  const [[task]] = await pool.query(
    'SELECT id, warehouse_id FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL',
    [tid],
  )
  if (!task) throw new AppError('仓库任务不存在', 404)
  assertTaskScope(task, { scopeWarehouseIds, pdaWarehouseId })
  return listShipPhotosByTask(pool, tid)
}

async function uploadShipPhoto(taskId, file, { remark = null, operator = null, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const tid = Number(taskId)
  if (!Number.isSafeInteger(tid) || tid <= 0) throw new AppError('任务编号无效', 400)
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new AppError('请先拍摄或选择出库留证照片', 400, 'SHIP_PHOTO_MISSING')
  }
  const mime = String(file.mimetype || '').toLowerCase()
  if (!ALLOWED_MIMES.has(mime) || !hasValidImageMagicBytes(file.buffer, mime)) {
    throw new AppError('仅支持 JPG / PNG / WebP 图片格式，不支持 SVG 或其他文件', 400, 'SHIP_PHOTO_INVALID_FORMAT')
  }
  if (file.buffer.length > MAX_PHOTO_BYTES) {
    throw new AppError('单张出库照片不能超过 5 MB', 400, 'SHIP_PHOTO_TOO_LARGE')
  }
  const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex')
  const cleanRemark = remark ? String(remark).trim().slice(0, 120) : null

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[task]] = await conn.query(
      'SELECT id, status, sale_order_id, warehouse_id, cancel_requested_at, adjustment_requested_at FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
      [tid],
    )
    if (!task) throw new AppError('仓库任务不存在', 404)
    assertTaskScope(task, { scopeWarehouseIds, pdaWarehouseId })
    if (Number(task.status) >= WT_STATUS.SHIPPED) {
      throw new AppError('该任务已出库或已取消，不能继续上传出库照片', 409, 'SHIP_PHOTO_TASK_CLOSED')
    }

    const [[dup]] = await conn.query(
      `SELECT id, task_id, sale_order_id, warehouse_id, mime_type, byte_size, sha256,
              remark, uploaded_by, uploaded_by_name, created_at
         FROM warehouse_task_ship_photos
        WHERE task_id = ? AND sha256 = ?
        LIMIT 1`,
      [tid, sha256],
    )
    if (dup) {
      await conn.commit()
      return fmtPhoto(dup)
    }

    const [[{ cnt }]] = await conn.query(
      'SELECT COUNT(*) AS cnt FROM warehouse_task_ship_photos WHERE task_id = ?',
      [tid],
    )
    if (Number(cnt) >= MAX_PHOTOS_PER_TASK) {
      throw new AppError(`单笔出库任务最多上传 ${MAX_PHOTOS_PER_TASK} 张留证照片`, 400, 'SHIP_PHOTO_LIMIT_EXCEEDED')
    }

    const [ins] = await conn.query(
      `INSERT INTO warehouse_task_ship_photos
         (task_id, sale_order_id, warehouse_id, mime_type, byte_size, sha256, photo_data, remark, uploaded_by, uploaded_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tid,
        task.sale_order_id != null ? Number(task.sale_order_id) : null,
        Number(task.warehouse_id),
        mime,
        file.buffer.length,
        sha256,
        file.buffer,
        cleanRemark,
        operator?.userId ?? null,
        operator?.realName || operator?.username || null,
      ],
    )
    const [[inserted]] = await conn.query(
      `SELECT id, task_id, sale_order_id, warehouse_id, mime_type, byte_size, sha256,
              remark, uploaded_by, uploaded_by_name, created_at
         FROM warehouse_task_ship_photos
        WHERE id = ?`,
      [ins.insertId],
    )
    await conn.commit()
    return fmtPhoto(inserted)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function getShipPhotoBinary(taskId, photoId, { scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const tid = Number(taskId)
  const pid = Number(photoId)
  if (!Number.isSafeInteger(tid) || tid <= 0 || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new AppError('照片编号无效', 400)
  }
  const [[task]] = await pool.query(
    'SELECT id, warehouse_id FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL',
    [tid],
  )
  if (!task) throw new AppError('仓库任务不存在', 404)
  assertTaskScope(task, { scopeWarehouseIds, pdaWarehouseId })

  const [[photo]] = await pool.query(
    'SELECT id, mime_type, photo_data, sha256 FROM warehouse_task_ship_photos WHERE id = ? AND task_id = ?',
    [pid, tid],
  )
  if (!photo) throw new AppError('出库照片不存在', 404)
  return {
    id: Number(photo.id),
    mimeType: photo.mime_type,
    buffer: photo.photo_data,
    sha256: photo.sha256,
  }
}

async function deleteShipPhoto(taskId, photoId, { scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const tid = Number(taskId)
  const pid = Number(photoId)
  if (!Number.isSafeInteger(tid) || tid <= 0 || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new AppError('照片编号无效', 400)
  }
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[task]] = await conn.query(
      'SELECT id, status, warehouse_id FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
      [tid],
    )
    if (!task) throw new AppError('仓库任务不存在', 404)
    assertTaskScope(task, { scopeWarehouseIds, pdaWarehouseId })
    if (Number(task.status) >= WT_STATUS.SHIPPED) {
      throw new AppError('订单已出库，出库留证照片已永久锁定不可删除', 409, 'SHIP_PHOTO_LOCKED_AFTER_SHIP')
    }
    const [res] = await conn.query(
      'DELETE FROM warehouse_task_ship_photos WHERE id = ? AND task_id = ?',
      [pid, tid],
    )
    if (!res.affectedRows) throw new AppError('出库照片不存在', 404)
    await conn.commit()
    return { deleted: true, id: pid }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

const listShipPhotosHandler = async (req, res, next) => {
  try {
    const data = await listShipPhotos(+req.params.id, {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data)
  } catch (e) { next(e) }
}

const uploadShipPhotoHandler = async (req, res, next) => {
  try {
    const data = await uploadShipPhoto(+req.params.id, req.file, {
      remark: req.body?.remark ?? null,
      operator: {
        userId: req.user?.userId ?? null,
        username: req.user?.username ?? null,
        realName: req.user?.realName ?? null,
      },
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '出库留证照片上传成功')
  } catch (e) { next(e) }
}

const getShipPhotoImageHandler = async (req, res, next) => {
  try {
    const img = await getShipPhotoBinary(+req.params.id, +req.params.photoId, {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    res.setHeader('Content-Type', img.mimeType)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', 'sandbox')
    res.setHeader('Cache-Control', 'private, max-age=86400')
    return res.send(img.buffer)
  } catch (e) { next(e) }
}

const deleteShipPhotoHandler = async (req, res, next) => {
  try {
    const data = await deleteShipPhoto(+req.params.id, +req.params.photoId, {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '已删除出库照片')
  } catch (e) { next(e) }
}

module.exports = {
  MAX_PHOTO_BYTES,
  MAX_PHOTOS_PER_TASK,
  listShipPhotosByTask,
  listShipPhotos,
  uploadShipPhoto,
  getShipPhotoBinary,
  deleteShipPhoto,
  handleShipPhotoUpload,
  listShipPhotosHandler,
  uploadShipPhotoHandler,
  getShipPhotoImageHandler,
  deleteShipPhotoHandler,
}
