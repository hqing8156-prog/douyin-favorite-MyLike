// An EPUB's files: out of their zip, and its XHTML and CSS read into a plain tree. Of its own, not the browser's, so that a
// whole book can be read away from the page, in a worker.

import { decodeText } from './letterset.js';

const utf8 = new TextDecoder();

/** The words of a page: as it says itself that it is written, or, where it doesn't, as it turns out to be. */
function worded(b) {
  const said = /(?:encoding|charset)\s*=\s*["']?\s*([\w-]+)/i.exec(String.fromCharCode(...b.subarray(0, 700)));
  if (b[0] === 0xff || b[0] === 0xfe) return decodeText(b);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    if (said && !/utf-?8/i.test(said[1])) {
      try {
        return new TextDecoder(said[1]).decode(b);
      } catch {
        // (a name nobody knows)
      }
    }
    return decodeText(b);
  }
}

/** The files in a zip: { names, read(name) → bytes, text(name) }. */
export function unzip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip');
  const files = new Map();
  let at = v.getUint32(end + 16, true);
  for (let i = v.getUint16(end + 10, true); i > 0 && at + 46 <= bytes.length && v.getUint32(at, true) === 0x02014b50; i--) {
    const [n, x, c] = [v.getUint16(at + 28, true), v.getUint16(at + 30, true), v.getUint16(at + 32, true)];
    const name = utf8.decode(bytes.subarray(at + 46, at + 46 + n));
    files.set(name, { how: v.getUint16(at + 10, true), size: v.getUint32(at + 20, true), at: v.getUint32(at + 42, true) });
    at += 46 + n + x + c;
  }
  const lower = new Map([...files.keys()].map((k) => [k.toLowerCase(), k]));
  const read = async (name) => {
    const f = files.get(name) || files.get(lower.get(name.toLowerCase()));
    if (!f) return null;
    const from = f.at + 30 + v.getUint16(f.at + 26, true) + v.getUint16(f.at + 28, true);
    const raw = bytes.subarray(from, from + f.size);
    if (f.how === 0) return raw;
    if (f.how !== 8) throw new Error('packed in an unknown way');
    return new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  };
  return { names: [...files.keys()], size: (n) => (files.has(n) ? files.get(n).size : 0), read, text: async (n) => { const b = await read(n); return b && worded(b); } };
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', sbquo: '‚', bdquo: '„', hellip: '…', shy: '\u00ad', copy: '©', reg: '®', deg: '°', sect: '§', para: '¶', middot: '·', laquo: '«', raquo: '»', lsaquo: '‹', rsaquo: '›', dagger: '†', Dagger: '‡', bull: '•', times: '×', divide: '÷', plusmn: '±', frac12: '½', frac14: '¼', frac34: '¾', prime: '′', Prime: '″', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwnj: '', zwj: '', iexcl: '¡', iquest: '¿', cent: '¢', pound: '£', yen: '¥', euro: '€', trade: '™', szlig: 'ß', AElig: 'Æ', aelig: 'æ', OElig: 'Œ', oelig: 'œ', Oslash: 'Ø', oslash: 'ø', Aring: 'Å', aring: 'å', Ccedil: 'Ç', ccedil: 'ç', ETH: 'Ð', eth: 'ð', THORN: 'Þ', thorn: 'þ', ordf: 'ª', ordm: 'º', micro: 'µ', not: '¬', acute: '´', cedil: '¸', uml: '¨', macr: '¯' };
const MARK = { grave: '\u0300', acute: '\u0301', circ: '\u0302', tilde: '\u0303', uml: '\u0308' };
const GREEK = 'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho _ Sigma Tau Upsilon Phi Chi Psi Omega'.split(' ');
export function plain(s) {
  return s.indexOf('&') < 0
    ? s
    : s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) => {
        if (e[0] === '#') {
          const c = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : +e.slice(1);
          return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : '';
        }
        if (NAMED[e] !== undefined) return NAMED[e];
        const a = e.match(/^([A-Za-z])(grave|acute|circ|tilde|uml)$/);
        if (a) return (a[1] + MARK[a[2]]).normalize('NFC');
        const g = GREEK.findIndex((x) => x.toLowerCase() === e.toLowerCase());
        if (g >= 0) return String.fromCharCode((e[0] === e[0].toUpperCase() ? 0x391 : 0x3b1) + g);
        return e === 'sigmaf' ? 'ς' : m;
      });
}

const VOID = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const RAW = new Set(['script', 'style']);

/** What some files have between their letters, and no typeface has: control signs (tabs and line ends stay). */
export const NO_LETTER = /[\x00-\x08\x0b\x0e-\x1f\x7f]/g;

