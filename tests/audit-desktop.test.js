'use strict'
// Actual main/preload/update modules, with only Electron/network boundaries replaced.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { EventEmitter } = require('node:events')
const { Readable } = require('node:stream')
const { createRequire } = require('node:module')
const { generateManifestKeyPair, signManifestPayload } = require('../desktop/lib/manifestSignature')
const root = path.resolve(__dirname, '..')
const quiet = { log() {}, info() {}, warn() {}, error() {}, initialize() {}, transports: { file: {}, console: {} } }
function load(rel, mocks, extra = {}) {
  const filename = path.join(root, rel)
  const requireFrom = createRequire(filename)
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : requireFrom(name),
    module, exports: module.exports, __dirname: path.dirname(filename),
    URL, AbortController, AbortSignal, console: quiet, Buffer,
    process: { env: {}, platform: process.platform, on() {} },
    setTimeout: (fn, ms) => { if (ms < 3000) queueMicrotask(fn); return 1 }, clearTimeout() {}, ...extra,
  }, { filename })
  return module.exports
}
function harness(t, { hash, content = 'installer', stream, redirect, installerError = false, platform = 'win32', packaged = true, omitPublicKey = false, omitSignature = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-update-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'renderer'))
  fs.writeFileSync(path.join(dir, 'renderer', 'native-update-origin.txt'), 'https://updates.example.test')
  const { publicKey, privateKey } = generateManifestKeyPair()
  if (!omitPublicKey) {
    fs.writeFileSync(path.join(dir, 'renderer', 'update-manifest-pubkey.pem'), publicKey, 'utf8')
  }
  const url = 'https://updates.example.test/current/flowcube-2.0.0.exe'
  const manifest = { version: '2.0.0', notes: '更新说明', url,
    sha256: hash === undefined ? crypto.createHash('sha256').update(content).digest('hex') : hash }
  const calls = []; const boxes = []; const opened = []; const events = new Map(); const handlers = new Map(); const listeners = new Map()
  const messages = new Map()
  let exits = 0
  const app = { getVersion: () => '1.0.0', getPath: () => dir, requestSingleInstanceLock: () => false,
    quit() {}, exit() { exits++ }, on: (name, fn) => events.set(name, fn), isPackaged: packaged }
  const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false,
    executeJavaScript: async () => 'https://custom-api.example.test',
    send: (name, payload) => { for (const fn of listeners.get(name) || []) fn({}, payload) },
  } }
  const rendererGuard = require('../desktop/lib/rendererSecurity').createRendererGuard()
  win.webContents.mainFrame = { url: 'file:///test/renderer/index.html#/' }
  win.webContents.isDestroyed = () => false
  rendererGuard.register(win.webContents, win.webContents.mainFrame.url)
  const electron = {
    app, Menu: {}, BrowserWindow: { fromWebContents: () => win, getAllWindows: () => [] },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => messages.set(name, fn) },
    dialog: { showMessageBox: async (_win, options) => {
      boxes.push(options)
      return { response: 0 }
    } },
    shell: { openPath: async p => { opened.push(p); return '' } },
    net: {
      fetch: async (input, options) => {
        calls.push({ url: input, options })
        let payload = manifest
        if (!omitSignature && !manifest.signature && manifest.version && manifest.sha256 && manifest.url) {
          try {
            const filename = manifest.filename || decodeURIComponent(path.basename(new URL(manifest.url).pathname))
            payload = { ...manifest, ...signManifestPayload({ version: manifest.version, sha256: manifest.sha256, filename }, privateKey) }
          } catch { /* 故意传入非法字段测试拒绝路径 */ }
        }
        return Response.json({ success: true, data: payload })
      },
      request: ({ url: input, ...options }) => {
        calls.push({ url: input, options })
        const request = new EventEmitter()
        const controller = new AbortController()
        request.abort = () => { controller.abort(); request.emit('close') }
        function sendResponse() {
          const response = stream ? Readable.fromWeb(stream(controller.signal)) : Readable.from([Buffer.from(content)])
          response.headers = { 'content-length': String(content.length) }
          response.statusCode = 200
          response.on('close', () => request.emit('close'))
          request.emit('response', response)
        }
        request.followRedirect = () => { calls.push({ url: redirect, options }); sendResponse() }
        request.end = () => queueMicrotask(() => {
          if (!controller.signal.aborted) {
            if (redirect) request.emit('redirect', 302, 'GET', redirect)
            else sendResponse()
          }
        })
        return request
      },
    },
  }
  const extra = { process: { env: {}, resourcesPath: dir, platform, on() {} } }
  const update = load('desktop/lib/updateCheck.js', { electron, 'node:child_process': {
    execFile: (file, args, options, callback) => {
      opened.push({ file, args, options })
      callback(installerError ? Object.assign(new Error('launcher declined'), { code: installerError }) : null)
    },
  } }, extra)
  load('desktop/main.js', { electron, 'electron-log/main': quiet, './lib/updateCheck': update, './lib/localPrint': {}, './lib/rendererSecurity': { createRendererGuard: () => rendererGuard } }, extra)
  const sender = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  let bridge
  load('desktop/preload.js', { electron: {
    contextBridge: { exposeInMainWorld: (_key, value) => { bridge = value } },
    ipcRenderer: {
      invoke: async (name, ...args) => handlers.get(name)?.(sender, ...args),
      send: (name, ...args) => messages.get(name)?.(sender, ...args),
      on: (name, fn) => listeners.set(name, [...(listeners.get(name) || []), fn]),
      removeListener: (name, fn) => listeners.set(name, (listeners.get(name) || []).filter(x => x !== fn)),
    },
  } })
  return { dir, update, app, win, bridge, events, handlers, boxes, opened, manifest, url, calls, listeners, exits: () => exits }
}

