import { expect, it } from 'vitest'
import { titleSortKey } from '../../src/shared/title-sort-key'

const order = (titles: string[]) =>
  [...titles].sort((a, b) => {
    const ka = titleSortKey(a)
    const kb = titleSortKey(b)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })

it('中文按拼音、英文按字母、数字按自然序排序', () => {
  expect(order(['第10集', '第2集', '第1集', '健身教程', 'Zoo', 'an'])).toEqual([
    'an',
    '第1集',
    '第2集',
    '第10集',
    '健身教程',
    'Zoo'
  ])
})

it('英文不区分大小写', () => {
  expect(titleSortKey('Apple')).toBe(titleSortKey('apple'))
})

it('空标题返回空串', () => {
  expect(titleSortKey('')).toBe('')
})
