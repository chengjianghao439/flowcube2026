'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')

const APP_ID = 'com.flowcube.erp'
const programs = path.join('Microsoft', 'Windows', 'Start Menu', 'Programs')
const entries = ['极序 Flow.lnk', path.join('极序 Flow', '.lnk'), path.join('极序 Flow', '极序 Flow.lnk')]
const same = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()

async function stat(file) {
  try { return await fs.lstat(file) } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
}

// 只核对固定位置。避免处理重定向、目录联接、同名目录、硬链接或多个候选。
async function findLink(base) {
  const dir = path.join(base, programs)
  let found
  for (const name of entries) {
    const file = path.join(dir, name)
    const info = await stat(file)
    if (!info) continue
    if (found || !info.isFile() || info.nlink !== 1 || info.size < 76 || info.size > 65536 ||
        !same(await fs.realpath(file), file)) return
    found = { file, name }
  }
  return found
}

function isProgramDirectory(cwd, exe) {
  const dir = path.dirname(exe)
  return same(cwd, dir) || same(cwd, dir + path.sep)
}

function standardLink(data, link, exe) {
  // MS-SHLLINK 2.1。Electron 不返回“以管理员身份运行”、窗口状态及快捷键。
  return data.length >= 76 && data.toString('hex', 0, 20) === '4c0000000114020000000000c000000000000046' &&
    !(data.readUInt32LE(20) & 0x2000) && data.readUInt32LE(60) === 1 && data.readUInt16LE(64) === 0 &&
    same(link.target, exe) && !link.args && (!link.cwd || isProgramDirectory(link.cwd, exe)) &&
    (!link.icon || same(link.icon, exe)) && !link.iconIndex
}

async function unchanged(file, expected) {
  const info = await stat(file)
  return info?.isFile() && info.nlink === 1 && info.size === expected.length &&
    same(await fs.realpath(file), file) && (await fs.readFile(file)).equals(expected)
}

// Electron 在第一次通知时给当前用户注册的入口。只认根目录、产品原名和有效的通知激活 ID。
function isLegacyNotification(link, exe) {
  const clsid = link.toastActivatorClsid
  return link.appUserModelId === 'electron.app.极序 Flow' && link.description === '极序 Flow' &&
    isProgramDirectory(link.cwd, exe) && typeof clsid === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clsid.replace(/^\{(.+)\}$/, '$1'))
}

// 通知需要个人入口。只改副本的应用标识，核对原激活 ID 和其余属性后再替换。
async function alignNotification({ personal, common, original, copy, move, exe, saved, readShortcutLink, writeShortcutLink }) {
  const staging = path.join(path.dirname(saved), 'notification.lnk')
  let replaced = false
  let backedUp = false
  await fs.writeFile(staging, copy, { flag: 'wx' })
  try {
    if (!writeShortcutLink(staging, 'update', { appUserModelId: APP_ID })) return false
    const changed = readShortcutLink(staging)
    const prepared = await fs.readFile(staging)
    if (!isDeepStrictEqual(changed, { ...move, appUserModelId: APP_ID }) ||
        !standardLink(prepared, changed, exe)) return false
    await fs.writeFile(saved, copy, { flag: 'wx' })
    backedUp = true
    if (!await unchanged(saved, copy) || !await unchanged(staging, prepared) ||
        !await unchanged(common.file, original) || !await unchanged(personal.file, copy)) return false
    await fs.rename(staging, personal.file)
    replaced = true
    return true
  } finally {
    if (!replaced) {
      await fs.unlink(staging)
      if (backedUp && await unchanged(saved, copy)) await fs.unlink(saved)
    }
  }
}

async function reconcileStartMenu({ appData, programData, exe, readShortcutLink, writeShortcutLink }) {
  if (!appData || !programData || !exe || ![appData, programData, exe].every(path.isAbsolute) ||
      same(appData, programData) || !same(path.basename(exe), '极序 Flow.exe')) return false
  const personal = await findLink(appData)
  if (!personal) return false
  const common = await findLink(programData)
  if (!common || same(common.file, personal.file) || !(await stat(exe))?.isFile()) return false

  const parent = path.join(appData, 'FlowCube')
  const backup = path.join(parent, 'StartMenuBackup')
  if (await stat(backup)) return false
  const original = await fs.readFile(common.file)
  const copy = await fs.readFile(personal.file)
  const keep = readShortcutLink(common.file)
  const move = readShortcutLink(personal.file)
  if (!standardLink(original, keep, exe) || !standardLink(copy, move, exe) ||
      keep.appUserModelId !== APP_ID || keep.toastActivatorClsid) return false
  const notification = personal.name === entries[0] && common.name === entries[0] &&
    isLegacyNotification(move, exe) && typeof writeShortcutLink === 'function'
  if (!notification && (move.toastActivatorClsid || (move.appUserModelId && move.appUserModelId !== APP_ID) ||
      (move.description && move.description !== keep.description))) return false
  if (!await unchanged(personal.file, copy) || !await unchanged(common.file, original)) return false

  // 独占创建备份目录。还原时保留该目录，后续更新尊重用户的选择。
  await fs.mkdir(parent, { recursive: true })
  if (!same(await fs.realpath(parent), parent)) return false
  const saved = path.join(backup, personal.name + '.bak')
  await fs.mkdir(backup)
  let complete = false
  try {
    if (!same(await fs.realpath(backup), backup)) return false
    if (notification) {
      complete = await alignNotification({
        personal, common, original, copy, move, exe, saved, readShortcutLink, writeShortcutLink,
      })
      return complete
    }
    if (path.dirname(saved) !== backup) await fs.mkdir(path.dirname(saved))
    await fs.rename(personal.file, saved)
    complete = true
    return true
  } finally {
    // 只尝试收回本次创建且仍空的目录。
    if (!complete) {
      if (path.dirname(saved) !== backup) await fs.rmdir(path.dirname(saved)).catch(() => {})
      await fs.rmdir(backup).catch(() => {})
    }
  }
}

module.exports = { APP_ID, reconcileStartMenu }
