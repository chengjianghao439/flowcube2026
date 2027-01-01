const { app, BrowserWindow, Menu, ipcMain, dialog, safeStorage, screen, nativeTheme, powerMonitor, shell } = require('electron')
const os = require('os')
const path = require('path')
const fs = require('fs')
const log = require('electron-log/main')
log.initialize()
// 本地日志文件（2026-08-22 接入 electron-log）：用户报「更新不弹/连不上」时可取日志排障。
// Windows: %USERPROFILE%\AppData\Roaming\极序 Flow\logs\main.log（electron-builder 自动按 productName 命名）
log.transports.file.maxSize = 5 * 1024 * 1024 // 5MB 滚动
log.transports.file.level = 'info'
log.transports.console.level = 'debug' // 开发时控制台仍可见
log.info('🔥 当前 main.js 已加载')
const { pathToFileURL } = require('url')
const { supportsWindowsUpdate, checkAppUpdate, getUpdateState, cancelUpdateDownload, restartToUpdate } = require('./lib/updateCheck')
const { printZpl } = require('./lib/localPrint')
const { validatePrintBudget, printBoundedBatch } = require('./lib/printBudget')
const { createPrintClientIdentity } = require('./lib/printClientIdentity')
let printClientIdentity
function getPrintClientIdentity() {
  if (!printClientIdentity) {
    printClientIdentity = createPrintClientIdentity({
      userDataPath: app.getPath('userData'),
      safeStorage,
      hostname: os.hostname(),
      requireHttps: Boolean(app.isPackaged),
    })
  }
  return printClientIdentity
}
const { createRendererGuard } = require('./lib/rendererSecurity')
const {
  ZERO_WORKAREA_INSET,
  resolveMinimumWindowSize,
  clampWindowState,
  computeWorkAreaOverflow,
  insetsEqual,
} = require('./lib/windowState')
const rendererGuard = createRendererGuard()

function handleRenderer(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!rendererGuard.isTrusted(event)) throw new Error('拒绝非应用主窗口的 IPC 请求')
    return handler(event, ...args)
  })
}
function onRenderer(channel, handler) {
  ipcMain.on(channel, (event, ...args) => {
    if (!rendererGuard.isTrusted(event)) return
    handler(event, ...args)
  })
}

/** 与 Chromium 枚举一致，避免 PowerShell Get-Printer 与 OpenPrinter 名称不一致导致误拒 */
function normalizeQueueLabel(s) {
  return String(s ?? '')
    .trim()
    .replace(/\u00a0/g, ' ')
    .replace(/\u200b/g, '')
}

/**
 * 将 ERP 传入的名称解析为当前 webContents 可见的系统打印机名（与「打印机管理」同源）
 * @returns {Promise<string>}
 */
async function resolveCanonicalPrinterNameForRaw(event, requestedName) {
  const raw = normalizeQueueLabel(requestedName)
  if (!raw) return raw
  const wc = event.sender
  if (!wc || typeof wc.getPrintersAsync !== 'function') {
    return raw
  }
  let list = []
  try {
    list = await wc.getPrintersAsync()
  } catch (e) {
    log.warn('[FlowCube] getPrintersAsync 失败，使用原始打印机名:', e?.message || e)
    return raw
  }
  const printers = Array.isArray(list) ? list : []
  if (printers.length === 0) {
    return raw
  }
  const target = raw.toLowerCase()
  for (const p of printers) {
    if (normalizeQueueLabel(p.name).toLowerCase() === target) {
      return p.name
    }
  }
  for (const p of printers) {
    const d = normalizeQueueLabel(p.displayName || '')
    if (d && d.toLowerCase() === target) {
      return p.name
    }
  }
  const names = printers.map((p) => p.name).filter(Boolean)
  const sample = names.slice(0, 14).join('、')
  const more = names.length > 14 ? ` … 共 ${names.length} 台` : ''
  throw new Error(
    `找不到打印机「${raw}」。请打开「设置 → 打印机管理」，在对应设备的更多操作中选择「重新绑定到本机」。可选的本机打印机有 ${sample}${more}`,
  )
}

const dirtyTabTitles = new WeakMap()
const quitRequested = new WeakSet()
const closeAllowed = new WeakSet()
const systemShutdown = new WeakSet()
const workAreaInsetsByWindow = new WeakMap()
const minSizeByWindow = new WeakMap()
let mainWindow = null

