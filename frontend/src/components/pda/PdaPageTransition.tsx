/**
 * PdaPageTransition — PDA 全局页面进入/退出平滑过渡容器
 *
 * 特点：
 * 1. 前进（进入下级页面）右进左退，返回（退出到上级页面）左进右退，同级切换轻量淡入；
 * 2. 通过 getSnapshotBeforeUpdate 在 React 卸载旧页面前截取静态无交互视觉残影，
 *    旧页面组件树依然同步卸载（扫码监听、副作用、测试断言零延迟干扰）；
 * 3. 仅使用 GPU 合成属性（transform + opacity）且动画结束后不残留 transform / overflow，
 *    兼容旧版 Android PDA WebView（< Chromium 111）且不破坏内部 sticky/fixed 布局；
 * 4. 自动遵循 prefers-reduced-motion: reduce。
 */
import { Component, createRef, type ReactNode, type RefObject } from 'react'
import type { PdaTransitionDirection } from '@/lib/pdaTransition'

interface PdaPageTransitionProps {
  transitionKey: string
  direction: PdaTransitionDirection
  children: ReactNode
  scrollContainerRef?: RefObject<HTMLElement | null>
  resetScroll?: boolean
}

interface ExitSnapshot {
  ghostLayer: HTMLDivElement
  direction: Exclude<PdaTransitionDirection, 'none'>
}

const ENTER_CLASS: Record<PdaTransitionDirection, string> = {
  none: '',
  forward: 'pda-page-enter-forward',
  back: 'pda-page-enter-back',
  fade: 'pda-page-enter-fade',
}

const EXIT_CLASS: Record<Exclude<PdaTransitionDirection, 'none'>, string> = {
  forward: 'pda-page-exit-forward',
  back: 'pda-page-exit-back',
  fade: 'pda-page-exit-fade',
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function sanitizeGhostSubtree(root: HTMLElement) {
  root.removeAttribute('id')
  const nodes = root.querySelectorAll('[id], [data-pda-scan-paused], [role], [aria-live], [tabindex]')
  nodes.forEach(node => {
    node.removeAttribute('id')
    node.removeAttribute('data-pda-scan-paused')
    node.removeAttribute('role')
    node.removeAttribute('aria-live')
    node.setAttribute('tabindex', '-1')
  })
}

export default class PdaPageTransition extends Component<PdaPageTransitionProps> {
  private hostRef = createRef<HTMLDivElement>()
  private ghostHostRef = createRef<HTMLDivElement>()
  private stageRef = createRef<HTMLDivElement>()
  private exitTimer: number | null = null
  private transitionTimer: number | null = null

  private clearGhost() {
    if (this.exitTimer !== null) {
      window.clearTimeout(this.exitTimer)
      this.exitTimer = null
    }
    const ghostHost = this.ghostHostRef.current
    if (ghostHost) {
      ghostHost.replaceChildren()
    }
  }

  private clearTransitioningFlag() {
    if (this.transitionTimer !== null) {
      window.clearTimeout(this.transitionTimer)
      this.transitionTimer = null
    }
    this.hostRef.current?.classList.remove('pda-page-transitioning')
  }

  getSnapshotBeforeUpdate(prevProps: PdaPageTransitionProps): ExitSnapshot | null {
    if (prevProps.transitionKey === this.props.transitionKey) return null
    if (this.props.direction === 'none') return null
    if (prefersReducedMotion()) return null

    const stage = this.stageRef.current
    if (!stage || stage.clientHeight === 0) return null

    const scrollContainer =
      this.props.scrollContainerRef?.current ??
      this.hostRef.current?.closest('main') ??
      null
    const containerScrollable =
      !!scrollContainer && scrollContainer.scrollHeight > scrollContainer.clientHeight + 1
    const scrollTop = containerScrollable
      ? scrollContainer.scrollTop
      : typeof window !== 'undefined'
        ? window.scrollY
        : 0
    const visibleHeight = containerScrollable
      ? scrollContainer.clientHeight
      : typeof window !== 'undefined'
        ? window.innerHeight
        : stage.clientHeight

    const clone = stage.cloneNode(true) as HTMLElement
    clone.classList.remove('pda-page-enter-forward', 'pda-page-enter-back', 'pda-page-enter-fade')
    sanitizeGhostSubtree(clone)

    const ghostLayer = document.createElement('div')
    ghostLayer.className = `pda-page-exit-layer ${EXIT_CLASS[this.props.direction]}`
    ghostLayer.setAttribute('aria-hidden', 'true')
    ghostLayer.setAttribute('inert', '')
    if (visibleHeight > 0) {
      ghostLayer.style.height = `${visibleHeight}px`
    }
    if (scrollTop > 0) {
      clone.style.marginTop = `-${scrollTop}px`
    }
    ghostLayer.appendChild(clone)

    return { ghostLayer, direction: this.props.direction }
  }

  componentDidUpdate(
    prevProps: PdaPageTransitionProps,
    _prevState: unknown,
    snapshot: ExitSnapshot | null,
  ) {
    if (prevProps.transitionKey === this.props.transitionKey) return

    if (this.props.resetScroll) {
      const scrollContainer =
        this.props.scrollContainerRef?.current ??
        this.hostRef.current?.closest('main') ??
        null
      if (scrollContainer && typeof scrollContainer.scrollTop === 'number') {
        scrollContainer.scrollTop = 0
      }
      if (typeof window !== 'undefined' && window.scrollY > 0 && typeof window.scrollTo === 'function') {
        try {
          window.scrollTo(0, 0)
        } catch {
          // jsdom 未实现 scrollTo 时静默忽略
        }
      }
    }

    this.clearGhost()
    this.clearTransitioningFlag()

    if (this.props.direction !== 'none' && !prefersReducedMotion()) {
      const host = this.hostRef.current
      if (host) {
        host.classList.add('pda-page-transitioning')
        this.transitionTimer = window.setTimeout(() => {
          this.clearTransitioningFlag()
        }, 250)
      }
    }

    const ghostHost = this.ghostHostRef.current
    if (snapshot && ghostHost) {
      ghostHost.appendChild(snapshot.ghostLayer)
      const cleanup = () => {
        if (snapshot.ghostLayer.parentNode === ghostHost) {
          ghostHost.removeChild(snapshot.ghostLayer)
        }
      }
      snapshot.ghostLayer.addEventListener('animationend', cleanup, { once: true })
      this.exitTimer = window.setTimeout(() => {
        cleanup()
        this.exitTimer = null
      }, 220)
    }
  }

  componentWillUnmount() {
    this.clearGhost()
    this.clearTransitioningFlag()
  }

  render() {
    const { transitionKey, direction, children } = this.props
    const enterClass = ENTER_CLASS[direction]
    return (
      <div
        ref={this.hostRef}
        data-pda-transition={direction}
        className="pda-page-transition-host flex min-h-full flex-1 flex-col"
      >
        <div ref={this.ghostHostRef} aria-hidden="true" className="pointer-events-none" />
        <div
          key={transitionKey}
          ref={this.stageRef}
          className={`flex min-h-full flex-1 flex-col ${enterClass}`.trim()}
        >
          {children}
        </div>
      </div>
    )
  }
}
