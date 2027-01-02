import { describe, expect, it } from 'vitest'
import { parseArticleMarkdown } from '../../src/renderer/src/article-markdown'

const imageUrl =
  'https://p9-sign.douyinpic.com/tos-cn-i-0813c000-ce/0IASrhAACVAhw9P8tQAAFEelsDbnCAfCf4Xqo~tplv-dy-long-article:0:0.jpeg?x-expires=1797246000&x-signature=s%2BK9vulTuLFJUDMafvnud5G3ACY%3D'

describe('article markdown', () => {
  it('renders the douyin article shape: standalone image, heading and paragraphs', () => {
    expect(
      parseArticleMarkdown(
        `![](${imageUrl})\n\n# 一 · 时代背景\n\n所有政权的长期统治，都离不开稳定的经济基础。\n`
      )
    ).toEqual([
      { type: 'image', src: imageUrl, alt: '' },
      { type: 'heading', level: 1, children: [{ type: 'text', text: '一 · 时代背景' }] },
      {
        type: 'paragraph',
        children: [{ type: 'text', text: '所有政权的长期统治，都离不开稳定的经济基础。' }]
      }
    ])
  })
  it('drops image addresses outside the douyin CDN allowlist', () => {
    expect(parseArticleMarkdown('![图](https://evil.example.com/a.jpg)')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: '图' }] }
    ])
    expect(parseArticleMarkdown('![](http://p9.douyinpic.com/a.jpg)')).toEqual([])
  })
  it('parses inline emphasis, code and safe links', () => {
    expect(parseArticleMarkdown('这是**重点**和*斜体*以及`代码`与[链接](https://example.com/a)')).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'text', text: '这是' },
          { type: 'strong', children: [{ type: 'text', text: '重点' }] },
          { type: 'text', text: '和' },
          { type: 'em', children: [{ type: 'text', text: '斜体' }] },
          { type: 'text', text: '以及' },
          { type: 'code', text: '代码' },
          { type: 'text', text: '与' },
          {
            type: 'link',
            href: 'https://example.com/a',
            children: [{ type: 'text', text: '链接' }]
          }
        ]
      }
    ])
  })
  it('keeps the label but not the target of non-https links', () => {
    expect(parseArticleMarkdown('[说明](ftp://example.com/a)')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: '说明' }] }
    ])
  })
  it('turns bare URLs in plain text into links', () => {
    expect(
      parseArticleMarkdown(
        '原文链接：\n\nhttps://cdn.jx3box.com/upload/post/2025/6/5/115555_7394854.pdf\n\n微博原文（https://mapp.api.weibo.cn/fx/50cbcb47c0a05aae501d8e8adebec9ef.html）'
      )
    ).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: '原文链接：' }] },
      {
        type: 'paragraph',
        children: [
          {
            type: 'link',
            href: 'https://cdn.jx3box.com/upload/post/2025/6/5/115555_7394854.pdf',
            children: [
              {
                type: 'text',
                text: 'https://cdn.jx3box.com/upload/post/2025/6/5/115555_7394854.pdf'
              }
            ]
          }
        ]
      },
      {
        type: 'paragraph',
        children: [
          { type: 'text', text: '微博原文（' },
          {
            type: 'link',
            href: 'https://mapp.api.weibo.cn/fx/50cbcb47c0a05aae501d8e8adebec9ef.html',
            children: [
              {
                type: 'text',
                text: 'https://mapp.api.weibo.cn/fx/50cbcb47c0a05aae501d8e8adebec9ef.html'
              }
            ]
          },
          { type: 'text', text: '）' }
        ]
      }
    ])
    expect(parseArticleMarkdown('**https://example.com/a**')).toEqual([
      {
        type: 'paragraph',
        children: [
          {
            type: 'strong',
            children: [
              {
                type: 'link',
                href: 'https://example.com/a',
                children: [{ type: 'text', text: 'https://example.com/a' }]
              }
            ]
          }
        ]
      }
    ])
  })
  it('accepts http links and still rejects other schemes', () => {
    expect(parseArticleMarkdown('[说明](http://example.com/a)')).toEqual([
      {
        type: 'paragraph',
        children: [
          {
            type: 'link',
            href: 'http://example.com/a',
            children: [{ type: 'text', text: '说明' }]
          }
        ]
      }
    ])
    expect(parseArticleMarkdown('javascript:alert(1)')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: 'javascript:alert(1)' }] }
    ])
  })
  it('groups lists, quotes, rules and fenced code', () => {
    expect(parseArticleMarkdown('- 甲\n- 乙\n\n1. 一\n2. 二\n\n> 引用\n\n---\n\n```\ncode\n```')).toEqual([
      {
        type: 'list',
        ordered: false,
        items: [[{ type: 'text', text: '甲' }], [{ type: 'text', text: '乙' }]]
      },
      {
        type: 'list',
        ordered: true,
        items: [[{ type: 'text', text: '一' }], [{ type: 'text', text: '二' }]]
      },
      { type: 'quote', children: [{ type: 'text', text: '引用' }] },
      { type: 'rule' },
      { type: 'code', text: 'code' }
    ])
  })
  it('keeps line breaks inside a paragraph and tolerates plain text without markup', () => {
    expect(parseArticleMarkdown('第一行\n第二行\n\n纯文本')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: '第一行\n第二行' }] },
      { type: 'paragraph', children: [{ type: 'text', text: '纯文本' }] }
    ])
  })
  it('turns douyin <br> tags into line breaks instead of literal text', () => {
    expect(parseArticleMarkdown('第一段<br/>第二段<br />第三段<BR>第四段<br>第五段')).toEqual([
      {
        type: 'paragraph',
        children: [{ type: 'text', text: '第一段\n第二段\n第三段\n第四段\n第五段' }]
      }
    ])
    expect(parseArticleMarkdown('标题<br/>正文一<br/><br/>正文二')).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: '标题\n正文一' }] },
      { type: 'paragraph', children: [{ type: 'text', text: '正文二' }] }
    ])
  })
  it('rejoins image URLs that douyin wrapped across lines or <br> tags', () => {
    const base =
      'https://p26-sign.douyinpic.com/tos-cn-i-0813c000-ce/o0lASrhAACVAhw9P8tQAAFEelsDbnCAfCf4Xqo~tplv-dy-long-article:0:0.jpeg?lk3s=138a59ce&x-expires=1797249600&x-signature=oPG5dG%2BaA204pRjSfI%2Fr65OyKbg%3D&from=327834062'
    expect(parseArticleMarkdown(`![](${base}\n&width=1206&height=1608)`)).toEqual([
      { type: 'image', src: `${base}&width=1206&height=1608`, alt: '' }
    ])
    expect(parseArticleMarkdown(`![](${base}<br/>width=1206 height=1608)`)).toEqual([
      { type: 'image', src: `${base}&width=1206&height=1608`, alt: '' }
    ])
    const wrapped = `${base.slice(0, 80)}\n${base.slice(80)}&width=1206&height=1608`
    expect(parseArticleMarkdown(`![](${wrapped})`)).toEqual([
      { type: 'image', src: `${base}&width=1206&height=1608`, alt: '' }
    ])
  })
})
