'use strict'

const DEFAULT_WINDOW_WIDTH = 1280
const DEFAULT_WINDOW_HEIGHT = 800
const PREFERRED_MIN_WIDTH = 960
const PREFERRED_MIN_HEIGHT = 640
const WORKAREA_OVERFLOW_TOLERANCE_PX = 2
const ZERO_WORKAREA_INSET = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 })

function isValidRect(rect) {
  return Boolean(
    rect
    && Number.isFinite(rect.x)
    && Number.isFinite(rect.y)
    && Number.isFinite(rect.width)
    && Number.isFinite(rect.height)
    && rect.width > 0
    && rect.height > 0,
  )
}

/**
 * 窗口最小尺寸不得超过当前屏幕可用工作区（扣除任务栏/Dock），
 * 否则在 125%/150%/175% 缩放或小屏笔记本上，Windows 最大化也会被 WM_GETMINMAXINFO 顶到任务栏后面。
 */
function resolveMinimumWindowSize(workArea) {
  const hasWidth = workArea && Number.isFinite(workArea.width) && workArea.width > 0
  const hasHeight = workArea && Number.isFinite(workArea.height) && workArea.height > 0
  return {
    minWidth: hasWidth ? Math.min(PREFERRED_MIN_WIDTH, Math.floor(workArea.width)) : PREFERRED_MIN_WIDTH,
    minHeight: hasHeight ? Math.min(PREFERRED_MIN_HEIGHT, Math.floor(workArea.height)) : PREFERRED_MIN_HEIGHT,
  }
}

function getSafeWorkArea(screenApi, candidate) {
  if (!screenApi) return null
  try {
    if (candidate && typeof screenApi.getDisplayMatching === 'function') {
      const display = screenApi.getDisplayMatching(candidate)
      if (isValidRect(display?.workArea)) return display.workArea
    }
    if (typeof screenApi.getPrimaryDisplay === 'function') {
      const display = screenApi.getPrimaryDisplay()
      if (isValidRect(display?.workArea)) return display.workArea
    }
  } catch {
    return null
  }
  return null
}

/**
 * 读取/校验持久化窗口状态：无论是否已有历史坐标，均钳制到目标屏幕的 workArea 内，
 * 避免首次启动（1280×800）或换屏/缩放变更后窗口底部伸到 Windows 任务栏下方。
 */
function clampWindowState(parsed, screenApi) {
  const safeParsed = parsed && typeof parsed === 'object' ? parsed : {}
  const rawWidth = Number.isFinite(safeParsed.width) ? Math.round(safeParsed.width) : DEFAULT_WINDOW_WIDTH
  const rawHeight = Number.isFinite(safeParsed.height) ? Math.round(safeParsed.height) : DEFAULT_WINDOW_HEIGHT
  const isMaximized = safeParsed.isMaximized === true
  const hasCoords = Number.isFinite(safeParsed.x) && Number.isFinite(safeParsed.y)

  const candidate = hasCoords
    ? {
        x: Math.round(safeParsed.x),
        y: Math.round(safeParsed.y),
        width: Math.max(1, rawWidth),
        height: Math.max(1, rawHeight),
      }
    : null

  const workArea = getSafeWorkArea(screenApi, candidate)
  const { minWidth, minHeight } = resolveMinimumWindowSize(workArea)

  if (!workArea) {
    return {
      width: Math.max(minWidth, rawWidth),
      height: Math.max(minHeight, rawHeight),
      minWidth,
      minHeight,
      isMaximized,
    }
  }

  const width = Math.min(Math.max(minWidth, rawWidth), Math.floor(workArea.width))
  const height = Math.min(Math.max(minHeight, rawHeight), Math.floor(workArea.height))
  const maxX = workArea.x + Math.floor(workArea.width) - width
  const maxY = workArea.y + Math.floor(workArea.height) - height

  const x = hasCoords
    ? Math.max(workArea.x, Math.min(Math.round(safeParsed.x), maxX))
    : workArea.x + Math.floor((Math.floor(workArea.width) - width) / 2)
  const y = hasCoords
    ? Math.max(workArea.y, Math.min(Math.round(safeParsed.y), maxY))
    : workArea.y + Math.floor((Math.floor(workArea.height) - height) / 2)

  return { x, y, width, height, minWidth, minHeight, isMaximized }
}

/**
 * 计算窗口客户区（contentBounds）超出屏幕可用工作区（workArea，已扣除任务栏）的像素量。
 * 忽略 <= 2px 的分数 DPI 舍入误差；若单边溢出 >= 半屏则视作跨屏过渡态不误缩。
 */
function computeWorkAreaOverflow(contentBounds, workArea, tolerance = WORKAREA_OVERFLOW_TOLERANCE_PX) {
  if (!isValidRect(contentBounds) || !isValidRect(workArea)) {
    return { ...ZERO_WORKAREA_INSET }
  }
  const maxHorizontal = workArea.width / 2
  const maxVertical = workArea.height / 2

  const rawLeft = workArea.x - contentBounds.x
  const rawTop = workArea.y - contentBounds.y
  const rawRight = (contentBounds.x + contentBounds.width) - (workArea.x + workArea.width)
  const rawBottom = (contentBounds.y + contentBounds.height) - (workArea.y + workArea.height)

  return {
    top: rawTop > tolerance && rawTop < maxVertical ? Math.ceil(rawTop) : 0,
    right: rawRight > tolerance && rawRight < maxHorizontal ? Math.ceil(rawRight) : 0,
    bottom: rawBottom > tolerance && rawBottom < maxVertical ? Math.ceil(rawBottom) : 0,
    left: rawLeft > tolerance && rawLeft < maxHorizontal ? Math.ceil(rawLeft) : 0,
  }
}

function insetsEqual(a, b) {
  if (!a || !b) return false
  return a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.left === b.left
}

module.exports = {
  DEFAULT_WINDOW_WIDTH,
  DEFAULT_WINDOW_HEIGHT,
  PREFERRED_MIN_WIDTH,
  PREFERRED_MIN_HEIGHT,
  WORKAREA_OVERFLOW_TOLERANCE_PX,
  ZERO_WORKAREA_INSET,
  resolveMinimumWindowSize,
  clampWindowState,
  computeWorkAreaOverflow,
  insetsEqual,
}