test('certificate errors reject unrelated certificates even for the former allowlisted IP', t => {
  const h = harness(t)
  for (const host of ['47.93.228.251', 'updates.example.test']) {
    let allowed
    h.events.get('certificate-error')({ preventDefault() {} }, null, `https://${host}/api/auth/login`,
      'net::ERR_CERT_COMMON_NAME_INVALID', { fingerprint: 'unrelated' }, value => { allowed = value })
    assert.equal(allowed, false)
  }
})

test('the main process obtains its own manifest and downloads without launching the installer', async t => {
  const h = harness(t)
  const states = []
  h.bridge.subscribeUpdateState(state => states.push(state))
  await h.bridge.triggerUpdateCheck({ downloadUrl: 'https://other.example.test/evil.exe' })
  assert.equal(h.update.getUpdateState().stage, 'ready')
  assert.ok(states.some(state => state.stage === 'downloading' && state.percent === 100))
  assert.ok(h.calls.every(c => new URL(c.url).origin === 'https://updates.example.test'))
  assert.equal(h.opened.length, 0)
  assert.equal(h.exits(), 0)
  assert.equal(h.boxes.length, 0)
})

test('the packaged startup checks and downloads once even if the renderer sends its origin twice', { timeout: 2000 }, async t => {
  const h = harness(t)
  const completed = new Promise(resolve => {
    h.bridge.subscribeUpdateState(state => {
      if (state.stage === 'ready' || state.stage === 'error') resolve(state)
    })
  })
  h.bridge.notifyApiOriginReady('https://custom-api.example.test')
  h.bridge.notifyApiOriginReady('https://custom-api.example.test')
  const state = await completed
  assert.equal(state.stage, 'ready')
  assert.equal(h.calls.filter(call => call.url.endsWith('/api/app-update/latest')).length, 1)
  assert.equal(h.opened.length, 0)
})

test('restart without a verified installer is rejected, while explicit restart rereads the manifest and runs NSIS', async t => {
  const h = harness(t)
  await assert.rejects(h.bridge.restartToUpdate(), /下载|校验/)
  await h.bridge.triggerUpdateCheck()
  await Promise.all([h.bridge.restartToUpdate(), h.bridge.restartToUpdate()])
  assert.equal(h.calls.filter(c => c.url.endsWith('/api/app-update/latest')).length, 2)
  assert.equal(h.opened.length, 1)
  assert.match(h.opened[0].args.join(' '), /--updated.*\/S.*--force-run/)
  assert.match(h.opened[0].options.env.FLOWCUBE_INSTALLER_PATH, /update-cache.*\.exe$/)
  assert.equal(h.opened[0].options.env.FLOWCUBE_INSTALLER_SHA256, h.manifest.sha256)
  const script = h.opened[0].args.at(-1)
  assert.match(script, /ReparsePoint[\s\S]*FileShare]::Read[\s\S]*Get-FileHash -InputStream[\s\S]*Start-Process[\s\S]*Dispose/)
  assert.equal(h.exits(), 1)
})

test('installer downloads across a trusted HTTPS redirect and refuses an HTTP downgrade', async t => {
  const https = 'https://updates.example.test/verified/release.exe'
  const redirected = harness(t, { redirect: https })
  await redirected.bridge.triggerUpdateCheck()
  assert.equal(redirected.update.getUpdateState().stage, 'ready')
  assert.ok(redirected.calls.some(call => call.url === https))
  const foreign = harness(t, { redirect: 'https://cdn.example.test/release.exe' })
  await foreign.bridge.triggerUpdateCheck()
  assert.equal(foreign.update.getUpdateState().stage, 'error')
  assert.ok(foreign.calls.every(call => new URL(call.url).origin === 'https://updates.example.test'))
  const insecure = harness(t, { redirect: 'http://cdn.example.test/release.exe' })
  await insecure.bridge.triggerUpdateCheck()
  assert.equal(insecure.update.getUpdateState().stage, 'error')
  assert.match(insecure.update.getUpdateState().message, /HTTPS/)
  assert.ok(insecure.calls.every(call => call.url.startsWith('https://')))
})

test('corrupt installer is removed and never opened', async t => {
  const h = harness(t, { hash: 'a'.repeat(64) })
  await h.bridge.triggerUpdateCheck()
  assert.equal(h.update.getUpdateState().stage, 'error')
  assert.match(h.update.getUpdateState().message, /校验/)
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'update-cache')), [])
  assert.equal(h.opened.length, 0)
})

test('missing manifest digest blocks download and install', async t => {
  const h = harness(t, { hash: '' })
  await h.bridge.triggerUpdateCheck()
  assert.equal(h.update.getUpdateState().stage, 'error')
  assert.equal(h.calls.filter(c => c.options?.method === 'GET').length, 0)
  assert.equal(h.opened.length, 0)
})

test('file modified or manifest superseded after download never runs', async t => {
  const h = harness(t)
  await h.bridge.triggerUpdateCheck()
  const cache = path.join(h.dir, 'update-cache')
  const [file] = fs.readdirSync(cache)
  fs.writeFileSync(path.join(cache, file), 'stage file tampered')
  await h.bridge.restartToUpdate()
  assert.equal(h.update.getUpdateState().stage, 'error')
  await h.bridge.triggerUpdateCheck()
  h.manifest.version = '2.0.1'
  await h.bridge.restartToUpdate()
  assert.equal(h.update.getUpdateState().stage, 'error')
  assert.equal(h.opened.length, 0)
  assert.equal(h.exits(), 0)
})

test('late preload subscriber gets pending update and cleanup removes the listener', async t => {
  const h = harness(t)
  await h.bridge.triggerUpdateCheck()
  const seen = []
  const unsubscribe = h.bridge.subscribeUpdateState(value => seen.push(value))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(seen.length, 1)
  assert.equal(seen[0].version, '2.0.0')
  assert.equal(seen[0].stage, 'ready')
  unsubscribe()
  assert.equal(h.listeners.get('flowcube:update-state').length, 0)
  await h.bridge.triggerUpdateCheck()
  assert.equal(h.calls.filter(c => c.url === h.url).length, 1)
  assert.equal(seen.length, 1)
})