function prepareSystemShutdown() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win && !win.isDestroyed()) systemShutdown.add(win)
  }
}

function focusExistingWindow() {
  const win = mainWindow && !mainWindow.isDestroyed()
    ? mainWindow
    : BrowserWindow.getAllWindows().find(item => item && !item.isDestroyed())
  if (!win) return
  if (win.isMinimized()) win.restore()
  ensureWindowVisible(win)
  win.show()
  win.focus()
}

function quitForInstaller() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win || win.isDestroyed()) continue
    closeAllowed.add(win)
    try {
      win.close()
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => app.exit(0), 150)
}

function readEmbeddedBuildCommit() {
  try {
    return fs.readFileSync(path.join(__dirname, '.git-build-sha'), 'utf8').trim()
  } catch {
    return null
  }
}

log.info('🔥 BUILD VERSION:', app.getVersion())
log.info(
  '🔥 BUILD COMMIT:',
  process.env.GITHUB_SHA || readEmbeddedBuildCommit() || 'local',
)

process.on('uncaughtException', (err) => {
  log.error('[FlowCube] 未捕获异常:', err)
})

process.on('unhandledRejection', (reason) => {
  log.error('[FlowCube] Promise 异常:', reason)
})

function rendererDist() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'renderer')
  }
  return path.join(__dirname, '..', 'frontend', 'dist')
}

function buildDesktopClientInfo() {
  return getPrintClientIdentity().getInfo()
}

const PACKAGED_UPDATE_CHECK_DELAY_MS = Math.min(
  30_000,
  Math.max(800, Number(process.env.FLOWCUBE_UPDATE_CHECK_DELAY_MS) || 1800),
)
const PACKAGED_UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000 // 每 4 小时定期复查新版本

/** 安装包触发自动更新检查：启动后首次检查 + 每 4 小时定期复查 */
let packagedUpdateCheckStarted = false
let packagedUpdateTimer = null
function triggerPackagedUpdateCheck(win) {
  if (!supportsWindowsUpdate(app) || packagedUpdateCheckStarted) return
  packagedUpdateCheckStarted = true
  const runCheck = () => {
    const target = mainWindow && !mainWindow.isDestroyed() ? mainWindow : win
    if (!target || target.isDestroyed()) return
    checkAppUpdate(app, target).catch((err) => {
      log.error('[FlowCube] 自动更新检查失败:', err)
    })
  }
  setTimeout(runCheck, PACKAGED_UPDATE_CHECK_DELAY_MS)
  if (typeof setInterval === 'function') {
    packagedUpdateTimer = setInterval(runCheck, PACKAGED_UPDATE_CHECK_INTERVAL_MS)
    if (typeof packagedUpdateTimer.unref === 'function') packagedUpdateTimer.unref()
  }
}

onRenderer('flowcube:api-origin-ready', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win && !win.isDestroyed()) triggerPackagedUpdateCheck(win)
})

handleRenderer('flowcube:get-app-version', () => app.getVersion())

handleRenderer('flowcube:is-packaged', () => app.isPackaged)

handleRenderer('flowcube:get-workarea-inset', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return { ...ZERO_WORKAREA_INSET }
  return workAreaInsetsByWindow.get(win) || { ...ZERO_WORKAREA_INSET }
})

handleRenderer('flowcube:trigger-update-check', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return
  await checkAppUpdate(app, win, { manual: true })
})

handleRenderer('flowcube:get-update-state', () => getUpdateState())

handleRenderer('flowcube:cancel-update-download', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win && !win.isDestroyed()) cancelUpdateDownload(win)
})

handleRenderer('flowcube:restart-to-update', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) throw new Error('更新窗口不可用')
  await restartToUpdate(app, win, quitForInstaller)
})

onRenderer('flowcube:dirty-tab-titles', (event, titles) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed() || !Array.isArray(titles)) return
  const valid = titles.slice(0, 30).filter(title => typeof title === 'string')
    .map(title => title.slice(0, 60).replace(/[\r\n\t]/g, ' ').trim() || '未保存表单')
  dirtyTabTitles.set(win, valid)
})

