const { createHash } = require('node:crypto')
const { withTransaction, runTransactionOnConnection } = require('../../utils/tx')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { validateLabelInput } = require('../print-jobs/labelRasterValidation')
const { safeJsonParse } = require('../../utils/safeJsonParse')
const { validateDocumentLayout } = require('./document-layout')
const { resolveLabelWidthMm, resolveLabelHeightMm } = require('../print-jobs/labelGeometry')
const { assertPrintByteBudget, assertPrintBudget } = require('../print-jobs/print-budget')

const { templateTypes, builtinLayout } = require('./builtin-layouts')

const TYPE_NAME = {
  1: '销售订单',
  2: '采购订单',
  3: '退货单',
  5: '货架条码标签(ZPL)',
  6: '库存条码标签(ZPL)',
  7: '物流条码标签(ZPL)',
  8: '产品条码标签(ZPL)',
  9: '散件盒标签(ZPL)',
  10: '库位条码标签(ZPL)',
  11: '取货标签(ZPL)',
  12: '分拣格条码标签(ZPL)',
}

function checkedType(type) {
  const value = typeof type === 'string' && /^\d+$/.test(type) ? Number(type) : type
  if (!templateTypes.includes(value)) throw new AppError('不支持的打印模板类型', 400, 'PRINT_TEMPLATE_TYPE_INVALID')
  return value
}

function resolvePaper(type, paperSize) {
  const paper = paperSize ?? (type >= 5 ? 'thermal75' : 'A4')
  const allowed = type >= 5 ? ['thermal58', 'thermal75', 'thermal80'] : ['A4', 'A5', 'A6']
  if (!allowed.includes(paper)) throw new AppError('纸张规格与模板类型不匹配', 400, 'PRINT_TEMPLATE_PAPER_INVALID')
  return paper
}

function validateLayout(type, layout, paperSize) {
  if (type < 5) return validateDocumentLayout(layout, paperSize)
  if (layout?.format === 'zpl') {
    if (typeof layout.body !== 'string' || !layout.body.includes('^XA')) {
      throw new AppError('ZPL 正文须包含 ^XA 起始指令', 400)
    }
    assertPrintBudget(layout.body)
    return
  }
  if (!Array.isArray(layout?.elements)) throw new AppError('标签模板须使用画布布局或完整的 ZPL 指令', 400, 'PRINT_TEMPLATE_LAYOUT_INVALID')
  validateLabelInput({ layout, paperSize })
  if (!layout.elements.length) throw new AppError('标签模板至少包含一个画布元素', 400)
  if (layout.canvasHeightMm != null && layout.canvasHeightMm < 40) throw new AppError('标签模板纸高须在 40–500 mm', 400)
  const dot = (layout.dpi ?? 203) / 25.4
  const stride = Math.ceil(Math.round(resolveLabelWidthMm(layout, paperSize) * dot) / 8)
  const rows = Math.round(resolveLabelHeightMm(layout) * dot)
  // ^GFA 每个字节占两个十六进制字符，不能让无论填什么内容都超出打印上限的纸型生效。
  assertPrintByteBudget(2 * stride * rows)
}

function parseLayoutJson(row) {
  if (Number(row.type) <= 3 && typeof row.layout_json === 'string' && Buffer.byteLength(row.layout_json, 'utf8') > 64 * 1024) {
    throw new AppError('存量单据模板超过 64 KiB 安全限制，请联系管理员精简模板', 400, 'PRINT_DOCUMENT_LAYOUT_INVALID')
  }
  if (typeof row.layout_json !== 'string') return row.layout_json
  try {
    return safeJsonParse(row.layout_json, `print_templates#${row.id} layout_json`, {
      logBeforeParse: process.env.FLOWCUBE_DEBUG_JSON === '1',
    })
  } catch {
    throw new AppError(`打印模板 #${row.id} 的 layout_json 不是合法 JSON，请检查数据库或重新保存模板`, 500)
  }
}

// DATETIME 只有秒级精度。以库中真正保存的内容判断版本，避免同一秒的两次保存互相覆盖。
function revisionOf(row) {
  return createHash('sha256').update(JSON.stringify([
    row.id, row.type, row.name, row.paper_size, row.layout_json, row.is_default,
  ])).digest('hex')
}

function readLayout(row) {
  const layout = parseLayoutJson(row)
  validateLayout(row.type, layout, resolvePaper(row.type, row.paper_size))
  return layout
}