test('after caching a verified installer, only owned stale cache files are removed', async t => {
  const h = harness(t)
  const cache = path.join(h.dir, 'update-cache')
  fs.mkdirSync(cache)
  fs.writeFileSync(path.join(cache, `${'a'.repeat(64)}.exe`), 'stale')
  fs.writeFileSync(path.join(cache, `${'b'.repeat(64)}-${crypto.randomUUID()}.part`), 'incomplete')
  fs.writeFileSync(path.join(cache, 'note.txt'), 'keep')
  await h.bridge.triggerUpdateCheck()
  assert.equal(h.update.getUpdateState().stage, 'ready')
  assert.deepEqual(fs.readdirSync(cache).sort(), [`${h.manifest.sha256}.exe`, 'note.txt'].sort())
})

test('background cancellation removes partial data and leaves a single retry path', async t => {
  let started
  const downloading = new Promise(resolve => { started = resolve })
  let first = true
  const h = harness(t, { stream: signal => new ReadableStream({
    start(controller) {
      if (!first) { controller.enqueue(Buffer.from('installer')); controller.close(); return }
      first = false
      controller.enqueue(Buffer.from('ins'))
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
      started()
    },
  }) })
  const check = h.bridge.triggerUpdateCheck()
  await downloading
  await h.bridge.triggerUpdateCheck()
  await h.bridge.cancelUpdateDownload()
  await check
  assert.equal(h.update.getUpdateState().stage, 'cancelled')
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'update-cache')), [])
  await h.bridge.triggerUpdateCheck()
  assert.equal(h.update.getUpdateState().stage, 'ready')
  assert.equal(h.calls.filter(c => c.url === h.url).length, 2)
  assert.equal(h.opened.length, 0)
})

test('failed or cancelled Windows elevation keeps the application open and the package ready', async t => {
  const h = harness(t, { installerError: true })
  await h.bridge.triggerUpdateCheck()
  await h.bridge.restartToUpdate()
  assert.equal(h.update.getUpdateState().stage, 'ready')
  assert.match(h.update.getUpdateState().message, /未启动|取消/)
  assert.equal(h.exits(), 0)
})

test('same or older and unsupported installations never download an EXE', async t => {
  const h = harness(t)
  h.manifest.version = '1.0.0'
  await h.bridge.triggerUpdateCheck()
  assert.equal(h.update.getUpdateState().stage, 'current')
  assert.equal(h.calls.filter(c => c.url === h.url).length, 0)
  const mac = harness(t, { platform: 'darwin' })
  await mac.bridge.triggerUpdateCheck()
  assert.equal(mac.update.getUpdateState().stage, 'unsupported')
  assert.equal(mac.calls.length, 0)
})


test('启动前文件锁内复核失败会清除待安装状态', async t => {
  const h = harness(t, { installerError: 31 })
  await h.bridge.triggerUpdateCheck()
  await h.bridge.restartToUpdate()
  assert.equal(h.update.getUpdateState().stage, 'error')
  assert.equal(h.exits(), 0)
  await assert.rejects(h.bridge.restartToUpdate(), /下载|校验/)
})