const ALLOWED_MESSAGE_BOX_TYPES = new Set(['none', 'info', 'error', 'question', 'warning'])

/** 渲染进程请求系统原生提示框（离开确认、confirmAction 等） */
handleRenderer('flowcube:show-message-box', async (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  const parent = win && !win.isDestroyed() ? win : null
  const p = payload && typeof payload === 'object' ? payload : {}
  const rawButtons = Array.isArray(p.buttons)
    ? p.buttons
      .filter((item) => typeof item === 'string' && item.trim())
      .slice(0, 6)
      .map((item) => item.slice(0, 64))
    : []
  const buttons = rawButtons.length ? rawButtons : ['确定']
  const clampButtonIndex = (value, fallback) => {
    if (!Number.isInteger(value) || value < 0 || value >= buttons.length) return fallback
    return value
  }
  const type = typeof p.type === 'string' && ALLOWED_MESSAGE_BOX_TYPES.has(p.type) ? p.type : 'none'
  const options = {
    type,
    title: typeof p.title === 'string' ? p.title.slice(0, 200) : '',
    message: typeof p.message === 'string' ? p.message.slice(0, 2000) : '',
    buttons,
    defaultId: clampButtonIndex(p.defaultId, 0),
    noLink: p.noLink !== false,
  }
  if (typeof p.detail === 'string' && p.detail) options.detail = p.detail.slice(0, 4000)
  if (typeof p.cancelId === 'number') options.cancelId = clampButtonIndex(p.cancelId, buttons.length - 1)
  return dialog.showMessageBox(parent, options)
})

/** 枚举本机已安装打印机（与系统「打印机与扫描仪」一致），供添加打印机仅从列表选择 */
handleRenderer('flowcube:get-system-printers', async (event) => {
  const wc = event.sender
  if (!wc || typeof wc.getPrintersAsync !== 'function') {
    return []
  }
  try {
    const list = await wc.getPrintersAsync()
    return (list || []).map((p) => ({
      name: p.name,
      displayName: p.displayName || p.name,
      description: p.description || '',
      status: p.status,
      isDefault: !!p.isDefault,
    }))
  } catch (e) {
    log.error('[flowcube:get-system-printers]', e)
    return []
  }
})

handleRenderer('flowcube:get-client-info', async () => buildDesktopClientInfo())
handleRenderer('flowcube:get-print-client-credential', async (_event, origin) => getPrintClientIdentity().getCredential(origin))
handleRenderer('flowcube:set-print-client-credential', async (_event, origin, credential) => getPrintClientIdentity().setCredential(origin, credential))
handleRenderer('flowcube:reset-print-client-identity', async () => getPrintClientIdentity().reset())

// 只给准备阶段设置超时。设备已接受的作业必须等待原回执，不能因本地超时再次送印。
async function waitForPrintPreparation(task, limit, message) {
  let timer
  const wall = Date.now()
  const start = performance.now()
  try {
    const result = await Promise.race([
      task,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), limit) }),
    ])
    if (Math.max(Date.now() - wall, performance.now() - start) >= limit) throw new Error(message)
    return result
  } finally { clearTimeout(timer) }
}

// 渲染进程重载后，旧页面的本机任务不得复用新页面从头计数的调用序号。
const printDocuments = new WeakMap()
let printEpoch = 0
let printCheckSequence = 0
const printChecks = new Map()
onRenderer('flowcube:print-checked', (event, request, ready) => {
  const check = printChecks.get(request)
  if (check && check.sender === event.sender && check.frame === event.senderFrame) check.finish(ready === true)
})

function beforePrintSubmission(event, ticket) {
  const epoch = printEpoch
  const sender = event.sender
  const frame = event.senderFrame
  const invalid = '打印任务已过期或工作站连接已变化，请人工核对后再补打'
  const originalDocument = printDocuments.get(sender)
  const current = () => epoch === printEpoch && originalDocument === printDocuments.get(sender)
    && rendererGuard.isTrusted({ sender, senderFrame: frame })
  return async () => {
    if (!current()) throw new Error(invalid)
    if (ticket == null) return // 兼容旧版本单参数的本机调用
    if (!Number.isSafeInteger(ticket) || ticket < 1) throw new Error(invalid)
    const request = ++printCheckSequence
    try {
      const reply = new Promise(resolve => {
        printChecks.set(request, { sender, frame, finish: resolve })
        sender.send('flowcube:print-check', ticket, request)
      })
      if (!await waitForPrintPreparation(reply, 5_000, '送印确认超时，请人工核对后再补打') || !current()) {
        throw new Error(invalid)
      }
    } finally { printChecks.delete(request) }
  }
}

