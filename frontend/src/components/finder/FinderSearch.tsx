import { Search, X } from 'lucide-react'
import type { Ref } from 'react'
import { Input } from '@/components/ui/input'

interface FinderSearchProps {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  autoFocus?: boolean
  inputRef?: Ref<HTMLInputElement>
}

export function FinderSearch({ value, onChange, placeholder = '搜索…', autoFocus, inputRef }: FinderSearchProps) {
  return (
    <div className="relative max-w-md flex-1">
      <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={inputRef}
        aria-label={placeholder}
        className="h-9 bg-background pl-9 pr-9 text-sm"
        placeholder={placeholder}
        value={value}
        onChange={e => onChange(e.target.value)}
        autoFocus={autoFocus}
      />
      {value && (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={() => onChange('')}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  )
}