test('桌面窗口限制框架导航和权限，打包时生成专用 CSP 文档', () => {
  const source = fs.readFileSync(path.join(root, 'desktop/main.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  assert.match(source, /'will-frame-navigate'[\s\S]{0,150}!event.isMainFrame[\s\S]{0,130}event.preventDefault/)
  assert.match(source, /setPermissionRequestHandler\([\s\S]{0,140}rendererGuard\.allowsPermission/)
  assert.match(source, /setPermissionCheckHandler\([\s\S]{0,160}rendererGuard\.allowsPermission/)
  assert.match(source, /path.join\(rendererDist\(\), 'desktop.html'\)/)
  const updateSource = fs.readFileSync(path.join(root, 'desktop/lib/updateCheck.js'), 'utf8')
  assert.match(updateSource, /try \{ Assert-NoReparse \$file\.FullName;/)
  const { createRendererGuard } = require('../desktop/lib/rendererSecurity')
  const guard = createRendererGuard()
  const trustedUrl = 'file:///app/renderer/desktop.html#/'
  const contents = { isDestroyed: () => false, mainFrame: { url: trustedUrl }, getURL: () => trustedUrl }
  guard.register(contents, trustedUrl)
  assert.equal(guard.allowsPermission(contents, 'clipboard-sanitized-write', { isMainFrame: true, requestingUrl: trustedUrl }), true)
  assert.equal(guard.allowsPermission(contents, 'notifications', { isMainFrame: true, requestingOrigin: 'file://' }), true)
  assert.equal(guard.allowsPermission(contents, 'clipboard-read', { isMainFrame: true, requestingUrl: trustedUrl }), false)
  assert.equal(guard.allowsPermission(contents, 'media', { isMainFrame: true, requestingUrl: trustedUrl }), false)
  assert.equal(guard.allowsPermission(contents, 'clipboard-sanitized-write', { isMainFrame: false, requestingUrl: trustedUrl }), false)
  assert.equal(guard.allowsPermission(contents, 'clipboard-sanitized-write', { isMainFrame: true, requestingUrl: 'file:///app/renderer/other.html' }), false)
  assert.equal(guard.allowsPermission(contents, 'notifications', { isMainFrame: true, requestingOrigin: 'https://evil.example' }), false)
  const config = fs.readFileSync(path.join(root, 'frontend/vite.config.ts'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  assert.match(config, /script-src 'self';/)
  assert.match(config, /frame-src 'none'; object-src 'none'/)
  assert.match(config, /http-equiv="Content-Security-Policy"/)
})

test('scheduled auto-recheck still runs after initial check ended in current stage', async t => {
  const h = harness(t)
  // First check sees current version 1.0.0 -> enters 'current' stage
  h.manifest.version = '1.0.0'
  await h.update.checkAppUpdate(h.app, h.win)
  assert.equal(h.update.getUpdateState().stage, 'current')

  // Later server publishes 2.0.0; scheduled 4-hour check (manual=false) must NOT no-op
  h.manifest.version = '2.0.0'
  await h.update.checkAppUpdate(h.app, h.win)
  assert.equal(h.update.getUpdateState().stage, 'ready')
  assert.equal(h.update.getUpdateState().version, '2.0.0')
})

test('preload workarea inset subscriber gets initial snapshot, receives live updates, and unsubscribes cleanly', async t => {
  const h = harness(t)
  const received = []
  const unsubscribe = h.bridge.subscribeWorkAreaInset(inset => received.push({ ...inset }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(received, [{ top: 0, right: 0, bottom: 0, left: 0 }])
  h.win.webContents.send('flowcube:workarea-inset', { top: 0, right: 0, bottom: 40, left: 0 })
  assert.deepEqual(received.at(-1), { top: 0, right: 0, bottom: 40, left: 0 })
  unsubscribe()
  assert.equal(h.listeners.get('flowcube:workarea-inset').length, 0)
})

test('update manifest verification is fail-closed when bundled public key is missing', async t => {
  const h = harness(t, { omitPublicKey: true })
  await h.update.checkAppUpdate(h.app, h.win, { manual: true })
  assert.equal(h.update.getUpdateState().stage, 'error')
  assert.match(h.update.getUpdateState().message, /缺少可信更新清单公钥/)
  assert.equal(h.opened.length, 0)
})

test('packaged app ignores FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY env override', async t => {
  const h = harness(t, { omitPublicKey: true })
  const attackerKey = generateManifestKeyPair().publicKey
  process.env.FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY = attackerKey
  t.after(() => { delete process.env.FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY })
  await h.update.checkAppUpdate(h.app, h.win, { manual: true })
  assert.equal(h.update.getUpdateState().stage, 'error')
  assert.match(h.update.getUpdateState().message, /缺少可信更新清单公钥/)
  assert.equal(h.opened.length, 0)
})

// 使用真实主进程注册的生命周期回调，显示器、定时器、原生对话框由测试驱动。
async function windowHarness(t, launch = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-window-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const app = Object.assign(new EventEmitter(), {
    getVersion: () => '1.0.0', getPath: () => dir, requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), quit() {}, isPackaged: launch.packaged,
    setAppUserModelId: id => launch.setId?.(id, loads.length),
  })
  const area = { x: 0, y: 0, width: 1280, height: 720 }
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => ({ workArea: area }), getDisplayMatching: () => ({ workArea: area }),
  })
  const messages = new Map()
  const boxes = []
  const loads = []
  const timers = new Map()
  let win
  let bridge
  class BrowserWindow extends EventEmitter {
    static getAllWindows() { return win ? [win] : [] }
    static fromWebContents() { return win }
    constructor() {
      super()
      win = this
      this.bounds = { ...area }
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false, session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} },
        setWindowOpenHandler() {}, send() {}, executeJavaScript: async () => {},
      })
    }
    getBounds() { return this.bounds }
    setBounds(next) { this.bounds = { ...next } }
    isDestroyed() { return !!this.closed }
    isMinimized() { return false }
    isMaximized() { return false }
    show() {}
    focus() {}
    async loadURL(url) { loads.push(url); this.webContents.mainFrame = { url } }
    close() {
      let prevented = false
      this.emit('close', { preventDefault() { prevented = true } })
      if (!prevented) {
        this.closed = true
        this.emit('closed')
      }
    }
  }
  const electron = {
    app, screen, BrowserWindow, Menu: {}, shell: { readShortcutLink: launch.readLink, writeShortcutLink: launch.writeLink },
    ipcMain: { handle() {}, on: (name, fn) => messages.set(name, fn) },
    dialog: { showMessageBox: (_, options) => new Promise(resolve => {
      boxes.push({ ...options, answer: response => resolve({ response }) })
    }) },
    contextBridge: { exposeInMainWorld: (_, value) => { bridge = value } },
    ipcRenderer: { send: (name, ...args) => messages.get(name)?.({
      sender: win.webContents, senderFrame: win.webContents.mainFrame,
    }, ...args) },
  }
  load('desktop/main.js', {
    electron, 'electron-log/main': quiet, './lib/localPrint': {},
    './lib/startMenu': { ...require('../desktop/lib/startMenu'), reconcileStartMenu: launch.reconcile },
    './lib/updateCheck': { supportsWindowsUpdate: () => false, getUpdateState: () => ({ stage: 'idle' }) },
  }, {
    process: { env: { ProgramData: 'common' }, platform: launch.platform ?? process.platform, on() {},
      resourcesPath: dir, argv: launch.argv ?? [], execPath: 'desktop.exe' },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn },
    clearTimeout(fn) { timers.delete(fn) },
  })
  load('desktop/preload.js', { electron })
  await new Promise(resolve => setImmediate(resolve))
  const tick = async (limit = 3000) => {
    for (const [fn, ms] of [...timers]) if (ms <= limit && timers.delete(fn)) fn()
    await new Promise(resolve => setImmediate(resolve))
  }
  return { win, app, bridge, boxes, screen, loads, tick, wc: win.webContents }
}

test('连续关闭只确认一次，取消后刷新仍受保护，确认后才放行本窗的卸载', async t => {
  const { win, wc, boxes, bridge, tick } = await windowHarness(t)
  const unloadAllowed = () => {
    let allowed = false
    wc.emit('will-prevent-unload', { preventDefault() { allowed = true } })
    return allowed
  }
  win.close()
  win.close()
  assert.equal(boxes.length, 1)
  assert.doesNotMatch(boxes[0].message, /未保存/)
  boxes[0].answer(1)
  await tick()
  assert.equal(win.isDestroyed(), false)
  bridge.setDirtyTabTitles(['新建销售单', '新建采购单'])
  win.close()
  win.close()
  assert.equal(boxes.length, 2)
  assert.match(boxes[1].message, /未保存/)
  assert.match(boxes[1].detail, /新建销售单.*新建采购单/s)
  assert.equal(boxes[1].defaultId, 1)
  boxes[1].answer(1)
  await tick()
  assert.equal(unloadAllowed(), false)
  win.close()
  assert.equal(boxes[2].detail, boxes[1].detail)
  boxes[2].answer(0)
  await tick()
  assert.equal(win.isDestroyed(), true)
})

test('仅原生确认后允许绕过一次 beforeunload，普通刷新及下次刷新都不放行', async t => {
  const { win, wc, boxes, tick } = await windowHarness(t)
  let allowed = 0
  function unload() { wc.emit('will-prevent-unload', { preventDefault() { allowed++ } }) }
  unload()
  assert.equal(allowed, 0)
  win.close()
  win.close = () => { unload(); unload() }
  boxes[0].answer(0)
  await tick()
  assert.equal(allowed, 1)
})

test('连续渲染崩溃即使每次成功加载也只自动重试两次，手动重试后稳定运行才恢复额度', async t => {
  const { wc, loads, boxes, tick } = await windowHarness(t)
  const crash = () => wc.emit('render-process-gone', {}, { reason: 'crashed' })
  for (let i = 0; i < 3; i++) {
    wc.emit('did-finish-load')
    crash()
    await tick()
  }
  assert.equal(loads.length, 3)
  assert.equal(boxes.length, 1)
  assert.match(boxes[0].buttons[0], /重试/)
  boxes[0].answer(0)
  await tick()
  assert.equal(loads.length, 4)
  wc.emit('did-finish-load')
  await tick(60000)
  crash()
  await tick()
  assert.equal(loads.length, 5)
})

test('主文档加载失败合并重复信号，耗尽后可直接退出，关闭后不再加载', async t => {
  const { wc, win, boxes, tick, loads, screen } = await windowHarness(t)
  const fail = (code = -6, main = true) => wc.emit('did-fail-load', {}, code, 'fail', loads[0], main)
  fail(-3)
  fail(-6, false)
  await tick()
  assert.equal(loads.length, 1)
  for (let i = 0; i < 3; i++) {
    fail()
    fail()
    await tick()
    assert.equal(loads.length, Math.min(i + 2, 3))
  }
  assert.equal(boxes.length, 1)
  assert.match(boxes[0].buttons[1], /退出/)
  boxes[0].answer(1)
  await tick(60000)
  assert.equal(win.isDestroyed(), true)
  assert.equal(screen.listenerCount('display-removed'), 0)
  assert.equal(boxes.length, 1)
  assert.equal(loads.length, 3)
})

test('关窗确认期间不重载，取消后继续恢复，已恢复的文档不再重试', async t => {
  const { win, wc, boxes, loads, tick } = await windowHarness(t)
  const fail = () => wc.emit('did-fail-load', {}, -6, 'fail', loads[0], true)
  fail()
  win.close()
  await tick()
  assert.equal(loads.length, 1)
  boxes[0].answer(1)
  await tick()
  await tick()
  assert.equal(loads.length, 2)
  fail()
  // 另一轮导航已成功提交新的主文档。
  wc.emit('did-navigate', {}, loads[0])
  wc.emit('did-finish-load')
  await tick()
  assert.equal(loads.length, 2)
})

test('副屏断开和第二次启动都让离屏窗口可见', async t => {
  const { win, screen, app, tick } = await windowHarness(t)
  win.bounds = { x: 2000, y: -100, width: 1700, height: 900 }
  screen.emit('display-removed')
  await tick()
  assert.deepEqual(win.bounds, { x: 0, y: 0, width: 1280, height: 720 })
  win.bounds.x = -2000
  app.emit('second-instance')
  assert.equal(win.bounds.x, 0)
})

test('最大化的窗口断开副屏后恢复到剩余显示器，仍保持最大化', async t => {
  const { win, screen, tick } = await windowHarness(t)
  win.bounds.x = 2000
  let maximized = true
  win.isMaximized = () => maximized
  win.getNormalBounds = () => win.bounds
  win.maximize = () => { maximized = true; win.emit('maximize') }
  win.unmaximize = () => { maximized = false; win.emit('unmaximize') }
  screen.emit('display-removed')
  await tick()
  assert.equal(win.bounds.x, 0)
  assert.equal(win.isMaximized(), true)
})

test('应用菜单退出同样确认，新主文档不能沿用旧确认或旧未保存标签', async t => {
  const { win, app, bridge, wc, boxes, tick } = await windowHarness(t)
  let exits = 0
  app.quit = () => {
    let intercepted = false
    app.emit('before-quit', { preventDefault() { intercepted = true } })
    if (!intercepted) { exits++; win.close() }
  }
  bridge.setDirtyTabTitles(['旧表单'])
  app.quit()
  assert.equal(exits, 0)
  assert.match(boxes[0].detail, /旧表单/)
  wc.emit('did-navigate')
  boxes[0].answer(0)
  await tick()
  assert.equal(win.isDestroyed(), false)
  app.quit()
  assert.equal(boxes[1].detail, undefined)
  boxes[1].answer(0)
  await tick()
  assert.equal(exits, 1)
  assert.equal(win.isDestroyed(), true)
})

test('确认时收到新增未保存标签，不沿用空白工作区的退出授权', async t => {
  const { win, bridge, boxes, tick } = await windowHarness(t)
  win.close()
  bridge.setDirtyTabTitles(['新建销售单'])
  boxes[0].answer(0)
  await tick()
  assert.equal(win.isDestroyed(), false)
  win.close()
  assert.match(boxes[1].detail, /新建销售单/)
})

test('恢复提示期间页面自己加载成功，过期的重试选择不再重新加载', async t => {
  const { wc, boxes, loads, tick } = await windowHarness(t)
  for (let i = 0; i < 3; i++) {
    wc.emit('render-process-gone', {}, { reason: 'crashed' })
    await tick()
  }
  wc.emit('did-navigate', {}, loads[0])
  wc.emit('did-finish-load')
  boxes[0].answer(0)
  await tick()
  assert.equal(loads.length, 3)
})

test('最大化窗口只剩 8 像素边框相交时重定位，正常最大化溢出 8 像素不抖动', async t => {
  const { win, screen, tick } = await windowHarness(t)
  let maximized = true
  let restores = 0
  win.isMaximized = () => maximized
  win.getNormalBounds = () => win.bounds
  win.maximize = () => { maximized = true; win.emit('maximize') }
  win.unmaximize = () => { restores++; maximized = false; win.emit('unmaximize') }
  win.bounds = { x: -8, y: -8, width: 1296, height: 736 }
  screen.emit('display-metrics-changed')
  await tick()
  assert.equal(restores, 0)
  for (const [x, y] of [[1272, -8], [-1288, -8], [-8, 712], [-8, -728]]) {
    win.bounds = { x, y, width: 1296, height: 736 }
    screen.emit('display-removed')
    await tick()
    assert.deepEqual(win.bounds, { x: 0, y: 0, width: 1280, height: 720 })
    assert.equal(win.isMaximized(), true)
  }
  assert.equal(restores, 4)
})

test('失败主文档随后发出完成事件不能取消待恢复或重置额度', async t => {
  const { wc, boxes, loads, tick } = await windowHarness(t)
  for (let i = 0; i < 3; i++) {
    wc.emit('did-fail-load', {}, -6, 'fail', loads[0], true)
    wc.emit('did-finish-load')
    await tick(60000)
    assert.equal(loads.length, Math.min(i + 2, 3))
  }
  assert.equal(boxes.length, 1)
  wc.emit('did-finish-load')
  boxes[0].answer(0)
  await tick()
  assert.equal(loads.length, 4)
})

test('旧恢复提示期间新主文档再次崩溃，旧选择失效，新的恢复提示只出现一次且退出后停止', async t => {
  const { win, wc, boxes, loads, tick } = await windowHarness(t)
  const crash = () => wc.emit('render-process-gone', {}, { reason: 'crashed' })
  for (let i = 0; i < 3; i++) {
    crash()
    await tick()
  }
  assert.equal(boxes.length, 1)
  wc.emit('did-navigate', {}, loads[0])
  wc.emit('did-finish-load')
  crash()
  crash()
  await tick()
  assert.equal(boxes.length, 1)
  boxes[0].answer(0)
  await tick()
  await tick()
  assert.equal(loads.length, 3)
  assert.equal(boxes.length, 2)
  assert.match(boxes[1].buttons[0], /重试/)
  boxes[1].answer(1)
  await tick()
  await tick(60000)
  assert.equal(win.isDestroyed(), true)
  assert.equal(boxes.length, 2)
  assert.equal(loads.length, 3)
})

test('只在安装版 Windows 更新重启时静默核对入口，读取失败不阻塞开窗', async t => {
  for (const [platform, packaged, argv, expected] of [
    ['win32', true, ['--updated'], 1], ['win32', true, [], 0],
    ['win32', false, ['--updated'], 0], ['darwin', true, ['--updated'], 0],
  ]) {
    const calls = []
    const h = await windowHarness(t, {
      platform, packaged, argv, readLink: p => 'link-' + p,
      reconcile: async opts => { calls.push(opts); throw Error('menu locked') },
    })
    assert.equal(calls.length, expected)
    if (expected) {
      assert.equal(calls[0].appData, h.app.getPath('appData'))
      assert.equal(calls[0].programData, 'common')
      assert.equal(calls[0].exe, 'desktop.exe')
      assert.equal(calls[0].readShortcutLink('one'), 'link-one')
    }
    assert.equal(h.loads.length, 1)
    assert.equal(h.boxes.length, 0)
  }
})

function menuFixture(t, relative = '极序 Flow.lnk') {
  const { reconcileStartMenu } = require('../desktop/lib/startMenu')
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'flow-menu-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const exe = path.join(root, '极序 Flow.exe')
  fs.writeFileSync(exe, 'test')
  const appData = path.join(root, 'personal')
  const programData = path.join(root, 'common')
  const programs = path.join('Microsoft', 'Windows', 'Start Menu', 'Programs')
  const user = path.join(appData, programs, relative)
  const publicLink = path.join(programData, programs, relative)
  const backup = path.join(appData, 'FlowCube', 'StartMenuBackup')
  const bytes = Buffer.alloc(100)
  Buffer.from('4c0000000114020000000000c000000000000046', 'hex').copy(bytes)
  bytes.writeUInt32LE(1, 60)
  for (const p of [user, publicLink]) {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, bytes)
  }
  const common = { target: exe, appUserModelId: 'com.flowcube.erp', cwd: root, args: '', icon: exe, iconIndex: 0, description: '极序 Flow' }
  const personal = { ...common }
  const run = (readShortcutLink = p => p === user ? personal : common) =>
    reconcileStartMenu({ appData, programData, exe, readShortcutLink })
  return { run, user, publicLink, bytes, common, personal, backup, exe, appData, programData }
}