/** 本机直连：按打印机名称 RAW 出 ZPL（Windows WinSpool / macOS·Linux lp） */
handleRenderer('flowcube:print-zpl', async (event, opts, ticket) => {
  try {
    const o = opts && typeof opts === 'object' ? { ...opts } : {}
    validatePrintBudget(o.content, o.copies)
    const check = beforePrintSubmission(event, ticket)
    if (o.printerName != null) {
      o.printerName = await waitForPrintPreparation(
        resolveCanonicalPrinterNameForRaw(event, o.printerName), 60_000, '本机打印机查询超时，请人工核对后再补打',
      )
    }
    await printBoundedBatch(o, printZpl, check)
    return null
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    throw new Error((msg || '').trim() || '本机 RAW 打印失败')
  }
})

const THEME_BACKGROUND_COLORS = Object.freeze({
  light: '#F5F5F7',
  dark: '#0A101A',
})

function normalizeThemePreference(raw) {
  return raw === 'dark' || raw === 'system' ? raw : 'light'
}

function getThemePreferencePath() {
  return path.join(app.getPath('userData'), 'theme-preference.json')
}

function loadThemePreference() {
  try {
    const raw = fs.readFileSync(getThemePreferencePath(), 'utf8')
    const data = JSON.parse(raw)
    return normalizeThemePreference(data?.preference)
  } catch {
    return 'light'
  }
}

function saveThemePreference(preference) {
  try {
    fs.writeFileSync(getThemePreferencePath(), JSON.stringify({ preference }), 'utf8')
  } catch (e) {
    log.warn('[FlowCube] 保存主题偏好失败:', e?.message || e)
  }
}

function resolveWindowBackgroundColor() {
  const isDark = nativeTheme && typeof nativeTheme.shouldUseDarkColors === 'boolean'
    ? nativeTheme.shouldUseDarkColors
    : false
  return isDark ? THEME_BACKGROUND_COLORS.dark : THEME_BACKGROUND_COLORS.light
}

function syncAllWindowsBackgroundColor() {
  const bg = resolveWindowBackgroundColor()
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && typeof win.setBackgroundColor === 'function') {
      try {
        win.setBackgroundColor(bg)
      } catch {
        /* ignore */
      }
    }
  }
}

function applyDesktopThemePreference(rawPreference, { persist = true } = {}) {
  const preference = normalizeThemePreference(rawPreference)
  if (nativeTheme) {
    try {
      nativeTheme.themeSource = preference
    } catch (e) {
      log.warn('[FlowCube] 设置 nativeTheme.themeSource 失败:', e?.message || e)
    }
  }
  if (persist) saveThemePreference(preference)
  syncAllWindowsBackgroundColor()
}

onRenderer('flowcube:set-theme', (_event, preference) => {
  applyDesktopThemePreference(preference, { persist: true })
})

function getWindowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json')
}

function getWindowDisplay(win) {
  if (!screen || !win || win.isDestroyed()) return null
  try {
    const bounds = typeof win.getContentBounds === 'function' ? win.getContentBounds() : win.getBounds()
    if (bounds && typeof screen.getDisplayMatching === 'function') {
      return screen.getDisplayMatching(bounds)
    }
    if (typeof screen.getPrimaryDisplay === 'function') {
      return screen.getPrimaryDisplay()
    }
  } catch {
    return null
  }
  return null
}

function loadWindowState() {
  let parsed = null
  try {
    const raw = fs.readFileSync(getWindowStatePath(), 'utf8')
    const data = JSON.parse(raw)
    if (data && typeof data === 'object') parsed = data
  } catch {
    parsed = null
  }
  return clampWindowState(parsed, screen)
}

