/**
 * SystemBrand — 系统品牌（极序 Flow）标识。
 *
 * 与 BrandLogo（公司 Logo）的分工：
 *  - SystemBrand / ERP 顶栏左上角：恒为极序品牌，不受公司 Logo 上传影响；
 *  - BrandLogo：打印单据模板等客户内场位，公司 Logo 优先，未上传回退极序文字/不渲染。
 *
 * 使用双翼 F 矢量独立图标（flow-icon.svg）与定制字标（flow-wordmark.svg），
 * 零接口请求、零 React Query——登录页未登录态也不发任何请求。
 */

import flowIcon from '@/assets/brand/flow-icon.svg'
import flowWordmark from '@/assets/brand/flow-wordmark.svg'
import { cn } from '@/lib/utils'

export default function SystemBrand(props: {
  /** 展示形态：icon 仅双翼图标（默认），wordmark 仅字标，lockup 图标+字标横版组合 */
  variant?: 'icon' | 'wordmark' | 'lockup'
  /** 图标色块盒样式（如 h-8 w-8 rounded-lg / h-14 w-14 rounded-2xl） */
  boxClassName?: string
  /** 图像样式；默认填满盒子 */
  iconClassName?: string
  /** 字标图像样式（如 h-5 / h-6） */
  wordmarkClassName?: string
  className?: string
  /** 不渲染图标盒——仅保留调用方自己的文字标识 */
  hideFallbackIcon?: boolean
}) {
  const {
    variant = 'icon',
    boxClassName,
    iconClassName,
    wordmarkClassName,
    className,
    hideFallbackIcon,
  } = props
  if (hideFallbackIcon) return null

  if (variant === 'wordmark') {
    return (
      <img
        src={flowWordmark}
        alt="极序 Flow"
        className={cn('h-5 w-auto shrink-0 object-contain select-none', wordmarkClassName, className)}
      />
    )
  }

  if (variant === 'lockup') {
    return (
      <span className={cn('inline-flex shrink-0 items-center gap-2 select-none', className)}>
        <span
          aria-hidden="true"
          className={cn('inline-flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-[7px]', boxClassName)}
        >
          <img src={flowIcon} alt="" aria-hidden="true" className={cn('size-full object-cover', iconClassName)} />
        </span>
        <img
          src={flowWordmark}
          alt="极序 Flow"
          className={cn('h-[18px] w-auto shrink-0 object-contain', wordmarkClassName)}
        />
      </span>
    )
  }

  return (
    <span
      role="img"
      aria-label="极序 Flow"
      className={cn('inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg', boxClassName, className)}
    >
      <img src={flowIcon} alt="" aria-hidden="true" className={cn('size-full object-cover', iconClassName)} />
    </span>
  )
}