test('Windows 更新将相同目标的个人入口原样备份，保留公共入口，重复执行和还原后不再移动', async t => {
  for (const name of ['极序 Flow.lnk', '极序 Flow/.lnk', '极序 Flow/极序 Flow.lnk']) {
    const { run, user, publicLink, bytes, backup } = menuFixture(t, name)
    assert.equal(await run(), true)
    assert.deepEqual(fs.readFileSync(publicLink), bytes)
    assert.equal(fs.existsSync(user), false)
    const saved = path.join(backup, name + '.bak')
    assert.deepEqual(fs.readFileSync(saved), bytes)
    assert.equal(await run(), false)
    fs.copyFileSync(saved, user)
    assert.equal(await run(), false)
    assert.deepEqual(fs.readFileSync(user), bytes)
    assert.deepEqual(fs.readFileSync(saved), bytes)
  }
})

test('Windows 更新兼容个人入口缺省的属性，必须实际指向相同程序', async t => {
  const { run, user, publicLink, personal, backup, bytes } = menuFixture(t)
  const folder = path.join(path.dirname(user), '极序 Flow')
  const nested = path.join(folder, '.lnk')
  fs.mkdirSync(folder)
  fs.renameSync(user, nested)
  const legacy = { ...personal, appUserModelId: '', description: '', icon: '', cwd: '' }
  fs.appendFileSync(nested, 'legacy')
  const expected = fs.readFileSync(nested)
  assert.equal(await run(p => p === nested ? legacy : personal), true)
  assert.deepEqual(fs.readFileSync(publicLink), bytes)
  assert.deepEqual(fs.readFileSync(path.join(backup, '极序 Flow', '.lnk.bak')), expected)
})

