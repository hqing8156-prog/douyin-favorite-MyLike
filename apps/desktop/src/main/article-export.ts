/**
 * 抖音文字作品的正文（article markdown）里，换行写作字面量 `<br/>`，
 * `\*` 等 markdown 转义也原样保留在 caption 中。导出 PDF 前需要还原，
 * 否则页面上会直接显示标签文字。
 */
export function normaliseArticleCaption(caption: string): string {
  return (
    caption
      .replace(/\r\n?/g, '\n')
      // 图片 markdown 的目标 URL 可能被抖音用 `<br>` 折断，先去掉再断行，
      // 否则图片语法会被换行拆坏。
      .replace(/!\[[^\]]*\]\([^)]*\)/g, (markdown) => markdown.replace(/<br\s*\/?>/gi, ''))
      .replace(/<br\s*\/?>/gi, '\n')
  )
}

/** 去掉 `\*`、`\_` 这类 markdown 反斜杠转义。 */
export function unescapeArticleMarkdown(value: string): string {
  return value.replace(/\\([\\`*_{}\[\]()#+\-.!~|>])/g, '$1')
}
