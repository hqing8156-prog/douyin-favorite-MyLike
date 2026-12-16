import { expect, it } from 'vitest'
import { matchesFavoriteFolderSearch } from '../../src/renderer/src/favorite-folder-search'

it('matches folder titles by pinyin initials', () => {
  expect(matchesFavoriteFolderSearch('健身', 'js')).toBe(true)
  expect(matchesFavoriteFolderSearch('默认收藏列表', 'mrsclb')).toBe(true)
  expect(matchesFavoriteFolderSearch('每日健身打卡', 'js')).toBe(true)
  expect(matchesFavoriteFolderSearch('每日健身打卡', 'MRSC')).toBe(false)
})

it('matches folder titles by full pinyin and mixed spellings', () => {
  expect(matchesFavoriteFolderSearch('健身', 'jianshen')).toBe(true)
  expect(matchesFavoriteFolderSearch('默认收藏列表', 'morenshoucangliebiao')).toBe(true)
  expect(matchesFavoriteFolderSearch('健身', 'jians')).toBe(true)
  expect(matchesFavoriteFolderSearch('旅行', 'lvxing')).toBe(true)
  expect(matchesFavoriteFolderSearch('健身', 'jianshenx')).toBe(false)
})

it('keeps literal title matching, including latin text and numbers', () => {
  expect(matchesFavoriteFolderSearch('健身 Vlog 2024', 'vlog')).toBe(true)
  expect(matchesFavoriteFolderSearch('健身 Vlog 2024', '2024')).toBe(true)
  expect(matchesFavoriteFolderSearch('健身', '')).toBe(true)
  expect(matchesFavoriteFolderSearch('健身', '   ')).toBe(true)
})

it('accepts any reading of a polyphonic character', () => {
  expect(matchesFavoriteFolderSearch('重庆', 'cq')).toBe(true)
  expect(matchesFavoriteFolderSearch('重庆', 'zq')).toBe(true)
  expect(matchesFavoriteFolderSearch('重庆', 'chongqing')).toBe(true)
  expect(matchesFavoriteFolderSearch('重庆', 'zhongqing')).toBe(true)
})

it('does not match unrelated initials', () => {
  expect(matchesFavoriteFolderSearch('健身', 'jsx')).toBe(false)
  expect(matchesFavoriteFolderSearch('健身', 'ab')).toBe(false)
})

it('matches uncommitted IME pinyin with syllable separators', () => {
  expect(matchesFavoriteFolderSearch('认知', 'rz')).toBe(true)
  expect(matchesFavoriteFolderSearch('认知', "r'z")).toBe(true)
  expect(matchesFavoriteFolderSearch('认知', 'r z')).toBe(true)
  expect(matchesFavoriteFolderSearch('认知', "ren'zhi")).toBe(true)
  expect(matchesFavoriteFolderSearch('认知', "x'y")).toBe(false)
})
