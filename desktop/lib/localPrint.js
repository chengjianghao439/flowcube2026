/**
 * ERP 桌面端本机标签：打印机名校验在 main.js（getPrintersAsync，与「打印机管理」同源）
 * - Windows：驱动位图或 WinSpool RAW
 * - macOS / Linux：CUPS 位图或 RAW
 */
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFile } = require('child_process')
const { setTimeout: delay } = require('node:timers/promises')
const {
  normalizePrintMode,
  parseRasterZpl,
  buildOptimizedZpl,
  build1BppBmp,
  buildTsplBuffer,
} = require('./labelPayload')

function powershellExe() {
  const root = process.env.SystemRoot || process.env.windir
  if (root) {
    return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  }
  return 'powershell.exe'
}

function stripUtf8Bom(s) {
  const t = String(s ?? '')
  if (t.charCodeAt(0) === 0xfeff) return t.slice(1)
  return t
}

const RAW_TIMEOUT_MS = 30_000

// 任务已提交时，清理失败不能把成功改报为失败；驱动异常也应保留原始原因。
// 只重试本次 mkdtemp 创建的目录，绝不重新调用打印指令。
async function removeLabelDirectory(dir) {
  for (const waitMs of [0, 50, 100]) {
    try {
      if (waitMs) await delay(waitMs)
      await fs.promises.rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE'].includes(error?.code)) break
    }
  }
  try {
    require('electron-log/main').warn('[FlowCube RAW] 标签临时目录清理失败，请检查文件占用和临时目录权限。')
  } catch {
    // 本机日志不可用也不能改变投递结果。
  }
}

async function withTempFile(filename, content, check, submit) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fc_desktop_zpl_'))
  try {
    await fs.promises.chmod(dir, 0o700)
    const file = path.join(dir, filename)
    await fs.promises.writeFile(file, content, { flag: 'wx', mode: 0o600 })
    await check?.()
    await submit(file)
  } finally {
    await removeLabelDirectory(dir)
  }
}

async function submitLp(queue, content, check, raster) {
  const options = ['-d', queue, '-o']
  if (raster) {
    const wStr = Number.isInteger(raster.widthMm) ? String(raster.widthMm) : raster.widthMm.toFixed(1)
    const hStr = Number.isInteger(raster.heightMm) ? String(raster.heightMm) : raster.heightMm.toFixed(1)
    options.push('media=Custom.' + wStr + 'x' + hStr + 'mm', '-o', 'fit-to-page=false')
  } else {
    options.push('raw')
  }
  await withTempFile(raster ? 'label.bmp' : 'label.raw', content, check, file => new Promise((resolve, reject) => {
    execFile('lp', [...options, file], { timeout: RAW_TIMEOUT_MS }, error => {
      if (!error) return resolve()
      if (error.killed || error.code === 'ETIMEDOUT') return reject(new Error('本机打印进程超时或被中断'))
      reject(error)
    })
  }))
}

/** 将 stderr/stdout 转为可读字符串（先严格按 UTF-8 解码，非 UTF-8 再回退中文 Windows 代码页 gb18030，避免报错乱码） */
function decodeWindowsProcessOutput(buf) {
  if (buf == null || buf.length === 0) return ''
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf))
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b)
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(b)
    } catch {
      return b.toString('utf8')
    }
  }
}

function bufferForWindowsRaw(stringContent) {
  return Buffer.from(stringContent, 'utf8')
}

// 同一 PowerShell 进程中的每份都是一个独立作业。在下一份开始前确认，
// 不终止已送交驱动的本份。管道中只有固定标记和 0/1，不传凭据或标签内容。
function watchPrintRequests(child, check) {
  const decoder = new TextDecoder('utf-8')
  let pending = ''
  child.stdin.on('error', () => { /* 进程已关闭，投递结果仍由 execFile 回调报告 */ })
  child.stdout.on('data', chunk => {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
    pending = lines.pop()
    for (const line of lines) {
      if (line.trim() !== 'FC_CHECK') continue
      void check().then(() => '1\n', () => '0\n').then(answer => {
        if (!child.stdin.destroyed) child.stdin.write(answer)
      }).catch(() => { /* 进程已关闭 */ })
    }
  })
}

async function submitWindows(printerName, payload, copies, check, raster) {
  const directory = __dirname.replace(/([\\/])app\.asar(?=[\\/])/, '$1app.asar.unpacked')
  const script = path.join(directory, raster ? 'print-gdi-bitmap.ps1' : 'print-zpl-raw.ps1')
  await fs.promises.access(script, fs.constants.R_OK)
  const count = Math.max(1, Math.min(100, Math.trunc(Number(copies) || 1)))
  const timeoutMs = Math.min(180_000, RAW_TIMEOUT_MS + (count - 1) * (raster ? 2000 : 1500))
  await withTempFile(raster ? 'label.bmp' : 'label.raw', payload, check, file => new Promise((resolve, reject) => {
    const source = raster
      ? ['-BmpPath', file, '-WidthMm', String(raster.widthMm), '-HeightMm', String(raster.heightMm)]
      : ['-ZplPath', file]
    const child = execFile(powershellExe(), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      ...source, '-Copies', String(count), ...(check ? ['-CheckBeforeSend'] : []),
    ], {
      timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'buffer',
      env: { ...process.env, FC_PRINTER_NAME: printerName },
    }, (error, stdout, stderr) => {
      if (!error) return resolve()
      if (error.killed || error.code === 'ETIMEDOUT') {
        return reject(new Error('Windows 打印进程超时或被中断，已提交份数不明，请人工核对后再补打'))
      }
      const output = decodeWindowsProcessOutput(stdout).replace(/^FC_CHECK\r?$/gm, '').trim()
      const detail = decodeWindowsProcessOutput(stderr) || output || error.message
      const fallback = raster
        ? 'Windows 驱动打印失败，请核对打印机驱动、纸张尺寸或切换打印模式'
        : 'Windows RAW 打印失败，请核对驱动和打印机队列'
      reject(new Error(detail.trim() || fallback))
    })
    if (check) watchPrintRequests(child, check)
  }))
}