function saveWindowState(win) {
  if (!win || win.isDestroyed() || win.isMinimized()) return
  try {
    const isMaximized = win.isMaximized()
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds()
    const display = getWindowDisplay(win)
    const { minWidth, minHeight } = resolveMinimumWindowSize(display?.workArea)
    const payload = {
      x: bounds.x,
      y: bounds.y,
      width: Math.max(minWidth, bounds.width),
      height: Math.max(minHeight, bounds.height),
      isMaximized,
    }
    fs.writeFileSync(getWindowStatePath(), JSON.stringify(payload), 'utf8')
  } catch (e) {
    log.warn('[FlowCube] 保存窗口状态失败:', e?.message || e)
  }
}

function syncWindowMinimumSize(win) {
  if (!win || win.isDestroyed() || typeof win.setMinimumSize !== 'function') return
  const display = getWindowDisplay(win)
  if (!display?.workArea) return
  const next = resolveMinimumWindowSize(display.workArea)
  const prev = minSizeByWindow.get(win)
  if (prev && prev.minWidth === next.minWidth && prev.minHeight === next.minHeight) return
  minSizeByWindow.set(win, next)
  try {
    win.setMinimumSize(next.minWidth, next.minHeight)
  } catch {
    /* ignore */
  }
}

function syncWindowWorkAreaInset(win) {
  if (!win || win.isDestroyed()) return
  const isFullScreen = typeof win.isFullScreen === 'function' && win.isFullScreen()
  const isMinimized = typeof win.isMinimized === 'function' && win.isMinimized()
  const isMaximized = typeof win.isMaximized === 'function' && win.isMaximized()

  let next = { ...ZERO_WORKAREA_INSET }
  if (process.platform === 'win32' && isMaximized && !isFullScreen && !isMinimized) {
    const display = getWindowDisplay(win)
    const contentBounds = typeof win.getContentBounds === 'function' ? win.getContentBounds() : null
    if (display?.workArea && contentBounds) {
      next = computeWorkAreaOverflow(contentBounds, display.workArea)
    }
  }

  const prev = workAreaInsetsByWindow.get(win)
  if (prev && insetsEqual(prev, next)) return
  workAreaInsetsByWindow.set(win, next)
  if (next.top > 0 || next.right > 0 || next.bottom > 0 || next.left > 0) {
    try {
      const display = getWindowDisplay(win)
      log.info('[FlowCube] 检测到 Windows 最大化客户区超出可用工作区，已启用安全内边距补偿:', {
        inset: next,
        bounds: typeof win.getBounds === 'function' ? win.getBounds() : null,
        contentBounds: typeof win.getContentBounds === 'function' ? win.getContentBounds() : null,
        workArea: display?.workArea || null,
        scaleFactor: display?.scaleFactor ?? null,
      })
    } catch {
      /* ignore */
    }
  }
  if (win.webContents && !win.webContents.isDestroyed()) {
    try {
      win.webContents.send('flowcube:workarea-inset', next)
    } catch {
      /* ignore */
    }
  }
}

const MIN_VISIBLE_WINDOW_EDGE = 48 // Electron 屏幕坐标为 DIP

function ensureWindowVisible(win) {
  if (win.isDestroyed() || win.isMinimized() || win.isFullScreen?.()) return
  syncWindowMinimumSize(win)
  const bounds = win.getBounds()
  if (win.isMaximized()) {
    const area = getWindowDisplay(win)?.workArea
    if (!area) return
    // 比较实际可见区域，允许正常的最大化边框越界，但只有一条窄边留在屏幕上时需要移回。
    const visibleWidth = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x)
    const visibleHeight = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y)
    if (visibleWidth < Math.min(MIN_VISIBLE_WINDOW_EDGE, area.width)
      || visibleHeight < Math.min(MIN_VISIBLE_WINDOW_EDGE, area.height)) {
      // 已登记的 unmaximize 回调会先校正普通窗口，完成后再恢复最大化。
      win.once('unmaximize', () => { if (!win.isDestroyed()) win.maximize() })
      win.unmaximize()
    }
    return
  }
  const { x, y, width, height } = clampWindowState(bounds, screen)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  if (x !== bounds.x || y !== bounds.y || width !== bounds.width || height !== bounds.height) {
    win.setBounds({ x, y, width, height })
  }
}

const AUTOMATIC_RELOAD_LIMIT = 2
const STABLE_RENDERER_MS = 30_000

