// Wikisource, in whichever language: searched, and a work with all its chapters made into an EPUB (its own maker of EPUBs may only
// be used from its own pages; what every wiki tells through its API anybody may read).
import { zip } from './zip.js';

const api = async (lang, q, signal) => {
  const u = new URL(`https://${lang}.wikisource.org/w/api.php`);
  u.search = new URLSearchParams({ format: 'json', formatversion: '2', origin: '*', ...q });
  const r = await fetch(u, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!r.ok) throw Object.assign(new Error(`${r.status}`), { status: r.status });
  return r.json();
};

const SCRIPTS = [[/[\u0590-\u05ff]/, ['he']], [/[\u0600-\u06ff]/, ['ar', 'fa']], [/[\u0370-\u03ff\u1f00-\u1fff]/, ['el']], [/[\u0400-\u04ff]/, ['ru', 'uk']], [/[\u3040-\u30ff]/, ['ja']], [/[\u4e00-\u9fff]/, ['zh', 'ja']], [/[\u0900-\u097f]/, ['sa', 'hi']]];
/** In which of them to look: by the letters, or in yours and the largest. */
function wikis(words, lang) {
  if (lang) return [lang === 'grc' ? 'el' : lang];
  const by = SCRIPTS.find(([re]) => re.test(words));
  if (by) return by[1];
  const own = (navigator.languages || [navigator.language || 'en']).map((l) => l.slice(0, 2));
  return [...new Set([...own, 'en', 'de', 'fr', 'la'])].slice(0, 5);
}

/** { total, rows } */
export async function wikiSearch({ words, lang, many = 12, signal }) {
  if (!words.trim()) return { total: 0, rows: [] };
  const all = await Promise.allSettled(wikis(words, lang).map(async (l) => {
    const d = await api(l, { action: 'query', list: 'search', srsearch: words.split(/\s+/).filter(Boolean).map((w) => `intitle:${w.replace(/["\\]/g, '')}`).join(' '), srnamespace: '0', srlimit: String(many), srprop: 'size' }, signal);
    return (d.query?.search || []).map((x) => ({ l, title: x.title }));
  }));
  if (all.every((x) => x.status === 'rejected')) throw all[0].reason;
  const rows = [];
  const seen = new Set();
  for (const { l, title } of all.flatMap((x) => x.value || [])) {
    // (a chapter stands for its book)
    const root = title.split('/')[0].trim();
    if (seen.has(l + root)) continue;
    seen.add(l + root);
    rows.push({ lib: 'wikisource', title: root, author: '', lang: l, key: `${l}:${root}`, more: '' });
  }
  const flat = (s) => s.toLowerCase();
  rows.sort((a, b) => (flat(b.title) === flat(words)) - (flat(a.title) === flat(words)) || a.title.length - b.title.length);
  return { total: rows.length, rows };
}

const X = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const GONE = '.ws-noexport, .noprint, .mw-editsection, .mw-empty-elt, #headertemplate, .headertemplate, #ws-data, .ws-data, .navigation-not-searchable, .navbox, .toc, #toc, .ambox, .metadata, .licenseContainer, .license, .mw-indicators, .pagenum, .ws-pagenum, .noexport, style, script, link, meta, audio, video, input, .sisterproject, .catlinks, .printfooter, .hatnote, .wst-header, .wst-header-structure, .headerContainer, .edition-info, #navigationHeader, .thumbcaption .magnify, .searchaux';