/** XML or HTML as a tree: { tag, a (attributes), kids, up }, text as { t }. Tags without their prefix, in small letters. */
export function parse(src) {
  src = src.replace(NO_LETTER, '').normalize('NFC');
  const root = { tag: '#', a: {}, kids: [], up: null };
  let at = root;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0 || lt > i) {
      const t = src.slice(i, lt < 0 ? n : lt);
      if (t) at.kids.push({ t: plain(t), up: at });
      if (lt < 0) break;
    }
    if (src.startsWith('<!--', lt)) {
      const e = src.indexOf('-->', lt + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const e = src.indexOf(']]>', lt);
      at.kids.push({ t: src.slice(lt + 9, e < 0 ? n : e), up: at });
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (src[lt + 1] === '!' || src[lt + 1] === '?') {
      // (a doctype may have a part in brackets)
      let e = src.indexOf('>', lt);
      const b = src.indexOf('[', lt);
      if (src[lt + 1] === '!' && b > 0 && b < e) e = src.indexOf(']>', b) + 1;
      i = e < 1 ? n : e + 1;
      continue;
    }
    // to the end of the tag, over quoted '>'s
    let e = lt + 1;
    let q = '';
    for (; e < n; e++) {
      const c = src[e];
      if (q) {
        if (c === q) q = '';
      } else if (c === '"' || c === "'") q = c;
      else if (c === '>') break;
    }
    const s = src.slice(lt + 1, e);
    i = e + 1;
    if (s[0] === '/') {
      const tag = s.slice(1).trim().toLowerCase().replace(/^.*:/, '');
      let up = at;
      while (up && up.tag !== tag) up = up.up;
      if (up && up.up) at = up.up;
      continue;
    }
    const m = s.match(/^([^\s/>]+)/);
    if (!m) continue;
    const tag = m[1].toLowerCase().replace(/^.*:/, '');
    const a = {};
    for (const x of s.slice(m[1].length).matchAll(/([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) a[x[1].toLowerCase()] = plain(x[2] ?? x[3] ?? x[4] ?? '');
    const node = { tag, a, kids: [], up: at };
    // (HTML leaves some ends out)
    if ((tag === 'p' || tag === 'li') && at.tag === tag) {
      at = at.up;
      node.up = at;
    }
    at.kids.push(node);
    const closed = /\/$/.test(s);
    if (closed || VOID.has(tag)) continue;
    if (RAW.has(tag)) {
      const z = src.toLowerCase().indexOf('</' + tag, i);
      node.kids.push({ t: src.slice(i, z < 0 ? n : z), up: node });
      i = z < 0 ? n : src.indexOf('>', z) + 1;
      continue;
    }
    at = node;
  }
  return root;
}

export function* walk(node) {
  for (const k of node.kids || []) {
    if (k.tag) {
      yield k;
      yield* walk(k);
    }
  }
}
export const all = (node, tag) => [...walk(node)].filter((k) => k.tag === tag);
export const one = (node, tag) => {
  for (const k of walk(node)) if (k.tag === tag) return k;
  return null;
};
export function textOf(node) {
  if (node.t !== undefined) return node.t;
  let s = '';
  for (const k of node.kids) s += k.tag === 'br' ? ' ' : textOf(k);
  return s;
}

const WANT = /^(font-style|font-weight|font-variant|font-variant-caps|text-align|text-indent|margin|margin-left|margin-top|display|letter-spacing|vertical-align|text-transform|page-break-before|break-before|font-size)$/;
/** The rules of a style sheet that say something about how text is set: [{ parts: [{ tag, cls, id }], set, w }]. */
export function parseCss(src) {
  const out = [];
  const s = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@(?:import|charset|namespace)[^;]*;/g, '').replace(/@(?:font-face|page)[^{]*\{[^}]*\}/g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(s))) {
    const set = {};
    for (const d of m[2].split(';')) {
      const k = d.indexOf(':');
      if (k < 0) continue;
      const p = d.slice(0, k).trim().toLowerCase();
      if (WANT.test(p)) set[p] = d.slice(k + 1).replace('!important', '').trim().toLowerCase();
    }
    if (!Object.keys(set).length) continue;
    for (const sel of m[1].split(',')) {
      if (/[@:[+~*]/.test(sel)) continue;
      const parts = sel.trim().split(/[\s>]+/).filter(Boolean).map((x) => ({ tag: (x.match(/^[\w-]+/) || [''])[0].toLowerCase(), cls: [...x.matchAll(/\.([\w-]+)/g)].map((y) => y[1]), id: (x.match(/#([\w-]+)/) || [])[1] }));
      if (!parts.length) continue;
      out.push({ parts, set, w: parts.reduce((t, p) => t + (p.id ? 100 : 0) + p.cls.length * 10 + (p.tag ? 1 : 0), 0) });
    }
  }
  return out;
}

/** What the sheets say about one element (not what it has from those around it). */
export class Styles {
  constructor() {
    this.byKey = new Map();
    this.n = 0;
  }
  add(rules) {
    for (const r of rules) {
      const l = r.parts[r.parts.length - 1];
      const key = l.id ? '#' + l.id : l.cls.length ? '.' + l.cls[0] : l.tag;
      if (!this.byKey.has(key)) this.byKey.set(key, []);
      this.byKey.get(key).push({ ...r, n: this.n++ });
    }
  }
  of(node) {
    if (node.css) return node.css;
    const cls = node.cls || (node.cls = (node.a.class || '').split(/\s+/).filter(Boolean));
    const hits = [];
    const look = (key) => {
      for (const r of this.byKey.get(key) || []) if (fits(node, r.parts)) hits.push(r);
    };
    look(node.tag);
    for (const c of cls) look('.' + c);
    if (node.a.id) look('#' + node.a.id);
    hits.sort((a, b) => a.w - b.w || a.n - b.n);
    const css = Object.assign({}, ...hits.map((h) => h.set));
    if (node.a.style) for (const r of parseCss(`x{${node.a.style}}`)) Object.assign(css, r.set);
    if (node.a.align) css['text-align'] = node.a.align;
    return (node.css = css);
  }
}
function fits(node, parts) {
  const is = (n, p) => {
    if (p.tag && p.tag !== n.tag) return false;
    if (p.id && p.id !== n.a.id) return false;
    if (!p.cls.length) return true;
    const cls = n.cls || (n.cls = (n.a.class || '').split(/\s+/).filter(Boolean));
    return p.cls.every((c) => cls.includes(c));
  };
  if (!is(node, parts[parts.length - 1])) return false;
  let up = node.up;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (up && !(up.tag !== '#' && is(up, parts[i]))) up = up.up;
    if (!up) return false;
    up = up.up;
  }
  return true;
}