test('Windows 更新遇到多份候选、损坏文件或备份目录冲突，不改动菜单', async t => {
  const { run, user, publicLink, backup, bytes, exe } = menuFixture(t)
  const nested = path.join(path.dirname(user), '极序 Flow', '极序 Flow.lnk')
  fs.mkdirSync(path.dirname(nested))
  fs.copyFileSync(user, nested)
  assert.equal(await run(), false)
  assert.deepEqual(fs.readFileSync(nested), bytes)
  fs.unlinkSync(nested)
  fs.writeFileSync(user, Buffer.alloc(120))
  assert.equal(await run(), false)
  assert.deepEqual(fs.readFileSync(user), Buffer.alloc(120))
  fs.writeFileSync(user, bytes)
  fs.mkdirSync(backup, { recursive: true })
  assert.equal(await run(), false)
  fs.rmdirSync(backup)
  fs.unlinkSync(exe)
  assert.equal(await run(), false)
  assert.deepEqual(fs.readFileSync(user), bytes)
  assert.deepEqual(fs.readFileSync(publicLink), bytes)
})

test('Windows 更新保留唯一入口、其他应用与自定义的启动方式', async t => {
  const { run, personal, common, user, publicLink, backup, bytes } = menuFixture(t)
  for (const change of [{ target: 'D:\\极序 Flow.exe' }, { args: '--other' }, { cwd: 'E:\\' },
    { appUserModelId: 'other.app' }, { description: '自定义' }, { icon: 'custom.ico' }, { iconIndex: 1 }]) {
    Object.assign(personal, common, change)
    assert.equal(await run(), false)
    assert.deepEqual(fs.readFileSync(user), bytes)
  }
  Object.assign(personal, common)
  for (const [offset, value] of [[20, 0x2000], [60, 3], [64, 0x241]]) {
    const modified = Buffer.from(bytes)
    modified.writeUInt32LE(value, offset)
    fs.writeFileSync(user, modified)
    assert.equal(await run(), false)
    assert.deepEqual(fs.readFileSync(user), modified)
  }
  fs.writeFileSync(user, bytes)
  common.appUserModelId = personal.appUserModelId = ''
  assert.equal(await run(), false)
  common.appUserModelId = personal.appUserModelId = 'com.flowcube.erp'
  fs.unlinkSync(publicLink)
  assert.equal(await run(), false)
  assert.deepEqual(fs.readFileSync(user), bytes)
  assert.equal(fs.existsSync(backup), false)
})