/** One page of it, cleaned: { html (XHTML), title, author, links (to its chapters, in their order) } */
async function page(lang, name, signal) {
  const d = await api(lang, { action: 'parse', page: name, prop: 'text', redirects: '1', disableeditsection: '1', disablelimitreport: '1', disabletoc: '1' }, signal);
  if (!d.parse) throw Object.assign(new Error(d.error?.info || '404'), { status: 404 });
  const doc = new DOMParser().parseFromString(d.parse.text, 'text/html');
  const own = d.parse.title;
  const data = (k) => doc.querySelector(`#ws-${k}, .ws-${k}, #header_${k}_text`)?.textContent.trim() || '';
  const [title, author] = [data('title'), data('author')];
  const links = [...doc.querySelectorAll('a[href]')].filter((a) => !a.closest('.navbox, .noprint .mw-redirect')).map((a) => {
    const m = a.getAttribute('href').match(/^\/wiki\/([^#?]+)/);
    return m ? decodeURIComponent(m[1]).replace(/_/g, ' ') : '';
  }).filter((t) => t.startsWith(own.split('/')[0] + '/') && t !== own);
  for (const el of doc.querySelectorAll(GONE)) el.remove();
  // (numbers of the pages it was printed on, empty anchors)
  for (const a of doc.querySelectorAll('a')) {
    if (/^#cite/.test(a.getAttribute('href') || '')) continue;
    a.replaceWith(...a.childNodes);
  }
  for (const i of doc.querySelectorAll('img')) i.remove();
  for (const el of doc.body.querySelectorAll('*')) for (const at of [...el.attributes]) if (!/^(?:id|class|href|dir|lang|colspan|rowspan)$/.test(at.name)) el.removeAttribute(at.name);
  const html = new XMLSerializer().serializeToString(doc.body).replace(/^<body[^>]*>|<\/body>$/g, '').replace(/ xmlns="[^"]*"/g, '');
  return { html, title, author, links: [...new Set(links)], long: doc.body.textContent.trim().length, name: own };
}

/** A work and its chapters → an EPUB (Blob). */
export async function wikiBook(row, { step = () => {}, signal } = {}) {
  const [lang, ...rest] = row.key.split(':');
  const root = rest.join(':');
  const front = await page(lang, root, signal);
  step(0.05);
  let names = front.links;
  if (!names.length) {
    // (no list of them on its first page: whatever lies under it)
    const d = await api(lang, { action: 'query', list: 'allpages', apprefix: `${front.name}/`, apnamespace: '0', aplimit: '300' }, signal);
    const n = (s) => (s.match(/\d+/g) || []).map((x) => x.padStart(5, '0')).join('.');
    names = (d.query?.allpages || []).map((x) => x.title).sort((a, b) => n(a).localeCompare(n(b)) || a.localeCompare(b, lang));
  }
  names = names.slice(0, 400);
  const parts = Array(names.length);
  let k = 0;
  let done = 0;
  const lane = async () => {
    while (k < names.length) {
      const i = k++;
      parts[i] = await page(lang, names[i], signal).catch((e) => {
        if (e.name === 'AbortError') throw e;
        return null;
      });
      step(0.05 + (0.9 * ++done) / names.length);
    }
  };
  await Promise.all([lane(), lane(), lane()]);
  // (a first page with nothing on it but the list of chapters is no page of the book)
  const chapters = [...(front.long > 1500 || !names.length ? [{ ...front, head: '' }] : []), ...parts.map((p, i) => p && { ...p, head: names[i].split('/').slice(1).join(' · ') }).filter((p) => p && p.long > 1)];
  if (!chapters.length) throw Object.assign(new Error('404'), { status: 404 });
  const file = (i) => `c${String(i).padStart(3, '0')}.xhtml`;
  const says = (p) => !!p.head && !new RegExp('<h[1-3][\\s>]').test(p.html.slice(0, 3000));
  const title = front.title || row.title;
  const author = front.author || (parts.find((p) => p && p.author) || {}).author || '';
  const files = [
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
    ['book.opf', `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">wikisource:${X(row.key)}</dc:identifier><dc:title>${X(title)}</dc:title>${author ? `<dc:creator>${X(author)}</dc:creator>` : ''}<dc:language>${lang}</dc:language><dc:source>https://${lang}.wikisource.org/wiki/${encodeURIComponent(front.name.replace(/ /g, '_'))}</dc:source><dc:publisher>Wikisource</dc:publisher></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${chapters.map((_, i) => `<item id="c${i}" href="${file(i)}" media-type="application/xhtml+xml"/>`).join('')}</manifest><spine>${chapters.map((_, i) => `<itemref idref="c${i}"/>`).join('')}</spine></package>`],
    ['nav.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${X(title)}</title></head><body><nav epub:type="toc"><ol>${chapters.map((p, i) => (p.head ? `<li><a href="${file(i)}">${X(p.head)}</a></li>` : '')).join('')}</ol></nav></body></html>`],
    ...chapters.map((p, i) => [file(i), `<html xmlns="http://www.w3.org/1999/xhtml" lang="${lang}"><head><title>${X(p.head || title)}</title></head><body>${says(p) ? `<h2>${X(p.head)}</h2>` : ''}${p.html}</body></html>`]),
  ];
  return zip(files.map(([name, s]) => ({ name, blob: new Blob([s]) })));
}