function fmt(row, allowInvalid = false) {
  const meta = {
    id: row.id, name: row.name, type: row.type, typeName: TYPE_NAME[row.type],
    paperSize: row.paper_size, isDefault: !!row.is_default, revision: revisionOf(row),
    createdBy: row.created_by || null, createdAt: row.created_at, updatedAt: row.updated_at,
  }
  try {
    return { ...meta, layout: readLayout(row) }
  } catch (error) {
    if (!allowInvalid || !(error instanceof AppError)) throw error
    // 列表保留身份和版本，不让异常布局进入渲染器，也不拖垮整张列表。
    return { ...meta, invalidReason: error.message }
  }
}

// 行按 id 升序读取。老库有重复默认时沿用原首选，未指定时沿用单据取首张、标签取最近更新的规则。
function effectiveDefault(rows) {
  const marked = rows.find(row => row.isDefault && !row.invalidReason)
  if (marked) return marked
  const valid = rows.filter(row => !row.invalidReason)
  if (!valid.length) return rows.find(row => row.isDefault)
  if (valid[0].type < 5) return valid[0]
  return valid.reduce((a, b) => a.updatedAt > b.updatedAt ? a : b)
}

async function findAll({ type } = {}, db = pool) {
  const types = type == null ? templateTypes : [checkedType(type)]
  const [rows] = await db.query('SELECT * FROM print_templates WHERE type IN (?) ORDER BY type, id', [types])
  const templates = rows.map(row => fmt(row, true))
  for (const t of types) {
    const group = templates.filter(tpl => tpl.type === t)
    const current = effectiveDefault(group)
    for (const tpl of group) tpl.isDefault = tpl === current
  }
  return templates
}

// 每张标签通常只读一个布局。存量默认损坏时，才按管理页的规则在同一连接内寻找其他可用模板。
async function findDefaultLabel(type, db = pool) {
  if (!templateTypes.includes(type) || type < 5) return null
  const [[row]] = await db.query(
    `SELECT id, layout_json, paper_size FROM print_templates WHERE type=?
     ORDER BY is_default DESC, IF(is_default=1,id,NULL), updated_at DESC, id DESC LIMIT 1`,
    [type],
  )
  if (!row) return null
  try {
    return { layout: readLayout({ ...row, type }), paperSize: row.paper_size }
  } catch (error) {
    if (!(error instanceof AppError)) throw error
    const fallback = (await findAll({ type }, db)).find(item => item.isDefault && !item.invalidReason)
    if (fallback) return fallback
    if (error.code === 'PRINT_CONTENT_BUDGET_EXCEEDED' || error.code === 'LABEL_RENDER_INVALID') throw error
    return null
  }
}

async function findById(id, db = pool) {
  const [[row]] = await db.query('SELECT * FROM print_templates WHERE id=? AND type IN (?)', [id, templateTypes])
  if (!row) throw new AppError('模板不存在', 404)
  return fmt(row)
}

function checkedName(name, rows, current) {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  if (!trimmed || trimmed.length > 100) throw new AppError('请填写不超过 100 字的模板名称', 400)
  if (trimmed !== current?.name && rows.some(r => r.id !== current?.id && r.name.trim() === trimmed)) {
    throw new AppError('同类型下已有这个模板名称，请换一个名称', 409, 'PRINT_TEMPLATE_NAME_CONFLICT')
  }
  return trimmed
}

function checkRevision(current, revision) {
  if (revision !== current.revision) {
    throw new AppError('模板已有变化，请重新加载最新版本后再保存', 409, 'PRINT_TEMPLATE_REVISION_CONFLICT')
  }
}

async function assignDefault(conn, type, id) {
  await conn.query('UPDATE print_templates SET is_default=(id=?) WHERE type=? AND is_default<>(id=?)', [id, type, id])
}

// 空表没有可串行锁定的行，不同类型也会竞争同一个索引空隙。新增先按库互斥，
// 取得锁后才开启事务，提交或回滚后在原连接解锁，避免多个进程同时首建。
async function createWithLock(write) {
  const conn = await pool.getConnection()
  let reusable = false
  try {
    const [[lock]] = await conn.query(
      `SELECT lockName, GET_LOCK(lockName, 10) AS acquired
         FROM (SELECT CONCAT('flowcube:template:', LEFT(SHA2(LOWER(DATABASE()), 256), 46)) AS lockName) target`,
    )
    if (lock?.acquired !== 1 || !lock.lockName) {
      reusable = lock?.acquired === 0
      throw new AppError('打印模板正在保存，请稍后重试', 503, 'PRINT_TEMPLATE_BUSY')
    }
    try {
      return await runTransactionOnConnection(conn, write)
    } finally {
      try {
        const [[result]] = await conn.query('SELECT RELEASE_LOCK(?) AS released', [lock.lockName])
        reusable = result?.released === 1
      } catch {
        // 不覆盖原业务异常，也不把已提交的新增报成失败。销毁连接以清除状态不明的会话锁。
      }
    }
  } finally {
    if (reusable) conn.release()
    else conn.destroy()
  }
}

