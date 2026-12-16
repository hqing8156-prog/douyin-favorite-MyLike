import { pinyin } from 'pinyin-pro'

const CJK = /[㐀-鿿]/

/**
 * Lowercased spellings for one character: the initial and the full pinyin for
 * every reading (polyphonic characters keep all readings), plus the `v`
 * spelling of `ü` so keyboards without `ü` still match.
 */
function readingOptions(character: string): string[] {
  if (!CJK.test(character)) return [character.toLowerCase()]
  const initials = pinyin(character, {
    toneType: 'none',
    pattern: 'first',
    type: 'array',
    multiple: true
  })
  const full = pinyin(character, { toneType: 'none', type: 'array', multiple: true })
  const options = new Set<string>()
  for (const reading of [...initials, ...full]) {
    const value = reading.toLowerCase()
    if (!value) continue
    options.add(value)
    if (value.includes('ü')) options.add(value.replaceAll('ü', 'v'))
  }
  return options.size ? [...options] : [character.toLowerCase()]
}

/**
 * Folder-title search shared by every folder picker. Matches the literal
 * title (case-insensitive), pinyin initials ("js" finds "健身") and full
 * pinyin ("jianshen" finds "健身"), mixing both across characters. A
 * polyphonic character accepts any of its readings, e.g. "z" or "c" for "重".
 */
export function matchesFavoriteFolderSearch(title: string, search: string): boolean {
  const query = search.trim().toLowerCase()
  if (!query) return true
  if (title.toLowerCase().includes(query)) return true
  // While an IME is still composing, the box can hold syllable separators
  // such as "r'z"; match on the letters themselves so results appear before
  // the candidate is committed.
  const compact = query.replace(/[^a-z0-9]/g, '')
  if (!compact) return false
  const options = [...title].map(readingOptions)
  const queryCharacters = [...compact]
  const failed = new Set<string>()
  const match = (index: number, position: number): boolean => {
    if (position >= queryCharacters.length) return true
    if (index >= options.length) return false
    const key = `${index}:${position}`
    if (failed.has(key)) return false
    for (const option of options[index]!) {
      const pieces = [...option]
      if (
        position + pieces.length <= queryCharacters.length &&
        pieces.every((piece, offset) => queryCharacters[position + offset] === piece) &&
        match(index + 1, position + pieces.length)
      )
        return true
    }
    failed.add(key)
    return false
  }
  for (let start = 0; start < options.length; start++) {
    if (match(start, 0)) return true
  }
  return false
}
