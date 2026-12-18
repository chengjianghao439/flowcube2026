/**
 * usePdaScanner — 工业 PDA 扫码枪输入 Hook
 *
 * Android PDA：厂商广播由 PdaScanBridge 原生插件转发；键盘事件保留给浏览器预览和其他设备。
 * 两路输入共用去重窗口，不依赖任何输入框焦点。
 *
 * 稳定性优化：
 *  - onScan 通过 ref 调用，避免 useEffect 依赖变化导致反复注册/销毁事件监听
 *  - 高频扫码（每秒多次）不丢码，不重复注册
 */
import { useEffect, useLayoutEffect, useRef } from 'react'
import { Capacitor } from '@capacitor/core'
import { PdaScanBridge } from '@/lib/pdaScanBridge'

const SCAN_INTERVAL_MS = 50  // 扫码枪相邻字符最大间隔（毫秒）
const SCAN_FLUSH_MS = 200  // 无回车时收齐键盘串的等待时间
const MIN_SCAN_LENGTH  = 3   // 最短有效条码长度
const DUPLICATE_WINDOW_MS = 1000  // 同一条码在这段时间内的重复上报会被丢弃
const INTENTIONAL_REPEAT_MIN_MS = 300 // 偏离库位确认时，挡住硬件抖动但接受明确的第二次实扫

interface Options {
  onScan: (barcode: string) => void
  /** 是否激活监听（false 时暂停，用于处理中禁止重复扫码）*/
  enabled?: boolean
  /** 同步闸门：若返回 false 直接丢弃本次扫码且不污染防重去重窗口 */
  canAccept?: () => boolean
  /** 命中防重复窗口时触发（可选，用于页面自定义提示）；不传则静默丢弃 */
  onDuplicate?: (barcode: string) => void
  allowIntentionalRepeat?: boolean
  scanTarget?: string
  onStaleInput?: () => void
}

