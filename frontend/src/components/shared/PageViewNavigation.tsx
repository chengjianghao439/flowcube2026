import { Link } from 'react-router-dom'

interface PageViewNavigationProps {
  label: string
  activePath: string
  views: readonly { path: string; label: string; to?: string }[]
  onSelect?: (path: string) => void
  /** 为 true 时使用页内 button tab 原地切换，不触发路由跳转或新开工作区标签 */
  inPlace?: boolean
}

const tabClass = (active: boolean) =>
  `min-h-10 border-b-2 px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${active ? 'border-primary font-semibold text-foreground' : 'border-transparent font-normal text-muted-foreground hover:text-foreground'}`

export function PageViewNavigation({ label, activePath, views, onSelect, inPlace = false }: PageViewNavigationProps) {
  if (inPlace) {
    return (
      <nav aria-label={label} className="fc-underline-tabs mb-4" role="tablist">
        {views.map(view => {
          const active = activePath === view.path
          return (
            <button
              key={view.path}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onSelect?.(view.path)}
              className={tabClass(active)}
            >
              {view.label}
            </button>
          )
        })}
      </nav>
    )
  }
  return (
    <nav aria-label={label} className="fc-underline-tabs mb-4">
      {views.map(view => (
        <Link
          key={view.path}
          to={view.to ?? view.path}
          onClick={event => {
            if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) onSelect?.(view.path)
          }}
          aria-current={activePath === view.path ? 'page' : undefined}
          className={tabClass(activePath === view.path)}
        >{view.label}</Link>
      ))}
    </nav>
  )
}
