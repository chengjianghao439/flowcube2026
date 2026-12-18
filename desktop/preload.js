/**
 * Electron 预加载脚本：不暴露 Node；渲染进程与浏览器一致，通过 localStorage 配置 API。
 */
const { contextBridge, ipcRenderer } = require('electron')

let printSequence = 0

// 逐份确认只在本次调用期间有效。页面拿不到 IPC 事件，也不能给主进程指定有效期。
async function printZpl(opts, canSubmit) {
  if (canSubmit == null) return ipcRenderer.invoke('flowcube:print-zpl', opts)
  if (typeof canSubmit !== 'function') throw new Error('无效的送印确认')
  const ticket = ++printSequence
  const check = (_event, target, request) => {
    if (target !== ticket) return
    let ready = false
    try { ready = canSubmit() === true } catch { /* 原消费者已不可用 */ }
    ipcRenderer.send('flowcube:print-checked', request, ready)
  }
  ipcRenderer.on('flowcube:print-check', check)
  try { return await ipcRenderer.invoke('flowcube:print-zpl', opts, ticket) }
  finally { ipcRenderer.removeListener('flowcube:print-check', check) }
}

contextBridge.exposeInMainWorld('flowcubeDesktop', {
  isDesktop: true,
  /** 订阅主进程的更新状态，窗口重载后也能看到原下载。 */
  subscribeUpdateState: (cb) => {
    if (typeof cb !== 'function') return () => {}
    let active = true
    let receivedEvent = false
    const deliver = (payload) => {
      if (!active || !payload) return
      try { cb(payload) } catch { /* 消费者异常不得影响 IPC */ }
    }
    const handler = (_event, payload) => {
      receivedEvent = true
      deliver(payload)
    }
    ipcRenderer.on('flowcube:update-state', handler)
    // 先监听再读取快照；读取期间收到新事件时丢弃旧快照，避免倒退或重复弹窗。
    ipcRenderer.invoke('flowcube:get-update-state').then(payload => {
      if (!receivedEvent) deliver(payload)
    }).catch(() => {})
    return () => {
      active = false
      ipcRenderer.removeListener('flowcube:update-state', handler)
    }
  },
  /** 订阅主进程计算的工作区安全内边距（Windows 最大化客户区超出任务栏工作区时补偿） */
  subscribeWorkAreaInset: (cb) => {
    if (typeof cb !== 'function') return () => {}
    let active = true
    let receivedEvent = false
    const deliver = (payload) => {
      if (!active || !payload) return
      try { cb(payload) } catch { /* 消费者异常不得影响 IPC */ }
    }
    const handler = (_event, payload) => {
      receivedEvent = true
      deliver(payload)
    }
    ipcRenderer.on('flowcube:workarea-inset', handler)
    ipcRenderer.invoke('flowcube:get-workarea-inset').then(payload => {
      if (!receivedEvent) deliver(payload)
    }).catch(() => {})
    return () => {
      active = false
      ipcRenderer.removeListener('flowcube:workarea-inset', handler)
    }
  },
  getAppVersion: () => ipcRenderer.invoke('flowcube:get-app-version'),
  isPackaged: () => ipcRenderer.invoke('flowcube:is-packaged'),
  cancelUpdateDownload: () => ipcRenderer.invoke('flowcube:cancel-update-download'),
  restartToUpdate: () => ipcRenderer.invoke('flowcube:restart-to-update'),
  /** 手动触发更新检查（仪表盘「检查更新」按钮） */
  triggerUpdateCheck: () =>
    ipcRenderer.invoke('flowcube:trigger-update-check'),
  /** ERP 引导完成后的 API 根，供主进程触发自动更新（避免早于 localStorage 写入的竞态） */
  notifyApiOriginReady: (origin) => {
    ipcRenderer.send('flowcube:api-origin-ready', origin)
  },
  /** 渲染层主题偏好同步至主进程（驱动 nativeTheme 标题栏/系统框与窗口背景色防白闪） */
  setThemePreference: (preference) => {
    if (preference === 'light' || preference === 'dark' || preference === 'system') {
      ipcRenderer.send('flowcube:set-theme', preference)
    }
  },
  /** 仅上报标题。是否关闭由主进程的原生确认决定。 */
  setDirtyTabTitles: (titles) => {
    if (Array.isArray(titles)) ipcRenderer.send('flowcube:dirty-tab-titles', titles)
  },
  /** 系统原生 messageBox；返回 { response: 按钮索引 } */
  showMessageBox: (payload) =>
    ipcRenderer.invoke('flowcube:show-message-box', payload),
  /** 主进程枚举当前系统已安装打印机（仅桌面端） */
  getSystemPrinters: () => ipcRenderer.invoke('flowcube:get-system-printers'),
  /** 当前桌面工作站标识，用于远程打印任务领取 */
  getClientInfo: () => ipcRenderer.invoke('flowcube:get-client-info'),
  getPrintClientCredential: (origin) => ipcRenderer.invoke('flowcube:get-print-client-credential', origin),
  setPrintClientCredential: (origin, credential) => ipcRenderer.invoke('flowcube:set-print-client-credential', origin, credential),
  resetPrintClientIdentity: () => ipcRenderer.invoke('flowcube:reset-print-client-identity'),
  /**
   * 本机 ZPL：printerName 与「打印机管理」中名称一致（从本机添加时的系统打印机名）
   * @param {{ content: string, printerName: string }} opts
   */
  printZpl,
})