/** 同一个窗口同一时刻只有一个重载任务、一个原生确认框。 */
function manageWindowLifecycle(win, url) {
  const wc = win.webContents
  let attempts = 0
  let revision = 0
  let retryTimer = null
  let stableTimer = null
  let recoveryRevision = null
  let prompting = false

  const closing = () => win.isDestroyed() || closeAllowed.has(win)
  function stopTimers() {
    clearTimeout(retryTimer)
    clearTimeout(stableTimer)
    retryTimer = stableTimer = null
  }
  function closeConfirmed() {
    stopTimers()
    closeAllowed.add(win)
    if (quitRequested.delete(win)) app.quit()
    else win.close()
  }
  async function promptForClose() {
    const documentRevision = revision
    const titles = dirtyTabTitles.get(win) || []
    const dirty = titles.length > 0
    const { response } = await dialog.showMessageBox(win, {
      type: dirty ? 'warning' : 'question',
      buttons: dirty ? ['放弃修改并退出', '继续编辑'] : ['退出应用', '取消'],
      defaultId: 1,
      cancelId: 1,
      title: '退出极序 Flow',
      message: dirty ? `有 ${titles.length} 个页面包含未保存的单据或表单，确定放弃修改并退出吗？` : '确定要退出极序 Flow 吗？',
      ...(dirty ? { detail: titles.join('、') } : {}),
      noLink: true,
    })
    if (response !== 0 || closing() || documentRevision !== revision) return
    // 原生确认过程中若另一份草稿刚登记，本次同意不覆盖未向用户展示的内容。
    const current = dirtyTabTitles.get(win)
    if (current?.length && current !== titles) return
    closeConfirmed()
  }
  win.on('close', event => {
    if (closing() || systemShutdown.delete(win)) return
    event.preventDefault()
    if (prompting || getUpdateState().stage === 'installing') return
    prompting = true
    promptForClose().catch(err => log.error('[FlowCube] 退出确认失败:', err)).finally(() => {
      prompting = false
      quitRequested.delete(win)
      if (recoveryRevision !== null && !closing()) scheduleRecovery()
    })
  })
  // Electron 对此事件调用 preventDefault 表示忽略页面的拦截，只消费已确认窗口的一次卸载。
  wc.on('will-prevent-unload', event => {
    if (closeAllowed.delete(win)) event.preventDefault()
  })

  async function promptForRecovery() {
    const failedRevision = revision
    prompting = true
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'error',
        title: '主界面无法加载',
        message: '极序 Flow 多次加载失败。可以手动重试，或退出后重新启动应用。',
        buttons: ['重试', '退出应用'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      if (closing() || recoveryRevision === null || revision !== failedRevision) return
      if (response === 0) loadDocument()
      else closeConfirmed()
    } catch (err) {
      log.error('[FlowCube] 恢复确认失败:', err)
    } finally {
      prompting = false
      quitRequested.delete(win)
      // 旧对话框占用期间，新文档的失败只做了登记。只接续新故障，避免对同一提示反复弹框。
      if (revision !== failedRevision && recoveryRevision === revision && !closing()) scheduleRecovery()
    }
  }
  function scheduleRecovery() {
    if (closing()) return
    clearTimeout(stableTimer)
    stableTimer = null
    recoveryRevision = revision
    if (retryTimer || prompting) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (closing() || prompting || recoveryRevision === null) return
      if (attempts >= AUTOMATIC_RELOAD_LIMIT) {
        void promptForRecovery()
        return
      }
      attempts++
      loadDocument()
    }, 800)
  }
  function loadDocument() {
    if (closing()) return
    recoveryRevision = null
    const loadRevision = ++revision
    win.loadURL(url).catch(err => {
      if (revision !== loadRevision || closing() || err.code === 'ERR_ABORTED' || err.errno === -3) return
      log.error('[FlowCube] 无法加载界面文件:', err)
      scheduleRecovery()
    })
  }
  wc.on('render-process-gone', (_event, details) => {
    printDocuments.set(wc, {})
    dirtyTabTitles.delete(win)
    if (details?.reason === 'clean-exit' || closing()) return
    log.error('[FlowCube] 渲染进程异常退出:', details)
    scheduleRecovery()
  })
  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || closing()) return
    log.error('[FlowCube] 主界面加载失败:', { errorCode, errorDescription, validatedURL })
    scheduleRecovery()
  })
  // 主文档提交后旧页面已经离开。HashRouter 的页内切换不会触发 did-navigate。
  wc.on('did-navigate', (_event, targetUrl) => {
    printDocuments.set(wc, {})
    revision++
    dirtyTabTitles.delete(win)
    if (rendererGuard.allowsNavigation(wc, targetUrl)) {
      stopTimers()
      recoveryRevision = null
    }
  })
  wc.on('did-finish-load', () => {
    // 已失败的文档也可能发出完成事件。只有主动重载或新应用文档提交才能取消恢复。
    if (recoveryRevision !== null || closing()) return
    stopTimers()
    triggerPackagedUpdateCheck(win)
    if (attempts) {
      stableTimer = setTimeout(() => { attempts = 0; stableTimer = null }, STABLE_RENDERER_MS)
    }
  })
  win.once('closed', () => {
    stopTimers()
    dirtyTabTitles.delete(win)
    quitRequested.delete(win)
  })
  loadDocument()
}

