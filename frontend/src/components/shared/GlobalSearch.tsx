import { useState, useRef, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { Command } from 'cmdk'
import { Package, Factory, User, ShoppingCart, Truck, ArrowLeftRight, Undo2, Inbox, Receipt, Archive, Banknote, ShieldCheck, ListChecks, FileText, Search, ArrowRight, Loader2, X, Sun, Moon, Sparkles, AppWindow, SlidersHorizontal, Building2 } from 'lucide-react'
import { searchGlobalApi, type GlobalSearchItem } from '@/api/search'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { useThemeStore } from '@/store/themeStore'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { EmptyState } from './EmptyState'
import { IconButton } from './IconButton'

type SearchResult = GlobalSearchItem
const TYPE_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  product: Package, supplier: Factory, customer: User, purchase: ShoppingCart, sale: Truck,
  transfer: ArrowLeftRight, purchaseReturn: Undo2, saleReturn: Undo2,
  inbound: Inbox, expense: Receipt, disposal: Archive, refund: Banknote,
  creditOverride: ShieldCheck, stockcheck: ListChecks, invoice: FileText,
}
const TYPE_ORDER = ['product', 'supplier', 'customer', 'purchase', 'sale', 'transfer', 'purchaseReturn', 'saleReturn', 'inbound', 'expense', 'disposal', 'refund', 'creditOverride', 'stockcheck', 'invoice']
const resultValue = (result: SearchResult) => JSON.stringify([result.type, result.id, result.path])