// 同类型的新增、编辑、切换和删除按相同顺序锁定。先在锁内确定正在使用的模板，再修改时间戳。
async function withTemplates({ type, id }, action) {
  const write = async conn => {
    if (id != null) {
      const [[row]] = await conn.query('SELECT type FROM print_templates WHERE id=? AND type IN (?)', [id, templateTypes])
      if (!row) throw new AppError('模板不存在', 404)
      type = row.type
    }
    const [records] = await conn.query('SELECT * FROM print_templates WHERE type=? ORDER BY id FOR UPDATE', [type])
    const rows = records.map(row => fmt(row, true))
    const current = rows.find(row => row.id === id)
    if (id != null && !current) throw new AppError('模板不存在', 404)
    const selected = effectiveDefault(rows)
    return action({ conn, type, rows, current, selected })
  }
  if (id != null) return withTransaction(write, { pool })
  // 仍保留与旧服务并行时的保护。仅重试 MySQL 已确定回滚的创建，
  // 重新读取同类模板并核对名称和默认项。超时、断连或提交结果未知时不重发。
  for (let attempt = 0; ; attempt++) {
    try {
      return await createWithLock(write)
    } catch (error) {
      if (error.code !== 'ER_LOCK_DEADLOCK' || attempt >= 2) throw error
    }
  }
}

async function create({ name, type, paperSize, layout, createdBy }) {
  const t = checkedType(type)
  const paper = resolvePaper(t, paperSize)
  validateLayout(t, layout, paper)
  return withTemplates({ type: t }, async ({ conn, rows, selected }) => {
    const [result] = await conn.query(
      'INSERT INTO print_templates (name, type, paper_size, layout_json, created_by) VALUES (?,?,?,?,?)',
      [checkedName(name, rows), t, paper, JSON.stringify(layout), createdBy || null],
    )
    const id = result.insertId
    await assignDefault(conn, t, selected && !selected.invalidReason ? selected.id : id)
    return { id }
  })
}

async function update(id, { name, type, paperSize, layout, revision, repair }) {
  const t = checkedType(type)
  return withTemplates({ id }, async ({ conn, current, rows, selected }) => {
    if (t !== current.type) throw new AppError('已有模板不能改类型，请按目标类型新建模板', 409, 'PRINT_TEMPLATE_TYPE_LOCKED')
    checkRevision(current, revision)
    const title = checkedName(name, rows, current)
    if (current.invalidReason || repair) {
      if (!current.invalidReason || repair !== true) throw new AppError('请确认恢复此模板的出厂布局', 409, 'PRINT_TEMPLATE_REPAIR_REQUIRED')
      layout = builtinLayout(t)
      paperSize = resolvePaper(t)
    }
    if (current.layout?.format === 'zpl') {
      if (layout !== undefined || paperSize !== undefined) {
        throw new AppError('旧指令模板只能改名，请新建画布模板', 409, 'PRINT_TEMPLATE_ZPL_READONLY')
      }
      await conn.query('UPDATE print_templates SET name=? WHERE id=?', [title, id])
    } else {
      const paper = resolvePaper(t, paperSize)
      validateLayout(t, layout, paper)
      await conn.query('UPDATE print_templates SET name=?, paper_size=?, layout_json=? WHERE id=?',
        [title, paper, JSON.stringify(layout), id])
    }
    await assignDefault(conn, t, selected && !selected.invalidReason ? selected.id : id)
    const saved = await findById(id, conn)
    return { revision: saved.revision }
  })
}

async function setDefault(id, revision) {
  await withTemplates({ id }, async ({ conn, type, current }) => {
    if (revision !== undefined) checkRevision(current, revision)
    if (current.invalidReason) throw new AppError('请先修复这张模板', 400, 'PRINT_TEMPLATE_INVALID')
    await assignDefault(conn, type, id)
  })
}

async function remove(id, revision) {
  await withTemplates({ id }, async ({ conn, type, rows, current, selected }) => {
    if (revision !== undefined) checkRevision(current, revision)
    if (!rows.some(r => r.id !== id && !r.invalidReason)) {
      throw new AppError('请先为该类型保留一张可用模板', 409, 'PRINT_TEMPLATE_LAST_REQUIRED')
    }
    if (selected?.id === id) throw new AppError('请先将同类型的其他模板设为默认，再删除此模板', 409, 'PRINT_TEMPLATE_DEFAULT_REQUIRED')
    await conn.query('DELETE FROM print_templates WHERE id=?', [id])
    await assignDefault(conn, type, selected.id)
  })
}

module.exports = { findAll, findById, findDefaultLabel, create, update, setDefault, remove }
