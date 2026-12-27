import { pinyin } from 'pinyin-pro'

/**
 * 名称排序键：中文转拼音、英文小写、数字补零对齐（自然序 1<2<10）、去空格。
 * 空标题返回空串，由调用方（SQL 里的 `(trim(title)='')` 前缀）排在最后。
 */
export function titleSortKey(title: string): string {
  return pinyin(title, { toneType: 'none', type: 'string' })
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/\d+/g, (digits) => digits.padStart(10, '0'))
}
