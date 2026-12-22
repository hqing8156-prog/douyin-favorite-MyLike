import { Search, X } from 'lucide-react'
import type { ClipboardEvent } from 'react'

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
  // A single-line input drops pasted newlines; keep line-separated lists (e.g. many work IDs) as spaces.
  const pasteLines = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData('text')
    if (!/[\r\n]/.test(text)) return
    event.preventDefault()
    const input = event.currentTarget
    const start = input.selectionStart ?? value.length
    const end = input.selectionEnd ?? start
    const pasted = text.replace(/\s*[\r\n]+\s*/g, ' ').trim()
    if (!pasted) return
    const before = value.slice(0, start),
      after = value.slice(end)
    const prefix = before && !/[\s,，、;；]$/.test(before) ? ' ' : '',
      suffix = after && !/^[\s,，、;；]/.test(after) ? ' ' : ''
    const inserted = prefix + pasted + suffix
    change(before + inserted + after)
    const caret = before.length + inserted.length
    requestAnimationFrame(() => input.setSelectionRange(caret, caret))
  }
  return (
    <div className={`search-field${className ? ` ${className}` : ''}`}>
      <Search size={16} />
      <input
        aria-label={ariaLabel}
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(event) => change(event.target.value)}
        onPaste={pasteLines}
      />
      {value && (
        <button aria-label={clearLabel} onClick={() => change('')}>
          <X size={14} />
        </button>
      )}
    </div>
  )
}