export function usePdaScanner({
  onScan, enabled = true, canAccept, onDuplicate, allowIntentionalRepeat = false, scanTarget, onStaleInput,
}: Options) {
  const bufferRef   = useRef<string>('')
  const lastTimeRef = useRef<number>(0)
  const crossedTarget = useRef(false)
  const nativeEcho = useRef('')
  const staleInputRef = useRef(onStaleInput)
  staleInputRef.current = onStaleInput
  useLayoutEffect(() => {
    // 即使切走又切回也丢弃这一整段。等到边界再清理，避免将尾部误当下一次扫码。
    if (bufferRef.current && !nativeEcho.current) crossedTarget.current = true
  }, [scanTarget])
  const timerRef    = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 防重复扫码：扫码枪硬件常见"回车键抖动/重复上报"，同一条码短时间内只处理一次；
  // 这个保护原本只有 task.tsx 自己实现，现在下沉到这里，所有走 usePdaScanner/PdaScanner 的
  // 页面（check.tsx、pack.tsx 等）默认就有，不用每个页面各自记一份 lastScanRef。
  const lastScanRef = useRef<{ barcode: string; time: number; source: 'keyboard' | 'native' } | null>(null)
  // ── 关键：渲染期同步更新 ref，避免 useEffect 延迟导致高速连扫误过闸门
  const onScanRef   = useRef(onScan)
  onScanRef.current = onScan
  const onDuplicateRef = useRef(onDuplicate)
  onDuplicateRef.current = onDuplicate
  const canAcceptRef = useRef(canAccept)
  canAcceptRef.current = canAccept

  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const allowIntentionalRepeatRef = useRef(allowIntentionalRepeat)
  allowIntentionalRepeatRef.current = allowIntentionalRepeat

  useEffect(() => {
    // portalled PDA dialog 标记同步生效，原生广播与延迟 flush 也必须受同一道闸门约束。
    function paused() {
      return !enabledRef.current
        || (canAcceptRef.current != null && !canAcceptRef.current())
        || document.querySelector('[data-pda-scan-paused="true"]') !== null
    }
    function acceptCode(raw: string, source: 'keyboard' | 'native') {
      if (paused()) return
      const code = raw.trim()
      if (code.length < MIN_SCAN_LENGTH) return

      const now = Date.now()
      if (lastScanRef.current?.barcode === code && now - lastScanRef.current.time < DUPLICATE_WINDOW_MS) {
        // 同一次硬件扫描可能同时走广播和键盘，跨来源重复不提示用户。
        if (lastScanRef.current.source !== source) return
        if (!allowIntentionalRepeatRef.current || now - lastScanRef.current.time < INTENTIONAL_REPEAT_MIN_MS) {
          onDuplicateRef.current?.(code)
          return
        }
      }
      lastScanRef.current = { barcode: code, time: now, source }
      onScanRef.current(code)
    }

    function clearBuffer(reportChange = false) {
      const stale = crossedTarget.current
      const paired = !!nativeEcho.current
      nativeEcho.current = ''
      crossedTarget.current = false
      bufferRef.current = ''
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = null
      if (stale && reportChange && !paused()) staleInputRef.current?.()
      return stale || paired
    }

    function flush() {
      const code = bufferRef.current
      if (!clearBuffer(true)) acceptCode(code, 'keyboard')
    }

    function appendCharacter(key: string) {
      bufferRef.current += key
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(flush, SCAN_FLUSH_MS)
    }

    let nativeListener: { remove: () => Promise<void> } | null = null
    let disposed = false
    if (Capacitor.isNativePlatform()) {
      void PdaScanBridge.addListener('scan', ({ barcode }) => {
        if (paused() || typeof barcode !== 'string') return
        // 双输出可在键盘串中间送来整码。保留已收前缀，吞掉同一扫描的剩余字符和回车。
        const code = barcode.trim()
        const prefix = bufferRef.current.trim()
        if (prefix && code.length >= MIN_SCAN_LENGTH && code.startsWith(prefix) &&
            (!nativeEcho.current || nativeEcho.current === code)) {
          bufferRef.current = prefix
          nativeEcho.current = code
          if (crossedTarget.current) return
        } else if (!crossedTarget.current && !nativeEcho.current) clearBuffer()
        acceptCode(code, 'native')
      }).then((listener) => {
        if (disposed) void listener.remove()
        else nativeListener = listener
      }).catch(() => {
        // 非厂商设备或桥接不可用时，保留原有键盘扫码路径。
      })
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return
      if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta') return

      // 人工数量、搜索与备注不属于扫码流；默认扫码仍不依赖输入焦点。
      const target = e.target instanceof Element ? e.target : null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) {
        clearBuffer()
        return
      }

      const now = Date.now()
      const gap = now - lastTimeRef.current
      lastTimeRef.current = now

      // 原生广播也可能先于首个按键。仅匹配本次忙碌窗口内的同码，不补交暂停期间的输入。
      const blocked = paused()
      const last = lastScanRef.current
      if (blocked && !bufferRef.current && last?.source === 'native' && e.key.length === 1 &&
          last.barcode.startsWith(e.key) && now >= last.time && now - last.time < SCAN_FLUSH_MS) {
        nativeEcho.current = last.barcode
      }
      const echo = nativeEcho.current
      if (echo && e.key === 'Enter') {
        e.preventDefault()
        clearBuffer(true)
        return
      }
      // 广播已触发异步处理时，键盘尾码仍须接收至结束，不能等解除禁用后被当作独立条码。
      if (echo && e.key.length === 1 && echo[bufferRef.current.length] === e.key) {
        appendCharacter(e.key)
        return
      }
      if (blocked) {
        clearBuffer()
        return
      }
      if (bufferRef.current && e.key !== 'Enter' && (gap > SCAN_INTERVAL_MS || echo === bufferRef.current)) {
        clearBuffer(true)
      }

      if (e.key === 'Enter') {
        // 没有完整扫码缓冲时，保留按钮/链接的原生 Enter 激活。
        if (bufferRef.current.length < MIN_SCAN_LENGTH) {
          if (crossedTarget.current) clearBuffer(true)
          return
        }
        e.preventDefault()
        flush()
        return
      }

      if (e.key.length === 1) appendCharacter(e.key)
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => {
      disposed = true
      if (nativeListener) void nativeListener.remove()
      document.removeEventListener('keydown', handleKeyDown)
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  // 只在 mount/unmount 注册一次，不依赖 enabled/onScan（均通过 ref 读取）
  }, [])
}