test('Windows 更新遇到路径跳转、快捷方式读错、用户修改或公共入口消失，保留个人入口', async t => {
  const { run, user, publicLink, common, bytes, appData, backup } = menuFixture(t)
  await assert.rejects(run(() => { throw Error('cannot read shortcut') }), /cannot read/)
  const real = appData + '-redirected'
  fs.renameSync(appData, real)
  fs.symlinkSync(real, appData, 'junction')
  assert.equal(await run(), false)
  assert.deepEqual(fs.readFileSync(user), bytes)
  fs.unlinkSync(appData)
  fs.renameSync(real, appData)
  assert.equal(await run(p => {
    if (p === user) fs.appendFileSync(user, 'custom')
    return common
  }), false)
  assert.equal(fs.statSync(user).size, bytes.length + 6)
  fs.writeFileSync(user, bytes)
  assert.equal(await run(p => {
    if (p === user) fs.unlinkSync(publicLink)
    return common
  }), false)
  assert.deepEqual(fs.readFileSync(user), bytes)
  assert.equal(fs.existsSync(backup), false)
})

test('安装版 Windows 在开窗前使用安装器的应用标识，普通启动也能让新通知沿用', async t => {
  const id = require('../desktop/package.json').build.appId
  assert.equal(id, 'com.flowcube.erp')
  for (const [platform, packaged, argv, expected] of [
    ['win32', true, [], [id]], ['win32', true, ['--updated'], [id]],
    ['win32', false, ['--updated'], []], ['darwin', true, [], []], ['linux', true, [], []],
  ]) {
    const beforeWindow = []
    const writes = []
    const h = await windowHarness(t, {
      platform, packaged, argv,
      setId: (appId, opened) => { assert.equal(opened, 0); beforeWindow.push(appId) },
      writeLink: (...args) => { writes.push(args); return true },
      reconcile: async opts => opts.writeShortcutLink('staged.lnk', 'update', { appUserModelId: id }),
    })
    assert.deepEqual(beforeWindow, expected)
    assert.deepEqual(writes, expected.length && argv.length ? [['staged.lnk', 'update', { appUserModelId: id }]] : [])
    assert.equal(h.boxes.length, 0)
  }
})

