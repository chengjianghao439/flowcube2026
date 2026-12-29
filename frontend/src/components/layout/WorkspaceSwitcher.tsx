import { useState } from 'react'
import { Command } from 'cmdk'
import { ListFilter, Search } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

interface Props {
  tabs: { key: string; title: string; path: string }[]
  activeKey: string
  isDirty: (key: string) => boolean
  onSelect: (key: string, path: string) => void
}

export function WorkspaceSwitcher({ tabs, activeKey, isDirty, onSelect }: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  if (tabs.length < 2) return null
  const keyword = query.trim().toLowerCase()
  const matches = tabs.filter(tab => tab.title.toLowerCase().includes(keyword))
  const toggle = (next: boolean) => { setOpen(next); setQuery('') }
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <button type="button" aria-label="切换已打开页面" title="查找并切换已打开页面"
          className="flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs tabular-nums text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          <ListFilter aria-hidden="true" className="size-4" />{tabs.length}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label="切换已打开页面" className="w-80 max-w-[calc(100vw-2rem)] p-0">
        <Command shouldFilter={false} vimBindings={false} loop label="查找已打开页面">
          <div className="flex items-center gap-2 border-b px-3">
            <Search aria-hidden="true" className="size-4 text-muted-foreground" />
            <Command.Input aria-label="查找已打开页面" placeholder="输入页面名或单号" value={query}
              onValueChange={setQuery} className="h-10 min-w-0 flex-1 bg-transparent text-sm outline-none" />
            <span className="text-xs tabular-nums text-muted-foreground">{matches.length}/{tabs.length}</span>
          </div>
          <Command.List label="已打开页面" className="max-h-[min(340px,calc(var(--radix-popover-content-available-height)-56px))] overflow-y-auto overscroll-contain p-1">
            {!matches.length && <p role="status" className="py-5 text-center text-sm text-muted-foreground">没有匹配的页面，请换个关键词</p>}
            {matches.map(tab => (
              <Command.Item key={tab.key} value={tab.key} onMouseDown={event => event.preventDefault()}
                onSelect={() => { toggle(false); onSelect(tab.key, tab.path) }}
                className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-sm outline-none data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground">
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{tab.title}</span>
                {isDirty(tab.key) && <span className="shrink-0 text-xs text-warning-ink">未保存</span>}
                {tab.key === activeKey && <span className="shrink-0 text-xs text-muted-foreground">当前</span>}
              </Command.Item>
            ))}
          </Command.List>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