function createWindow() {
  const savedState = loadWindowState()
  const win = new BrowserWindow({
    width: savedState.width,
    height: savedState.height,
    ...(Number.isFinite(savedState.x) && Number.isFinite(savedState.y)
      ? { x: savedState.x, y: savedState.y }
      : {}),
    minWidth: savedState.minWidth,
    minHeight: savedState.minHeight,
    backgroundColor: resolveWindowBackgroundColor(),
    show: false,
    icon: path.join(__dirname, 'build/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
    },
  })
  minSizeByWindow.set(win, { minWidth: savedState.minWidth, minHeight: savedState.minHeight })
  workAreaInsetsByWindow.set(win, { ...ZERO_WORKAREA_INSET })

  let saveBoundsTimer = null
  let workAreaSettleTimer = null
  const scheduleSaveWindowState = () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
    saveBoundsTimer = setTimeout(() => {
      saveBoundsTimer = null
      saveWindowState(win)
    }, 400)
  }
  const syncWindowWorkAreaState = ({ settle = false } = {}) => {
    if (win.isDestroyed()) return
    syncWindowMinimumSize(win)
    syncWindowWorkAreaInset(win)
    if (settle && process.platform === 'win32') {
      if (workAreaSettleTimer) clearTimeout(workAreaSettleTimer)
      workAreaSettleTimer = setTimeout(() => {
        workAreaSettleTimer = null
        if (win.isDestroyed()) return
        syncWindowMinimumSize(win)
        syncWindowWorkAreaInset(win)
      }, 80)
    }
  }

  win.on('resize', () => {
    scheduleSaveWindowState()
    syncWindowWorkAreaState()
  })
  win.on('move', () => {
    scheduleSaveWindowState()
    syncWindowWorkAreaState()
  })
  win.on('maximize', () => {
    syncWindowWorkAreaState({ settle: true })
    saveWindowState(win)
  })
  win.on('enter-full-screen', () => syncWindowWorkAreaState({ settle: true }))

  const onDisplayChanged = () => {
    ensureWindowVisible(win)
    syncWindowWorkAreaState({ settle: true })
  }
  win.on('restore', onDisplayChanged)
  win.on('unmaximize', () => {
    onDisplayChanged()
    saveWindowState(win)
  })
  win.on('leave-full-screen', onDisplayChanged)
  if (screen && typeof screen.on === 'function') {
    screen.on('display-metrics-changed', onDisplayChanged)
    screen.on('display-added', onDisplayChanged)
    screen.on('display-removed', onDisplayChanged)
  }

  win.on('close', () => {
    if (saveBoundsTimer) {
      clearTimeout(saveBoundsTimer)
      saveBoundsTimer = null
    }
    saveWindowState(win)
  })

  win.once('ready-to-show', () => {
    // Windows 下先显示窗口再最大化，避免对隐藏窗口 maximize 后再 show 导致任务栏工作区计算偏差。
    win.show()
    if (savedState.isMaximized) {
      win.maximize()
    }
    syncWindowWorkAreaState({ settle: true })
  })

  win.on('closed', () => {
    if (saveBoundsTimer) {
      clearTimeout(saveBoundsTimer)
      saveBoundsTimer = null
    }
    if (workAreaSettleTimer) {
      clearTimeout(workAreaSettleTimer)
      workAreaSettleTimer = null
    }
    if (screen && typeof screen.removeListener === 'function') {
      screen.removeListener('display-metrics-changed', onDisplayChanged)
      screen.removeListener('display-added', onDisplayChanged)
      screen.removeListener('display-removed', onDisplayChanged)
    }
    if (mainWindow === win) mainWindow = null
  })

  win.webContents.on('did-finish-load', () => {
    syncWindowWorkAreaState()
  })

  const indexHtml = path.join(rendererDist(), 'desktop.html')
  const url = pathToFileURL(indexHtml).href + '#/'
  rendererGuard.register(win.webContents, url)
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!rendererGuard.allowsNavigation(win.webContents, targetUrl)) event.preventDefault()
  })
  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (!rendererGuard.allowsNavigation(win.webContents, targetUrl)) event.preventDefault()
  })
  win.webContents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || !rendererGuard.allowsNavigation(win.webContents, event.url)) event.preventDefault()
  })
  win.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(rendererGuard.allowsPermission(contents, permission, details))
  })
  win.webContents.session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => (
    rendererGuard.allowsPermission(contents, permission, { ...details, requestingOrigin })
  ))
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-attach-webview', event => event.preventDefault())
  manageWindowLifecycle(win, url)
  return win
}