/**
 * @param {{ content: string, printerName: string, copies?: number, printMode?: 'driver'|'zpl_raw'|'tspl_raw' }} opts
 */
async function printZpl(opts, check) {
  const content = stripUtf8Bom(String(opts?.content ?? '').trim())
  if (!content) throw new Error('打印内容为空')
  const printerName = String(opts?.printerName ?? '').trim()
  if (!printerName) {
    throw new Error('缺少打印机名称。请在「设置 → 打印机管理」点击「绑定打印机」，选择本机打印机和用途。')
  }
  const isZpl = content.includes('^XA') && content.includes('^XZ')
  if (!isZpl) {
    throw new Error('标签格式异常：须为 ZPL（^XA…^XZ），请检查模板配置')
  }
  const copies = Math.max(1, Math.min(100, Math.trunc(Number(opts?.copies) || 1)))
  const mode = normalizePrintMode(opts?.printMode)
  const raster = parseRasterZpl(content)
  const platform = os.platform()

  // 1. 通用系统驱动打印（默认）：对光栅标签通过 OS 驱动输出精确 1-bit 位图，通吃各品牌打印机；
  //    纯指令 ZPL（如第三方快递面单或手写 ZPL 模板）自动回退 ZPL RAW 直发。
  if (mode === 'driver' && raster) {
    const bmpBuffer = build1BppBmp(raster)
    try {
      console.log(`[FlowCube GDI] BMP ${raster.widthMm}x${raster.heightMm}mm@${raster.dpi}dpi (${bmpBuffer.length} bytes) x${copies} → ${printerName}`)
    } catch { /* 忽略 */ }
    if (platform === 'win32') {
      await submitWindows(printerName, bmpBuffer, copies, check, raster)
      return
    }
    try {
      for (let i = 0; i < copies; i += 1) {
        await submitLp(printerName, bmpBuffer, check, raster)
      }
      return
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err)
      throw new Error(msg.trim() || '系统驱动打印失败，请核对打印机队列或切换打印模式')
    }
  }

  // 2. TSPL RAW 直打
  if (mode === 'tspl_raw') {
    if (!raster) {
      throw new Error('当前任务为纯 ZPL 指令（如电子面单或手写 ZPL 模板），不支持 TSPL 直打；请将该打印机切换为「系统驱动（通用）」或「ZPL 直打」')
    }
    const tsplSingle = buildTsplBuffer(raster, { copies: 1 })
    try {
      console.log(`[FlowCube RAW] TSPL ${tsplSingle.length} bytes x${copies} → ${printerName}`)
    } catch { /* 忽略 */ }
    if (platform === 'win32') {
      await submitWindows(printerName, tsplSingle, copies, check)
      return
    }
    try {
      for (let i = 0; i < copies; i += 1) {
        await submitLp(printerName, tsplSingle, check)
      }
      return
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err)
      throw new Error(msg.trim() || 'CUPS lp TSPL 打印失败，请确认队列名正确且接受 raw 作业')
    }
  }

  // 3. ZPL RAW 直打（及 driver 模式下纯 ZPL 指令自动回退）：
  //    光栅标签自动转为分条带 + ZPL-II ASCII RLE 压缩 + \r\n 换行，兼顾真斑马与国产 ZPL 仿真机；
  //    外部原生 ZPL（如快递面单或手写模板）原样透传，避免改动第三方原始载荷。
  const zplWire = raster ? buildOptimizedZpl(raster) : content
  const payload = bufferForWindowsRaw(zplWire)
  try {
    console.log(`[FlowCube RAW] ZPL ${payload.length} bytes (orig ${Buffer.byteLength(content, 'utf8')}) x${copies} → ${printerName}`)
  } catch { /* 忽略 */ }
  if (platform === 'win32') {
    await submitWindows(printerName, payload, copies, check)
    return
  }
  try {
    for (let i = 0; i < copies; i += 1) {
      await submitLp(printerName, payload, check)
    }
  } catch (err) {
    const msg = err && err.message ? String(err.message) : String(err)
    throw new Error(
      msg.trim() ||
        'CUPS lp 打印失败。请确认队列名正确、有权限执行 lp，且打印机接受 raw 作业。',
    )
  }
}
printZpl.supportsBatchCopies = os.platform() === 'win32'

module.exports = { printZpl }
