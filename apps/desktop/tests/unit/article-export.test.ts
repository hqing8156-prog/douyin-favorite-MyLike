import { expect, it } from 'vitest'
import { normaliseArticleCaption, unescapeArticleMarkdown } from '../../src/main/article-export'

it('turns literal <br> tags in article captions into newlines', () => {
  expect(normaliseArticleCaption('第一段<br/>第二段<br />第三段<BR>第四段')).toBe(
    '第一段\n第二段\n第三段\n第四段'
  )
  expect(normaliseArticleCaption('正文一\r\n\r\n<br/>\r\n\r\n正文二')).toBe('正文一\n\n\n\n\n正文二')
})

it('keeps <br> inside markdown image targets from breaking the image syntax', () => {
  expect(normaliseArticleCaption('![](https://p3.douyinpic.com/a.jpeg<br/>?x-expires=1)')).toBe(
    '![](https://p3.douyinpic.com/a.jpeg?x-expires=1)'
  )
})

it('removes markdown backslash escapes from visible text', () => {
  expect(unescapeArticleMarkdown('商业利益\\*化的方式')).toBe('商业利益*化的方式')
  expect(unescapeArticleMarkdown('a\\\\b \\_c\\_')).toBe('a\\b _c_')
  expect(unescapeArticleMarkdown('路径 C:\\Users')).toBe('路径 C:\\Users')
})