export default function GlobalSearch() {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResult[]>([])
  const [selected, setSelected] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const requestId = useRef(0)
  const abort = useRef<AbortController | null>(null)
  const [focused, setFocused] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const navigate = useNavigate()
  const openTabs = useWorkspaceStore(s => s.tabs)
  const addTab = useWorkspaceStore(s => s.addTab)
  const { can } = usePermission()
  const canUseAssistant = can(PERMISSIONS.ASSISTANT_USE)
  const canViewCompany = can(PERMISSIONS.SETTINGS_VIEW)
  const resolvedTheme = useThemeStore(s => s.resolved)
  const setPreference = useThemeStore(s => s.setPreference)

  const openShortcutRoute = (path: string, title: string) => {
    const reg = buildWorkspaceTabRegistrationFromPath(path)
    if (addTab({ ...reg, title })) navigate(path)
    resetSearch()
  }
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
  const shortcutHint = isMac ? '⌘K' : 'Ctrl+K'

  const resetSearch = useCallback(() => {
    requestId.current += 1
    clearTimeout(timer.current)
    abort.current?.abort()
    setQuery(''); setResults([]); setSelected(''); setLoading(false); setError(''); setFocused(false)
  }, [])

  const dismissSearch = useCallback(() => {
    resetSearch()
    const target = returnFocus.current
    returnFocus.current = null
    if (target?.isConnected) target.focus({ preventScroll: true })
    else inputRef.current?.blur()
  }, [resetSearch])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        const active = document.activeElement
        if (e.altKey || e.repeat || active?.closest('[role="dialog"],[role="alertdialog"],[aria-modal="true"]')) return
        if (active instanceof HTMLElement && active !== document.body && !rootRef.current?.contains(active)) {
          returnFocus.current = active
        }
        e.preventDefault()
        inputRef.current?.focus()
        setFocused(true)
      }
      // 其他弹窗/表单的 Escape 不清空搜索，也不抢走其焦点。
      if (e.key === 'Escape' && rootRef.current?.contains(document.activeElement)) {
        dismissSearch()
      }
    }
    window.addEventListener('keydown', handler)
    return () => {
      window.removeEventListener('keydown', handler)
      clearTimeout(timer.current)
      requestId.current += 1
      abort.current?.abort()
    }
  }, [dismissSearch])

  const search = (q: string) => {
    setQuery(q); setSelected('')
    const currentRequest = ++requestId.current
    clearTimeout(timer.current)
    setResults([])
    abort.current?.abort()
    setError('')
    const keyword = q.trim()
    setLoading(Boolean(keyword))
    if (!keyword) return
    const controller = new AbortController()
    abort.current = controller
    timer.current = setTimeout(async () => {
      try {
        const page = await searchGlobalApi(keyword, { signal: controller.signal })
        if (currentRequest === requestId.current) setResults(page.items)
      } catch {
        if (currentRequest === requestId.current) setError('搜索失败，关键词已保留')
      } finally {
        if (currentRequest === requestId.current) setLoading(false)
      }
    }, 300)
  }
  const go = (result: SearchResult) => {
    navigate(result.path)
    resetSearch()
  }
  const hasQuery = query.trim().length > 0
  const showDropdown = focused
  const groups = TYPE_ORDER.map(type => ({ type, items: results.filter(result => result.type === type) })).filter(group => group.items.length)

  return <Command ref={rootRef} shouldFilter={false} vimBindings={false} loop value={selected} onValueChange={setSelected}
    label="全局搜索单据与资料" className="fc-global-search relative"
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) { returnFocus.current = null; setFocused(false) } }}>
    <Popover open={showDropdown} onOpenChange={setFocused}>
      <PopoverAnchor asChild>
        <div className="fc-global-search-input flex w-56 items-center gap-2 rounded-lg border bg-background px-3 py-1.5 transition-colors focus-within:ring-2 focus-within:ring-primary/30">
          <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <Command.Input asChild ref={inputRef} value={query} onValueChange={search}>
            <input aria-label="全局搜索单据与资料" aria-expanded={showDropdown}
              title="搜索单据与资料；商品支持编码、名称、条码、供应商型号、型号、颜色"
              autoComplete="off" onFocus={() => setFocused(true)} placeholder={`搜索… ${shortcutHint}`}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground" />
          </Command.Input>
          {loading ? <Loader2 aria-label="正在搜索" className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" />
            : query && <IconButton label="清空全局搜索" icon={X} className="size-5 shrink-0" onClick={() => { search(''); inputRef.current?.focus() }} />}
        </div>
      </PopoverAnchor>
      <PopoverContent align="end" sideOffset={8} role="presentation" aria-labelledby={undefined} data-search-results
        className="fc-global-search-results w-[560px] max-w-[calc(100vw-2rem)] overflow-hidden"
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}
        onInteractOutside={event => { if (rootRef.current?.contains(event.target as Node)) event.preventDefault() }}
        onEscapeKeyDown={event => { event.preventDefault(); event.stopPropagation(); dismissSearch() }}>
        <Command.List className="fc-global-search-list max-h-[min(420px,calc(var(--radix-popover-content-available-height)-40px))] overflow-y-auto overscroll-contain" label="搜索结果" aria-busy={loading}>
          {!hasQuery ? (
            <>
              {openTabs.length > 0 && (
                <Command.Group heading={<><AppWindow aria-hidden="true" className="size-3.5" />已打开页面</>}>
                  {openTabs.slice(0, 8).map(tab => (
                    <Command.Item
                      key={`tab:${tab.key}`}
                      value={`tab:${tab.key}`}
                      onSelect={() => { navigate(tab.path); resetSearch() }}
                      onMouseDown={event => event.preventDefault()}
                      className="fc-global-search-result flex cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 text-left outline-none"
                    >
                      <span className="break-words text-sm font-medium">{tab.title}</span>
                      <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              <Command.Group heading={<><Sparkles aria-hidden="true" className="size-3.5" />快捷操作</>}>
                <Command.Item
                  value="action:toggle-theme"
                  onSelect={() => { setPreference(resolvedTheme === 'dark' ? 'light' : 'dark'); resetSearch() }}
                  onMouseDown={event => event.preventDefault()}
                  className="fc-global-search-result flex cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 text-left outline-none"
                >
                  <span className="inline-flex items-center gap-2 text-sm font-medium">
                    {resolvedTheme === 'dark'
                      ? <Sun aria-hidden="true" className="size-3.5 text-warning-ink" />
                      : <Moon aria-hidden="true" className="size-3.5 text-primary" />}
                    {resolvedTheme === 'dark' ? '切换为浅色主题' : '切换为暗色主题'}
                  </span>
                  <span className="text-xs text-muted-foreground">外观</span>
                </Command.Item>
                {canUseAssistant && (
                  <Command.Item
                    value="action:open-assistant"
                    onSelect={() => openShortcutRoute('/assistant', '小满')}
                    onMouseDown={event => event.preventDefault()}
                    className="fc-global-search-result flex cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 text-left outline-none"
                  >
                    <span className="inline-flex items-center gap-2 text-sm font-medium">
                      <Sparkles aria-hidden="true" className="size-3.5 text-primary" />
                      打开小满业务助手
                    </span>
                    <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  </Command.Item>
                )}
                <Command.Item
                  value="action:open-settings"
                  onSelect={() => openShortcutRoute('/settings', '系统设置')}
                  onMouseDown={event => event.preventDefault()}
                  className="fc-global-search-result flex cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 text-left outline-none"
                >
                  <span className="inline-flex items-center gap-2 text-sm font-medium">
                    <SlidersHorizontal aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    打开系统设置
                  </span>
                  <span className="text-xs text-muted-foreground">偏好</span>
                </Command.Item>
                {canViewCompany && (
                  <Command.Item
                    value="action:open-company-info"
                    onSelect={() => openShortcutRoute('/settings/company', '公司信息')}
                    onMouseDown={event => event.preventDefault()}
                    className="fc-global-search-result flex cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 text-left outline-none"
                  >
                    <span className="inline-flex items-center gap-2 text-sm font-medium">
                      <Building2 aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      打开公司信息
                    </span>
                    <span className="text-xs text-muted-foreground">企业</span>
                  </Command.Item>
                )}
              </Command.Group>
            </>
          ) : (
            <>
              {loading && <div role="status" className="px-5 py-8 text-center text-sm text-muted-foreground">正在搜索全部历史记录…</div>}
              {error && <>
                <p role="alert" className="px-3 py-2 text-sm text-destructive-ink">{error}</p>
                <Command.Item value="retry" onSelect={() => search(query)} onMouseDown={event => event.preventDefault()}
                  className="fc-global-search-result flex cursor-pointer items-center justify-between rounded-md px-3 py-2 text-sm outline-none">
                  重新搜索<span className="text-xs text-muted-foreground">回车重试</span>
                </Command.Item>
              </>}
              {!loading && !error && !results.length && <EmptyState variant="no-result" compact title={`未找到「${query}」相关内容`} description="" />}
              {groups.map(({ type, items }) => {
                const Icon = TYPE_ICON[type] || FileText
                return <Command.Group key={type} heading={<><Icon aria-hidden="true" className="size-3.5" />{items[0].typeLabel}</>}>
                  {items.map(result => <Command.Item key={resultValue(result)} value={resultValue(result)} onSelect={() => go(result)}
                    onMouseDown={event => event.preventDefault()} className="fc-global-search-result flex cursor-pointer items-start gap-3 rounded-md px-3 py-2.5 text-left outline-none">
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm font-medium leading-5">{result.title}</p>
                      {result.type === 'product' && query.trim() && result.searchMatch && <p className="break-words text-xs leading-5 text-muted-foreground">命中：{result.searchMatch}</p>}
                      {result.subtitle && result.subtitle !== result.title && <p className="break-words text-xs leading-5 text-muted-foreground">{result.subtitle}</p>}
                      {!!result.details?.length && <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-muted-foreground">
                        {result.details.map(detail => <span key={detail.label} className="min-w-0 max-w-full break-words leading-5">{detail.label}：{detail.value}</span>)}
                      </div>}
                    </div>
                    <ArrowRight aria-hidden="true" className="mt-1 size-3.5 shrink-0 text-muted-foreground" />
                  </Command.Item>)}
                </Command.Group>
              })}
            </>
          )}
        </Command.List>
        {(!hasQuery || !!groups.length) && <div className="fc-global-search-footer flex items-center justify-between border-t px-4 py-2 text-xs text-muted-foreground">
          <span>{hasQuery ? `${results.length} 项结果` : '输入关键词搜索单据、商品、客户与供应商'}</span><span aria-hidden="true">↑↓ 选择 · Enter 打开</span>
        </div>}
      </PopoverContent>
    </Popover>
  </Command>
}