function toastFixture(t, relative) {
  const f = menuFixture(t, relative)
  const { reconcileStartMenu } = require('../desktop/lib/startMenu')
  const activator = '{B99CDAA1-2F1C-4FDF-838F-2EC4771C89CF}'
  const original = Buffer.concat([f.bytes, Buffer.from('legacy')])
  const changed = Buffer.concat([f.bytes, Buffer.from('current')])
  fs.writeFileSync(f.user, original)
  f.common.description = '极序 Flow 桌面客户端（Electron）'
  Object.assign(f.personal, {
    appUserModelId: 'electron.app.极序 Flow', description: '极序 Flow', toastActivatorClsid: activator, icon: '',
  })
  const staged = { ...f.personal, appUserModelId: f.common.appUserModelId }
  const saved = path.join(f.backup, '极序 Flow.lnk.bak')
  const writes = []
  const run = (afterWrite = () => true) => reconcileStartMenu({
    appData: f.appData, programData: f.programData, exe: f.exe,
    readShortcutLink(file) {
      if (file === f.publicLink) return f.common
      return file === f.user && !fs.readFileSync(file).equals(changed) ? f.personal : staged
    },
    writeShortcutLink(file, mode, changes) {
      assert.notEqual(file, f.user)
      assert.notEqual(file, f.publicLink)
      assert.notEqual(file, saved)
      assert.deepEqual(fs.readFileSync(file), original)
      assert.equal(mode, 'update')
      assert.deepEqual(changes, { appUserModelId: 'com.flowcube.erp' })
      writes.push(file)
      fs.writeFileSync(file, changed)
      return afterWrite(file)
    },
  })
  return { ...f, run, saved, original, changed, staged, writes }
}

test('更新只统一 Electron 通知入口的标识，保留激活信息、公共文件及可还原的原件', async t => {
  const f = toastFixture(t)
  assert.equal(await f.run(), true)
  assert.deepEqual(fs.readFileSync(f.user), f.changed)
  assert.deepEqual(fs.readFileSync(f.saved), f.original)
  assert.deepEqual(fs.readFileSync(f.publicLink), f.bytes)
  assert.equal(fs.existsSync(f.writes[0]), false)
  assert.equal(await f.run(), false)
  fs.copyFileSync(f.saved, f.user)
  assert.equal(await f.run(), false)
  assert.equal(f.writes.length, 1)
  assert.deepEqual(fs.readFileSync(f.user), f.original)
})

test('通知入口例外不覆盖改名、不同标识、缺失激活信息、自定义及非根目录入口', async t => {
  const f = toastFixture(t)
  const personal = { ...f.personal }
  for (const change of [
    { appUserModelId: 'electron.app.其他应用' }, { appUserModelId: 'com.flowcube.erp' },
    { description: '极序 Flow 自定义' }, { toastActivatorClsid: '' }, { toastActivatorClsid: 'invalid' },
    { args: '--other' }, { target: 'D:\\极序 Flow.exe' }, { icon: 'custom.ico' }, { cwd: 'E:\\' },
  ]) {
    Object.assign(f.personal, personal, change)
    assert.equal(await f.run(), false)
  }
  Object.assign(f.personal, personal)
  f.common.appUserModelId = ''
  assert.equal(await f.run(), false)
  assert.equal(f.writes.length, 0)
  assert.equal(fs.existsSync(f.backup), false)
  assert.deepEqual(fs.readFileSync(f.user), f.original)
  const nested = toastFixture(t, '极序 Flow/极序 Flow.lnk')
  assert.equal(await nested.run(), false)
  assert.equal(nested.writes.length, 0)
})

test('通知入口写入失败、回读不符、个人或公共文件并发变化都保留现场，允许下次重新核对', async t => {
  for (const issue of ['fail', 'throw', 'activator', 'id', 'target', 'args', 'personal', 'public']) {
    const f = toastFixture(t)
    const pending = f.run(() => {
      if (issue === 'throw') throw new Error('write failed')
      if (issue === 'activator') f.staged.toastActivatorClsid = 'ad930d50-22c3-4919-929d-73ca54c63224'
      if (issue === 'id') f.staged.appUserModelId = 'wrong'
      if (issue === 'target') f.staged.target = 'D:\\极序 Flow.exe'
      if (issue === 'args') f.staged.args = '--changed'
      if (issue === 'personal') fs.appendFileSync(f.user, 'changed')
      if (issue === 'public') fs.unlinkSync(f.publicLink)
      return issue !== 'fail'
    })
    if (issue === 'throw') await assert.rejects(pending, /write failed/)
    else assert.equal(await pending, false)
    assert.equal(f.writes.length, 1)
    assert.equal(fs.existsSync(f.writes[0]), false)
    assert.equal(fs.existsSync(f.backup), false)
    assert.deepEqual(fs.readFileSync(f.user), issue === 'personal' ? Buffer.concat([f.original, Buffer.from('changed')]) : f.original)
    if (issue === 'fail') assert.equal(await f.run(), true)
  }
})

test('快捷方式起始位置仅多一个末尾分隔符仍是原目录，保护不同工作目录', async t => {
  const f = menuFixture(t)
  f.personal.cwd = path.join(path.dirname(f.exe), 'other') + path.sep
  assert.equal(await f.run(), false)
  f.personal.cwd = path.dirname(f.exe) + path.sep
  assert.equal(await f.run(), true)
})

test('通知入口仍须核对公共身份、两个文件的启动方式和备份目录', async t => {
  const f = toastFixture(t)
  for (const change of [{ toastActivatorClsid: f.personal.toastActivatorClsid }, { args: '--other' },
    { target: f.exe + '.other' }, { appUserModelId: 'other.app' }]) {
    const original = { ...f.common }
    Object.assign(f.common, change)
    assert.equal(await f.run(), false)
    for (const key of Object.keys(change)) delete f.common[key]
    Object.assign(f.common, original)
  }
  for (const [offset, value] of [[20, 0x2000], [60, 7], [64, 0x241]]) {
    const modified = Buffer.from(f.original)
    modified.writeUInt32LE(value, offset)
    fs.writeFileSync(f.user, modified)
    assert.equal(await f.run(), false)
    assert.deepEqual(fs.readFileSync(f.user), modified)
  }
  fs.writeFileSync(f.user, f.original)
  fs.mkdirSync(f.backup, { recursive: true })
  fs.writeFileSync(f.saved, 'existing')
  assert.equal(await f.run(), false)
  assert.equal(f.writes.length, 0)
  assert.equal(fs.readFileSync(f.saved, 'utf8'), 'existing')
  assert.deepEqual(fs.readFileSync(f.user), f.original)
})
