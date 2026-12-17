import { Search, X } from 'lucide-react'

export function LibrarySearch({
  value,
  change,
  placeholder = '搜索标题、作者名字或作品 ID',
  ariaLabel = '搜索内容',
  clearLabel = '清空搜索',
  type = 'search',
  className
}: {
  value: string
  change: (value: string) => void
  placeholder?: string
  ariaLabel?: string
  clearLabel?: string
  type?: 'text' | 'search'
  className?: string
}) {
  return (
    <div className={`search-field${className ? ` ${className}` : ''}`}>
      <Search size={16} />
      <input
        aria-label={ariaLabel}
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(event) => change(event.target.value)}
      />
      {value && (
        <button aria-label={clearLabel} onClick={() => change('')}>
          <X size={14} />
        </button>
      )}
    </div>
  )
}
