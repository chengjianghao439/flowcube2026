'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')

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

function ordinaryLink(data, link, exe) {
  // MS-SHLLINK 2.1。Electron 不返回“以管理员身份运行”、窗口状态及快捷键。
  return data.length >= 76 && data.toString('hex', 0, 20) === '4c0000000114020000000000c000000000000046' &&
    !(data.readUInt32LE(20) & 0x2000) && data.readUInt32LE(60) === 1 && data.readUInt16LE(64) === 0 &&
    same(link.target, exe) && !link.args && (!link.cwd || same(link.cwd, path.dirname(exe))) &&
    (!link.icon || same(link.icon, exe)) && !link.iconIndex && !link.toastActivatorClsid
}

async function unchanged(file, expected) {
  const info = await stat(file)
  return info?.isFile() && info.nlink === 1 && info.size === expected.length &&
    same(await fs.realpath(file), file) && (await fs.readFile(file)).equals(expected)
}

async function reconcileStartMenu({ appData, programData, exe, readShortcutLink }) {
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
  if (!ordinaryLink(original, keep, exe) || !ordinaryLink(copy, move, exe) ||
      keep.appUserModelId !== 'com.flowcube.erp' || (move.appUserModelId && move.appUserModelId !== keep.appUserModelId) ||
      (move.description && move.description !== keep.description)) return false
  if (!await unchanged(personal.file, copy) || !await unchanged(common.file, original)) return false

  // 独占创建备份目录。还原时保留该目录，后续更新尊重用户的选择。
  await fs.mkdir(parent, { recursive: true })
  if (!same(await fs.realpath(parent), parent)) return false
  const saved = path.join(backup, personal.name + '.bak')
  await fs.mkdir(backup)
  try {
    if (path.dirname(saved) !== backup) await fs.mkdir(path.dirname(saved))
    await fs.rename(personal.file, saved)
    return true
  } catch (error) {
    // 只尝试收回本次创建且仍空的目录。
    if (path.dirname(saved) !== backup) await fs.rmdir(path.dirname(saved)).catch(() => {})
    await fs.rmdir(backup).catch(() => {})
    throw error
  }
}

module.exports = { reconcileStartMenu }
