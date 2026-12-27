import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import type { TableColumn } from '@/types'

const MIN_MANUAL_WIDTH = 80

export function isAction(key: string, title: string): boolean { return key === 'actions' || title === '操作' }

/** 列布局持久化及鼠标/键盘交互；不负责行数据呈现。 */
export function useTableColumns<T extends object>({columns, fluid, columnStorageKey, isSelectEnabled, fitData = [], allowReorder = true}: {columns: TableColumn<T>[]; fluid: boolean; columnStorageKey?: string; isSelectEnabled: boolean; fitData?: T[]; allowReorder?: boolean}) {
  const [columnOrder, setColumnOrder] = useState<string[]>([])
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({})
  const [widthUnit, setWidthUnit] = useState<'px' | 'percent'>(fluid ? 'percent' : 'px')
  const usesPercent = fluid && widthUnit === 'percent'
  const [draggingKey, setDraggingKey] = useState<string | null>(null)
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  const columnKeySignature = JSON.stringify(columns.map(col => String(col.key)))
  const currentKeys = useMemo<string[]>(() => JSON.parse(columnKeySignature), [columnKeySignature])
  // keepAlive 页面继续渲染时，使用本表挂载时的路径，避免写入当前其他页的列宽。
  const [pageKey] = useState(() => typeof window === 'undefined' ? 'root' : window.location.hash.split('?')[0].replace(/^#/, '') || 'root')
  const colgroupRef = useRef<HTMLTableColElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)

  const resolvedStorageKey = useMemo(() => {
    if (columnStorageKey) return `flowcube:table-columns:${columnStorageKey}`
    if (typeof window === 'undefined') return null
    const columnKeys = currentKeys.join('|')
    return `flowcube:table-columns:${pageKey}:${columnKeys}`
  }, [columnStorageKey, currentKeys, pageKey])

  useEffect(() => {
    if (!resolvedStorageKey || typeof window === 'undefined') return
    setWidthUnit(fluid ? 'percent' : 'px')
    try {
      const raw = window.localStorage.getItem(resolvedStorageKey)
      if (!raw) {
        setColumnOrder(currentKeys)
        setColumnWidths({})
        return
      }
      const saved = JSON.parse(raw)
      if (Array.isArray(saved)) {
        const merged = [
          ...saved.filter((key): key is string => typeof key === 'string' && currentKeys.includes(key)),
          ...currentKeys.filter(key => !saved.includes(key)),
        ]
        setColumnOrder([...new Set(merged)])
        setColumnWidths({})
        return
      }
      if (!saved || typeof saved !== 'object') {
        setColumnOrder(currentKeys)
        setColumnWidths({})
        return
      }
      const savedOrder = Array.isArray(saved.order) ? saved.order : []
      const merged = [
        ...savedOrder.filter((key: unknown): key is string => typeof key === 'string' && currentKeys.includes(key)),
        ...currentKeys.filter(key => !savedOrder.includes(key)),
      ]
      setColumnOrder([...new Set(merged)])
      const widths = saved.widths && typeof saved.widths === 'object'
        ? Object.fromEntries(
            Object.entries(saved.widths).filter(
              ([key, value]) => currentKeys.includes(key) && typeof value === 'number' && Number.isFinite(value) && value > 0,
            ),
          )
        : {}
      setColumnWidths(widths as Record<string, number>)
      if (saved.widthUnit === 'px') setWidthUnit('px')
    } catch {
      setColumnOrder(currentKeys)
      setColumnWidths({})
    }
  }, [currentKeys, resolvedStorageKey, fluid])

  const orderedColumns = useMemo(() => {
    if (!allowReorder || !columnOrder.length) return columns
    const byKey = new Map(columns.map(col => [String(col.key), col]))
    const merged = [
      ...columnOrder.map(key => byKey.get(key)).filter((col): col is TableColumn<T> => !!col),
      ...columns.filter(col => !columnOrder.includes(String(col.key))),
    ]
    return merged
  }, [columnOrder, columns, allowReorder])

  useEffect(() => () => resizeCleanupRef.current?.(), [currentKeys, resolvedStorageKey, fluid])

  const persistLayout = (nextOrder: string[], nextWidths: Record<string, number>, nextUnit = widthUnit) => {
    setColumnOrder(nextOrder)
    setColumnWidths(nextWidths)
    setWidthUnit(nextUnit)
    if (!resolvedStorageKey || typeof window === 'undefined') return
    try {
      window.localStorage.setItem(resolvedStorageKey, JSON.stringify({ order: nextOrder, widths: nextWidths, widthUnit: nextUnit }))
    } catch {
      // 存储被禁用或配额不足时，本次页面内仍可正常调整。
    }
  }

  const persistOrder = (next: string[]) => {
    persistLayout(next, columnWidths)
  }

  const moveColumn = (targetKey: string) => {
    if (!draggingKey || draggingKey === targetKey) return
    const next = [...(columnOrder.length ? columnOrder : columns.map(col => String(col.key)))]
    const fromIndex = next.indexOf(draggingKey)
    const toIndex = next.indexOf(targetKey)
    if (fromIndex < 0 || toIndex < 0) return
    next.splice(fromIndex, 1)
    next.splice(toIndex, 0, draggingKey)
    persistOrder(next)
    setDraggingKey(null)
  }

  const hasCustomWidths = Object.keys(columnWidths).length > 0
  const { pixelHints, defaultWeight } = useMemo(() => {
    // 已存比例只与同一份记忆中的权重混算，新列取其平均值。
    const hints = hasCustomWidths ? Object.values(columnWidths) : columns
      .map(col => Number.parseFloat(String(col.width)))
      .filter(width => Number.isFinite(width) && width > 0)
    const total = hints.reduce((sum, w) => sum + w, 0)
    const defaultWeight = hints.length ? total / hints.length : 100 / (columns.length || 1)
    // 优先识别单位。无单位时保留超过 100 的像素提示；窄表按旧版的均值和最大值判断，
    // 不能只看总和，销售等比例表的权重合计也可能超过 100。
    const hasPercent = columns.some(col => typeof col.width === 'string' && col.width.trim().endsWith('%'))
    const explicitPixels = columns.some(col => typeof col.width === 'string' && col.width.trim().endsWith('px'))
    const pixelHints = usesPercent && !hasCustomWidths && !hasPercent &&
      (explicitPixels || hints.some(width => width > 100 || (defaultWeight >= 60 && width >= 80)))
    return { pixelHints, defaultWeight }
  }, [columns, columnWidths, hasCustomWidths, usesPercent])

  const getColumnWidth = useCallback((col: TableColumn<T>) => {
    const key = String(col.key)
    const saved = columnWidths[key]
    if (typeof saved === 'number' && Number.isFinite(saved) && saved > 0) return saved
    const fallback = usesPercent && !pixelHints ? defaultWeight : (isAction(key, col.title) ? 180 : 160)
    // 新列沿用已存布局的单位，不混入当前页面可能不同量级的默认值。
    if (fluid && (!usesPercent || hasCustomWidths)) return fallback
    const parsed = Number.parseFloat(String(col.width))
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  }, [columnWidths, fluid, usesPercent, pixelHints, defaultWeight, hasCustomWidths])

  const tableWidth = orderedColumns.reduce((sum, col) => sum + getColumnWidth(col), isSelectEnabled ? 56 : 0)

  const percentLayout = useMemo(() => {
    const hints = orderedColumns.map(getColumnWidth)
    const floors = orderedColumns.map((col, index) => {
      if (typeof col.minWidth === 'number' && Number.isFinite(col.minWidth) && col.minWidth > 0) return col.minWidth
      if (isAction(String(col.key), col.title)) return 128
      // 普通列可声明较窄的像素参考值；操作列只接受显式 minWidth 覆盖。
      return pixelHints ? Math.min(96, hints[index]) : 96
    })
    // 只抬高不足下限的像素参考值，避免为单个窄列等比放大整表。
    const weights = pixelHints ? hints.map((w, i) => Math.max(w, floors[i])) : hints
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0)
    const selectionWidth = isSelectEnabled ? 56 : 0
    const widths: Record<string, string> = {}
    const validTotal = Number.isFinite(totalWeight) && totalWeight > 0
    let minimum = 0
    orderedColumns.forEach((col, index) => {
      const share = validTotal ? weights[index] / totalWeight : 1 / orderedColumns.length
      // 先用下限除以权重，二者相等时避免反除比例后向上取整多出 1px。
      const required = validTotal ? floors[index] / weights[index] * totalWeight : floors[index] / share
      minimum = Math.max(minimum, required)
      // fixed table 自动扣除固定勾选列后分配比例；col 不支持混合百分比/像素的 calc。
      widths[String(col.key)] = `${share * 100}%`
    })
    return { widths, minWidth: selectionWidth + Math.ceil(minimum) }
  }, [orderedColumns, getColumnWidth, isSelectEnabled, pixelHints])

  const getPercentColumnWidth = (col: TableColumn<T>) => percentLayout.widths[String(col.key)]

  const measureWidths = () => {
    const elements = Array.from(colgroupRef.current?.querySelectorAll('col') ?? []).slice(isSelectEnabled ? 1 : 0)
    return Object.fromEntries(orderedColumns.map((col, index) => [String(col.key), elements[index]?.getBoundingClientRect().width || getColumnWidth(col)]))
  }

  const roundWidth = (value: number) => Math.round(value * 100) / 100

  const resizeWidth = (width: number, delta: number, input: 'mouse' | 'keyboard') => {
    // 拖回起点保留实测小数。窄列向左调整时不能被手动下限反向放大。
    if (delta === 0 || (delta < 0 && width <= MIN_MANUAL_WIDTH)) return width
    const target = width + delta
    return Math.max(MIN_MANUAL_WIDTH, input === 'mouse' ? Math.round(target) : target)
  }

  // 所有分隔线都在相邻两列之间：向右拖优先压缩右侧相邻列（最右侧列可借其左侧分隔线直接调窄），
  // 向左拖在整表已贴合容器时把腾出的宽度交给右侧相邻列，避免 minWidth:100% 把其余列（尤其最右列）反拉变宽。
  const computeResizedWidths = (
    snapshot: Record<string, number>,
    key: string,
    rawDelta: number,
    input: 'mouse' | 'keyboard',
  ): Record<string, number> | null => {
    if (rawDelta === 0) return null
    const index = orderedColumns.findIndex(col => String(col.key) === key)
    if (index < 0) return null
    const leftWidth = snapshot[key]
    const nextCol = orderedColumns[index + 1]
    if (!nextCol) {
      const target = resizeWidth(leftWidth, rawDelta, input)
      return target === leftWidth ? null : { ...snapshot, [key]: target }
    }
    const nextKey = String(nextCol.key)
    const rightWidth = snapshot[nextKey]
    const isLastBoundary = index === orderedColumns.length - 2
    const totalBefore = Object.values(snapshot).reduce((sum, width) => sum + width, isSelectEnabled ? 56 : 0)
    const containerWidth = tableRef.current?.parentElement?.clientWidth || 0
    const overflowBefore = containerWidth > 0 ? Math.max(0, totalBefore - containerWidth) : 0

    if (rawDelta > 0) {
      const rightMin = Math.min(MIN_MANUAL_WIDTH, rightWidth)
      const rightSlack = Math.max(0, rightWidth - rightMin)
      const rawTargetLeft = Math.max(MIN_MANUAL_WIDTH, input === 'mouse' ? Math.round(leftWidth + rawDelta) : leftWidth + rawDelta)
      const desiredGrow = rawTargetLeft - leftWidth
      if (desiredGrow <= 0) return null

      if (isLastBoundary) {
        // 末分隔线向右拖直接调窄最右侧列，到达最小宽后停止，避免把最右侧列挤出可视区。
        const shrink = Math.min(desiredGrow, rightSlack)
        if (shrink <= 0) return null
        const nextLeft = roundWidth(leftWidth + shrink)
        const nextRight = Math.max(rightMin, roundWidth(rightWidth - shrink))
        if (nextLeft === leftWidth && nextRight === rightWidth) return null
        return { ...snapshot, [key]: nextLeft, [nextKey]: nextRight }
      }

      // 非末分隔线向右拖优先向右侧列借宽；右侧列到最小宽后仍允许继续放宽本列。
      const shrink = Math.min(desiredGrow, rightSlack)
      const nextRight = Math.max(rightMin, roundWidth(rightWidth - shrink))
      if (rawTargetLeft === leftWidth && nextRight === rightWidth) return null
      return { ...snapshot, [key]: rawTargetLeft, [nextKey]: nextRight }
    }

    // 向左拖动：缩小左侧列（不反向放大原本已小于下限的窄列）
    const leftMin = Math.min(MIN_MANUAL_WIDTH, leftWidth)
    if (leftWidth <= leftMin) return null
    const rawTargetLeft = Math.max(leftMin, input === 'mouse' ? Math.round(leftWidth + rawDelta) : leftWidth + rawDelta)
    const actualShrink = leftWidth - rawTargetLeft
    if (actualShrink <= 0) return null

    if (isLastBoundary) {
      // 末分隔线向左拖时把腾出的宽度还给最右侧列，保持最右侧列可双向调节且不回弹。
      const nextRight = roundWidth(rightWidth + actualShrink)
      return { ...snapshot, [key]: rawTargetLeft, [nextKey]: nextRight }
    }

    // 非末分隔线向左拖：若表格当前横向溢出，先收回溢出宽度；剩余部分交给右侧列以维持 100% 撑满。
    const tableShrink = containerWidth > 0 ? Math.min(actualShrink, overflowBefore) : actualShrink
    const giveToRight = actualShrink - tableShrink
    const nextRight = giveToRight > 0 ? roundWidth(rightWidth + giveToRight) : rightWidth
    return { ...snapshot, [key]: rawTargetLeft, [nextKey]: nextRight }
  }

  const savePixelWidths = (widths: Record<string, number>, keyboardStep?: { key: string; delta: number }) => {
    if (keyboardStep) {
      const next = computeResizedWidths(widths, keyboardStep.key, keyboardStep.delta, 'keyboard')
      if (!next) return
      widths = next
    }
    persistLayout(allowReorder && columnOrder.length ? columnOrder : currentKeys, widths, 'px')
  }

  const startResize = (event: ReactMouseEvent, col: TableColumn<T>) => {
    event.preventDefault()
    event.stopPropagation()
    if (event.button !== 0) return
    resizeCleanupRef.current?.()
    const table = tableRef.current
    if (!table) return
    const key = String(col.key)
    const snapshot = measureWidths()
    const colElements = Array.from(colgroupRef.current?.querySelectorAll('col') ?? []).slice(isSelectEnabled ? 1 : 0)
    const originalStyles = colElements.map(element => element.style.width)
    const originalWidth = table.style.width
    const originalMinWidth = table.style.minWidth
    const handle = event.currentTarget as HTMLButtonElement
    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    const startX = event.clientX
    let nextWidths: Record<string, number> = snapshot
    let frame: number | null = null
    let changed = false

    // 只在动画帧中更新 colgroup/table；不会随鼠标移动重新执行所有行的 render。
    // 拖动调窄时保持 minWidth=100%，始终撑满容器，避免右侧露出大片空白。
    const preview = () => {
      frame = null
      table.style.minWidth = '100%'
      table.style.width = `${Object.values(nextWidths).reduce((sum, width) => sum + width, isSelectEnabled ? 56 : 0)}px`
      colElements.forEach((element, index) => {
        const columnKey = String(orderedColumns[index].key)
        element.style.width = `${nextWidths[columnKey]}px`
      })
    }
    const updateTarget = (clientX: number) => {
      const computed = computeResizedWidths(snapshot, key, clientX - startX, 'mouse')
      if (computed) {
        nextWidths = computed
        changed = true
      } else {
        nextWidths = snapshot
        changed = false
      }
    }
    const cleanup = () => {
      if (frame !== null) window.cancelAnimationFrame(frame)
      window.removeEventListener('mousemove', handleMove)
      window.removeEventListener('mouseup', handleUp)
      window.removeEventListener('keydown', handleKey)
      window.removeEventListener('blur', cancel)
      table.style.width = originalWidth
      table.style.minWidth = originalMinWidth
      colElements.forEach((element, index) => { element.style.width = originalStyles[index] })
      delete handle.dataset.resizing
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      resizeCleanupRef.current = null
    }
    const cancel = () => cleanup()
    const handleKey = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') { keyEvent.preventDefault(); cancel() }
    }
    const handleMove = (moveEvent: MouseEvent) => {
      updateTarget(moveEvent.clientX)
      if (frame === null) frame = window.requestAnimationFrame(preview)
    }
    const handleUp = (upEvent: MouseEvent) => {
      updateTarget(upEvent.clientX)
      cleanup()
      if (changed) savePixelWidths(nextWidths)
    }
    resizeCleanupRef.current = cleanup
    handle.dataset.resizing = 'true'
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', handleMove)
    window.addEventListener('mouseup', handleUp)
    window.addEventListener('keydown', handleKey)
    window.addEventListener('blur', cancel)
  }

  const fitColumn = (col: TableColumn<T>) => {
    resizeCleanupRef.current?.()
    const index = orderedColumns.findIndex(item => item.key === col.key) + (isSelectEnabled ? 1 : 0)
    const snapshot = measureWidths()
    let width = MIN_MANUAL_WIDTH
    const textProbe = document.createElement('span')
    textProbe.style.position = 'absolute'
    textProbe.style.visibility = 'hidden'
    // 双击时才测量已加载内容；临时使用自然宽度，支持换行文字和表单控件。
    for (const row of Array.from(tableRef.current?.rows ?? [])) {
      // 分组表头的 DOM 下标不是叶列下标；合计行的 colspan 也会占据多个逻辑列。
      let offset = 0
      const cell = row.parentElement?.tagName === 'THEAD'
        ? Array.from(row.cells).find(cell => cell.dataset.columnKey === String(col.key))
        : Array.from(row.cells).find(cell => { const start = offset; offset += cell.colSpan; return start === index && cell.colSpan === 1 })
      if (!cell) continue
      const child = cell.firstElementChild as HTMLElement | null
      if (!child) {
        const text = cell.textContent
        if (!text?.trim()) continue
        // 纯文本继承原格的字体，临时探针不改变表格布局。
        textProbe.textContent = text
        cell.append(textProbe)
      }
      const content = child ?? textProbe
      const previous = content.style.cssText
      try {
        content.style.width = 'max-content'
        content.style.maxWidth = 'none'
        content.style.whiteSpace = 'nowrap'
        // scrollWidth 为整数，额外留 4px 避免小数像素和字体渲染造成刚好换行。
        width = Math.max(width, Math.max(content.scrollWidth, content.getBoundingClientRect().width) + 36)
      } finally {
        content.style.cssText = previous
        if (!child) textProbe.remove()
      }
    }
    // 虚拟行不在 DOM 中，基础文本仍从完整数据测量；复合控件沿用上面的实际 DOM 测量。
    if (fitData.length) {
      const context = document.createElement('canvas').getContext('2d')
      if (context) {
        context.font = tableRef.current ? window.getComputedStyle(tableRef.current).font || '14px sans-serif' : '14px sans-serif'
        for (const row of fitData) {
          const value = (row as Record<string, unknown>)[String(col.key)]
          if (typeof value === 'string' || typeof value === 'number') {
            for (const line of String(value).split('\n')) width = Math.max(width, context.measureText(line).width + 36)
          }
        }
      }
    }
    // 超长备注仍换行，避免一次适配生成数千像素的列；手动拖动不设此上限。
    savePixelWidths({ ...snapshot, [String(col.key)]: Math.min(800, Math.ceil(width)) })
  }

  return { orderedColumns, usesPercent, getColumnWidth, getPercentColumnWidth, percentMinWidth: percentLayout.minWidth, colgroupRef, tableRef, tableWidth, hasCustomWidths, setDraggingKey, draggingKey, moveColumn, startResize, fitColumn, resizeCleanupRef, measureWidths, savePixelWidths }
}
