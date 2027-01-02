//! `main/article-export.ts` (+ the PDF HTML assembly split out of `index.ts`).
//!
//! Only the pure text/HTML preparation lives here; the actual PDF printing is
//! behind [`crate::traits::PdfPrinter`], implemented by `src-tauri` in S5.

use regex::Regex;
use std::sync::OnceLock;

fn br_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)<br\s*/?>").expect("valid regex"))
}

fn image_markdown_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"!\[[^\]]*\]\([^)]*\)").expect("valid regex"))
}

fn escape_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\\([\\`*_{}\[\]()#+\-.!~|>])").expect("valid regex"))
}

/// Douyin article captions write line breaks as literal `<br/>` and keep
/// markdown escapes (`\*`) verbatim; both are restored before PDF export.
pub fn normalise_article_caption(caption: &str) -> String {
    let unified = caption.replace("\r\n", "\n").replace('\r', "\n");
    // Image markdown targets may be broken by `<br>`; remove those first so the
    // image syntax is not split by the newline substitution.
    let without_image_breaks = image_markdown_regex()
        .replace_all(&unified, |caps: &regex::Captures| {
            br_regex().replace_all(&caps[0], "").to_string()
        });
    br_regex()
        .replace_all(&without_image_breaks, "\n")
        .to_string()
}

/// Removes markdown backslash escapes (`\*`, `\_`, …) from visible text.
pub fn unescape_article_markdown(value: &str) -> String {
    escape_regex().replace_all(value, "$1").to_string()
}

fn html_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

/// Assembles the printable A4 HTML for a text work. `printBackground` and the
/// 0.7in / 0.63in margins match the Electron `printToPDF` options.
pub fn article_pdf_html(title: &str, author: &str, caption: &str) -> String {
    let body = unescape_article_markdown(&normalise_article_caption(caption));
    let paragraphs: String = body
        .split('\n')
        .map(|line| {
            if line.trim().is_empty() {
                "<p class=\"blank\"></p>".to_string()
            } else {
                format!("<p>{}</p>", html_escape(line))
            }
        })
        .collect();
    format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>{title}</title>\
<style>@page{{size:A4;margin:0.7in 0.63in}}body{{font-family:\"Microsoft YaHei\",sans-serif;font-size:12pt;line-height:1.7}}\
h1{{font-size:18pt;margin:0 0 4pt}} .author{{color:#666;margin:0 0 16pt}} .blank{{height:8pt}}</style></head>\
<body><h1>{title}</h1><p class=\"author\">{author}</p>{paragraphs}</body></html>",
        title = html_escape(title),
        author = html_escape(author),
        paragraphs = paragraphs
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turns_literal_br_tags_into_newlines() {
        assert_eq!(
            normalise_article_caption("第一段<br/>第二段<br />第三段<BR>第四段"),
            "第一段\n第二段\n第三段\n第四段"
        );
        assert_eq!(
            normalise_article_caption("正文一\r\n\r\n<br/>\r\n\r\n正文二"),
            "正文一\n\n\n\n\n正文二"
        );
    }

    #[test]
    fn keeps_br_inside_markdown_image_targets() {
        assert_eq!(
            normalise_article_caption("![](https://p3.douyinpic.com/a.jpeg<br/>?x-expires=1)"),
            "![](https://p3.douyinpic.com/a.jpeg?x-expires=1)"
        );
    }

    #[test]
    fn removes_markdown_backslash_escapes() {
        assert_eq!(
            unescape_article_markdown("商业利益\\*化的方式"),
            "商业利益*化的方式"
        );
        assert_eq!(unescape_article_markdown("a\\\\b \\_c\\_"), "a\\b _c_");
        assert_eq!(
            unescape_article_markdown("路径 C:\\Users"),
            "路径 C:\\Users"
        );
    }

    #[test]
    fn assembles_printable_html() {
        let html = article_pdf_html("标题", "作者", "第一段<br/>第二段");
        assert!(html.contains("<h1>标题</h1>"));
        assert!(html.contains("<p>第一段</p>"));
        assert!(html.contains("<p>第二段</p>"));
        assert!(html.contains("size:A4"));
        assert!(article_pdf_html("t", "a", "<script>").contains("&lt;script&gt;"));
    }
}