// 证书身份/信任链异常一律拒绝。HTTPS API 与更新均使用 Chromium 默认校验；
// 部署必须配置有效证书，不可用主机名/IP 白名单代替证书身份验证。
app.on('certificate-error', (_event, _webContents, _url, _error, _certificate, callback) => {
  callback(false)
})

app.on('before-quit', event => {
  const win = mainWindow
  if (!win || win.isDestroyed() || closeAllowed.has(win) || systemShutdown.has(win)) return
  event.preventDefault()
  if (getUpdateState().stage === 'installing') return
  quitRequested.add(win)
  win.close()
})

if (powerMonitor && typeof powerMonitor.on === 'function') {
  powerMonitor.on('suspend', () => { printEpoch++ })
  powerMonitor.on('resume', () => { printEpoch++ })
  powerMonitor.on('shutdown', () => {
    printEpoch++
    prepareSystemShutdown()
  })
}

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  const windowsInstalled = app.isPackaged && process.platform === 'win32'
  // 必须早于第一个窗口和通知，否则 Electron 会用另一标识注册个人入口。
  if (windowsInstalled) app.setAppUserModelId(require('./lib/startMenu').APP_ID)
  app.on('second-instance', () => {
    focusExistingWindow()
  })
  app.whenReady().then(() => {
    // 去掉默认「文件 / 编辑 / 视图…」等系统菜单栏（仅 Windows/Linux，macOS 保留原生编辑快捷键菜单）
    if (process.platform !== 'darwin' && typeof Menu.setApplicationMenu === 'function') {
      Menu.setApplicationMenu(null)
    }

    applyDesktopThemePreference(loadThemePreference(), { persist: false })
    if (nativeTheme && typeof nativeTheme.on === 'function') {
      nativeTheme.on('updated', syncAllWindowsBackgroundColor)
    }

    mainWindow = createWindow()

    // 安装器提权结束后，在实际登录用户的上下文中处理旧的重复入口。
    if (windowsInstalled && process.argv.includes('--updated')) {
      require('./lib/startMenu').reconcileStartMenu({
        appData: app.getPath('appData'),
        programData: process.env.ProgramData,
        exe: process.execPath,
        readShortcutLink: file => shell.readShortcutLink(file),
        writeShortcutLink: (file, mode, changes) => shell.writeShortcutLink(file, mode, changes),
      }).then(moved => {
        if (moved) log.info('已备份重复的个人开始菜单快捷方式')
      }).catch(() => log.warn('开始菜单快捷方式核对未完成，保留原有入口'))
    }

    log.info('🚀 应用已启动')

    if (!app.isPackaged) {
      log.info('ℹ️ 未打包：自动更新仅在安装包中启用')
    }
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    mainWindow = createWindow()
    return
  }
  focusExistingWindow()
})
