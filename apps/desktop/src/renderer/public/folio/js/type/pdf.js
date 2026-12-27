// A PDF, written by hand: pages of type, rules, ornaments and pictures. Each face goes in with only the sorts that were
// used, and says what every sort stands for, so the book can be searched, marked and copied like any other.

const enc = new TextEncoder();
/** How many numbers were none so far (for the tests: there must be no such). */
export const lostNumbers = () => n2.lost || 0;
const n2 = (v) => {
  // (one number that is none would spoil all the rest of its page: better one thing out of place, and said aloud)
  if (!Number.isFinite(v)) {
    if (!n2.lost) console.error('pdf: a number is missing', new Error().stack);
    n2.lost = (n2.lost || 0) + 1;
    return '0';
  }
  const r = Math.round(v * 100) / 100;
  return String(Object.is(r, -0) ? 0 : r);
};
const hex4 = (v) => v.toString(16).padStart(4, '0');

async function deflate(bytes) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
}

/** A string as PDF keeps it: UTF-16 with its mark. */
function text(s) {
  let h = 'FEFF';
  for (let i = 0; i < s.length; i++) h += hex4(s.charCodeAt(i));
  return `<${h.toUpperCase()}>`;
}

/** A TrueType font with the outlines of only some of its glyphs (their numbers stay). */
function subset(ttf, keep) {
  const v = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
  const n = v.getUint16(4);
  const tab = {};
  for (let i = 0; i < n; i++) {
    const o = 12 + i * 16;
    tab[String.fromCharCode(ttf[o], ttf[o + 1], ttf[o + 2], ttf[o + 3])] = [v.getUint32(o + 8), v.getUint32(o + 12)];
  }
  const count = v.getUint16(tab.maxp[0] + 4);
  const long = v.getInt16(tab.head[0] + 50) === 1;
  const loc = (g) => (long ? v.getUint32(tab.loca[0] + g * 4) : v.getUint16(tab.loca[0] + g * 2) * 2);
  const last = Math.max(0, ...keep);
  const total = Math.min(count, last + 1);
  let size = 0;
  for (const g of keep) size += (loc(g + 1) - loc(g) + 3) & ~3;
  const glyf = new Uint8Array(size);
  const loca = new DataView(new ArrayBuffer((total + 1) * 4));
  let at = 0;
  for (let g = 0; g < total; g++) {
    loca.setUint32(g * 4, at);
    if (!keep.has(g)) continue;
    const a = loc(g);
    const b = loc(g + 1);
    glyf.set(ttf.subarray(tab.glyf[0] + a, tab.glyf[0] + b), at);
    at += (b - a + 3) & ~3;
  }
  loca.setUint32(total * 4, at);
  const cut = (t) => ttf.slice(tab[t][0], tab[t][0] + tab[t][1]);
  const head = cut('head');
  new DataView(head.buffer).setInt16(50, 1);
  const maxp = cut('maxp');
  new DataView(maxp.buffer).setUint16(4, total);
  // every width its own entry
  const hhea = cut('hhea');
  const hv = new DataView(hhea.buffer);
  const longs = hv.getUint16(34);
  const hmtx = new DataView(new ArrayBuffer(total * 4));
  for (let g = 0; g < total; g++) {
    if (g < longs) hmtx.setUint32(g * 4, v.getUint32(tab.hmtx[0] + g * 4));
    else {
      hmtx.setUint16(g * 4, v.getUint16(tab.hmtx[0] + (longs - 1) * 4));
      hmtx.setUint16(g * 4 + 2, v.getUint16(tab.hmtx[0] + longs * 4 + (g - longs) * 2));
    }
  }
  hv.setUint16(34, total);
  const parts = { glyf, head, hhea, hmtx: new Uint8Array(hmtx.buffer), loca: new Uint8Array(loca.buffer), maxp };
  const names = Object.keys(parts).sort();
  let where = 12 + names.length * 16;
  const out = new Uint8Array(where + names.reduce((s, t) => s + ((parts[t].length + 3) & ~3), 0));
  const ov = new DataView(out.buffer);
  ov.setUint32(0, 0x00010000);
  ov.setUint16(4, names.length);
  const e = Math.floor(Math.log2(names.length));
  ov.setUint16(6, 16 << e);
  ov.setUint16(8, e);
  ov.setUint16(10, names.length * 16 - (16 << e));
  names.forEach((t, i) => {
    const o = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[o + k] = t.charCodeAt(k);
    const p = parts[t];
    out.set(p, where);
    const padded = (p.length + 3) & ~3;
    let sum = 0;
    for (let k = 0; k < padded; k += 4) sum = (sum + ov.getUint32(where + k)) >>> 0;
    ov.setUint32(o + 4, sum);
    ov.setUint32(o + 8, where);
    ov.setUint32(o + 12, p.length);
    where += padded;
  });
  return out;
}

export class Pdf {
  constructor({ w, h, title = '', author = '', lang = '' }) {
    this.w = w;
    this.h = h;
    this.info = { title, author, lang };
    this.pages = [];
    this.faces = new Map(); // face → { id, used: Map(code → { g: its sort, says }), codes: Map(what a sort says → code) }
    this.down = new Map(); // … and those that are also set in columns
    this.images = new Map();
    this.outline = [];
    this.labels = []; // [{ from (page index), style: 'r'|'D', start }]
    // a book read from the right is set as any other, and everything printed on the other side: what stands at the left
    // goes to the right. Only a word keeps its own way within the room it takes (`box`: from where to where that is).
    this.mirror = false;
    this.box = null;
  }

  page() {
    const p = { ops: [], faces: new Set(), images: new Set(), alpha: false };
    this.pages.push(p);
    this.at = p;
    p.st = { font: '', scale: 100, ink: '0 0 0' };
    return p;
  }

  face(f) {
    let e = this.faces.get(f);
    if (!e) this.faces.set(f, (e = { id: 'F' + this.faces.size, used: new Map(), codes: new Map() }));
    this.at.faces.add(e);
    return e;
  }

  /** The number a sort goes by: its own, or, where it stands for another letter than before (a small capital that is a
   *  large one made smaller), one more. */
  code(e, face, g, says) {
    const key = g + ' ' + (says || '');
    let c = e.codes.get(key);
    if (c === undefined) {
      c = e.used.has(g) ? face.adv.length + (e.more = (e.more || 0) + 1) : g;
      e.codes.set(key, c);
      e.used.set(c, { g, says: says || '\u2060' }); // (nothing: a mark that copying passes over)
    }
    return c;
  }

  y(v) {
    return this.h - v;
  }

  /**
   * One run of sorts of one face and size, from (x, base) (points, down from the head of the page). g: the sorts, xs:
   * where each stands (points from x), t: what each says. scale: the type a hair wider or narrower. down: the line runs
   * down the page, its letters lying on their backs (xs from base then). up: vowel signs in it, how far above the line (em).
   */
  run(face, size, x, base, g, xs, t, scale = 1, down = false, up = null) {
    if (!g.length) return;
    if (this.mirror && !down) {
      const n = g.length - 1;
      const [a, b] = this.box || [x + xs[0], x + xs[n] + ((face.adv[g[n]] || 0) / face.upem) * size * scale];
      x += this.w - a - b;
    }
    const e = this.face(face);
    const { ops, st } = this.at;
    const font = `/${e.id} ${n2(size)} Tf`;
    if (st.font !== font) {
      ops.push(font);
      st.font = font;
    }
    // (a word that begins with a sign: something changes before it, or the sign is taken for the end of the word before)
    else if (up && up[0]) ops.push(`/${e.id} ${n2(size + 0.1)} Tf`, font);
    const sc = Math.round(scale * 1000) / 10;
    if (st.scale !== sc) {
      ops.push(`${sc} Tz`);
      st.scale = sc;
    }
    ops.push(down ? `0 -1 1 0 ${n2(x)} ${n2(this.y(base + xs[0]))} Tm` : `1 0 0 1 ${n2(x + xs[0])} ${n2(this.y(base))} Tm`);
    const k = size * (sc / 100);
    let pos = xs[0];
    let s = '[<';
    let lift = 0;
    for (let i = 0; i < g.length; i++) {
      const off = xs[i] - pos;
      if (Math.abs(off) > 0.004 * size) {
        const a = -Math.round((off / k) * 1000);
        s += `>${a}<`;
        pos += (-a / 1000) * k;
      }
      if (up && (up[i] || 0) !== lift) {
        lift = up[i] || 0;
        ops.push(s + '>] TJ', `${n2(lift * size)} Ts`);
        s = '[<';
      }
      s += hex4(this.code(e, face, g[i], t[i]));
      pos += (face.adv[g[i]] / face.upem) * k;
    }
    ops.push(s + '>] TJ');
    if (lift) ops.push('0 Ts');
  }

  /** A Latin word in a column of Chinese, turned to the right: its baseline at x, beginning at y. sh: its shape (faces.js). */
  turned(size, x, y, sh) {
    for (const r of sh.runs) this.run(r.face, size * r.size, x + r.rise * size, y, r.g, r.x.map((v) => v * size), r.t, 1, true);
  }

  textBegin() {
    this.at.ops.push('BT');
    this.at.st.font = '';
  }
  textEnd() {
    this.at.ops.push('ET');
  }

  /** What is printed from here on is this colour ([r, g, b], 0 … 1). */
  ink(c) {
    const s = (c || [0, 0, 0]).map(n2).join(' ');
    if (this.at.st.ink === s) return;
    this.at.st.ink = s;
    this.at.ops.push(`${s} rg ${s} RG`);
  }

  /** Signs one under the other: each in the middle of the line at x, its square beginning at ys (down from the head). */
  column(face, size, x, g, ys, t) {
    if (!g.length) return;
    let e = this.down.get(face);
    if (!e) this.down.set(face, (e = { id: 'V' + this.down.size, face }));
    const own = this.face(face);
    this.at.faces.add(e);
    this.at.st.font = '';
    let s = `/${e.id} ${n2(size)} Tf 100 Tz 1 0 0 1 ${n2(x)} ${n2(this.y(ys[0]))} Tm [<`;
    let pos = ys[0];
    for (let i = 0; i < g.length; i++) {
      const off = ys[i] - pos;
      if (Math.abs(off) > 0.004 * size) {
        const a = Math.round((off / size) * 1000);
        s += `>${a}<`;
        pos += (a / 1000) * size;
      }
      s += hex4(this.code(own, face, g[i], t[i]));
      pos += size;
    }
    this.at.st.scale = 100;
    this.at.ops.push(s + '>] TJ');
  }

  /** A line of thickness w, by its points. */
  line(pts, w) {
    if (this.mirror) pts = pts.map(([x, y]) => [this.w - x, y]);
    this.at.ops.push(`${n2(w)} w ${pts.map(([x, y], i) => `${n2(x)} ${n2(this.y(y))} ${i ? 'l' : 'm'}`).join(' ')} S`);
  }

  /** A filled shape: 'M x y L x y C … Z', points down from the head. */
  shape(cmds) {
    const o = [];
    for (const c of cmds) {
      if (c[0] === 'Z') o.push('h');
      else {
        const v = [];
        for (let i = 1; i < c.length; i += 2) v.push(n2(this.mirror ? this.w - c[i] : c[i]), n2(this.y(c[i + 1])));
        o.push(v.join(' ') + ' ' + { M: 'm', L: 'l', C: 'c' }[c[0]]);
      }
    }
    this.at.ops.push(o.join(' ') + ' f');
  }

  rect(x, y, w, h) {
    if (this.mirror) x = this.w - x - w;
    this.at.ops.push(`${n2(x)} ${n2(this.y(y + h))} ${n2(w)} ${n2(h)} re f`);
  }

  /** im: { key, w, h, jpeg: bytes } or { key, w, h, grey|rgb: bytes, mask?: bytes } */
  image(im, x, y, w, h, flip = 0) {
    if (this.mirror) x = this.w - x - w;
    let e = this.images.get(im.key);
    if (!e) this.images.set(im.key, (e = { id: 'I' + this.images.size, im }));
    this.at.images.add(e);
    // (flip: 1 left to right, 2 upside down)
    this.at.ops.push(`q ${n2(flip & 1 ? -w : w)} 0 0 ${n2(flip & 2 ? -h : h)} ${n2(flip & 1 ? x + w : x)} ${n2(this.y(flip & 2 ? y : y + h))} cm /${e.id} Do Q`);
  }

  /** One lying on its side, as Latin words do in a column of Chinese: down from (x, y), so long and so thick. */
  imageDown(im, x, y, long, thick) {
    let e = this.images.get(im.key);
    if (!e) this.images.set(im.key, (e = { id: 'I' + this.images.size, im }));
    this.at.images.add(e);
    this.at.ops.push(`q 0 ${n2(-long)} ${n2(thick)} 0 ${n2(x)} ${n2(this.y(y))} cm /${e.id} Do Q`);
  }

  async save() {
    const objs = [null];
    const add = (o) => objs.push(o) - 1;
    const stream = async (bytes, dict = '', raw = false) => {
      const b = raw ? bytes : await deflate(bytes);
      return { dict: `<< ${dict} /Length ${b.length}${raw ? '' : ' /Filter /FlateDecode'} >>`, b };
    };
    const catalog = add('');
    const tree = add('');
    for (const [f, e] of this.faces) {
      const keep = new Set([0, ...[...e.used.values()].map((u) => u.g)]);
      const file = add(await stream(subset(f.ttf, keep), ''));
      const name = 'FOLIOA+Folio-' + f.name;
      const k = 1000 / f.upem;
      const desc = add(`<< /Type /FontDescriptor /FontName /${name} /Flags 4 /FontBBox [-300 ${Math.round(f.desc * 1000)} 1300 ${Math.round(f.asc * 1000)}] /ItalicAngle ${/-i$/.test(f.name) ? -14 : 0} /Ascent ${Math.round(f.asc * 1000)} /Descent ${Math.round(f.desc * 1000)} /CapHeight ${Math.round(f.cap * 1000)} /StemV 90 /FontFile2 ${file} 0 R >>`);
      const gs = [...e.used.keys()].sort((a, b) => a - b);
      let W = '';
      for (let i = 0; i < gs.length; ) {
        let j = i;
        while (j + 1 < gs.length && gs[j + 1] === gs[j] + 1) j++;
        W += `${gs[i]} [${gs.slice(i, j + 1).map((c) => Math.round(f.adv[e.used.get(c).g] * k * 10) / 10).join(' ')}] `;
        i = j + 1;
      }
      let map = '/Identity';
      if (e.more) {
        const m = new Uint8Array(2 * (f.adv.length + e.more + 1));
        for (const [c, u] of e.used) {
          m[2 * c] = u.g >> 8;
          m[2 * c + 1] = u.g & 255;
        }
        map = add(await stream(m)) + ' 0 R';
      }
      const cid = add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${desc} 0 R /DW 500 /W [${W}] /CIDToGIDMap ${map} >>`);
      let cm = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Adobe-Identity-UCS def /CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange\n';
      for (let i = 0; i < gs.length; i += 100) {
        const part = gs.slice(i, i + 100);
        const says = (c) => Array.from({ length: e.used.get(c).says.length }, (_, m) => hex4(e.used.get(c).says.charCodeAt(m))).join('');
        cm += `${part.length} beginbfchar\n${part.map((c) => `<${hex4(c)}> <${says(c)}>`).join('\n')}\nendbfchar\n`;
      }
      cm += 'endcmap CMapName currentdict /CMap defineresource pop end end';
      const uni = add(await stream(enc.encode(cm)));
      e.ref = add(`<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${uni} 0 R >>`);
      const v = this.down.get(f);
      if (v) {
        const cv = add(objs[cid].replace('/CIDToGIDMap', '/DW2 [880 -1000] /CIDToGIDMap'));
        v.ref = add(`<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-V /DescendantFonts [${cv} 0 R] /ToUnicode ${uni} 0 R >>`);
      }
    }
    for (const e of this.images.values()) {
      const { im } = e;
      const size = `/Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /BitsPerComponent 8`;
      if (im.jpeg) e.ref = add(await stream(im.jpeg, `${size} /ColorSpace /Device${im.comps === 1 ? 'Gray' : im.comps === 4 ? 'CMYK' : 'RGB'} /Filter /DCTDecode${im.comps === 4 ? ' /Decode [1 0 1 0 1 0 1 0]' : ''}`, true));
      else {
        const mask = im.mask ? add(await stream(im.mask, `${size} /ColorSpace /DeviceGray`)) : 0;
        e.ref = add(await stream(im.grey || im.rgb, `${size} /ColorSpace /Device${im.grey ? 'Gray' : 'RGB'}${mask ? ` /SMask ${mask} 0 R` : ''}`));
      }
    }
    const kids = [];
    for (const p of this.pages) {
      const body = add(await stream(enc.encode(p.ops.join('\n'))));
      const fonts = [...p.faces].map((e) => `/${e.id} ${e.ref} 0 R`).join(' ');
      const ims = [...p.images].map((e) => `/${e.id} ${e.ref} 0 R`).join(' ');
      kids.push(add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${n2(this.w)} ${n2(this.h)}] /Resources << ${fonts ? `/Font << ${fonts} >>` : ''} ${ims ? `/XObject << ${ims} >>` : ''} >> /Contents ${body} 0 R >>`));
    }
    objs[tree] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((k) => k + ' 0 R').join(' ')}] >>`;
    // the contents, as a PDF has them: { title, page (index), depth }
    let marks = '';
    if (this.outline.length) {
      const root = add('');
      const nodes = this.outline.map((o) => ({ ...o, id: add(''), kids: [] }));
      const top = { id: root, kids: [], depth: -1 };
      const path = [top];
      for (const nd of nodes) {
        while (path[path.length - 1].depth >= nd.depth) path.pop();
        nd.up = path[path.length - 1];
        nd.up.kids.push(nd);
        path.push(nd);
      }
      for (const nd of nodes) {
        const s = nd.up.kids;
        const i = s.indexOf(nd);
        objs[nd.id] = `<< /Title ${text(nd.title)} /Parent ${nd.up.id} 0 R /Dest [${kids[nd.page]} 0 R /XYZ null null null]${i ? ` /Prev ${s[i - 1].id} 0 R` : ''}${i < s.length - 1 ? ` /Next ${s[i + 1].id} 0 R` : ''}${nd.kids.length ? ` /First ${nd.kids[0].id} 0 R /Last ${nd.kids[nd.kids.length - 1].id} 0 R /Count -${nd.kids.length}` : ''} >>`;
      }
      objs[root] = `<< /Type /Outlines /First ${top.kids[0].id} 0 R /Last ${top.kids[top.kids.length - 1].id} 0 R /Count ${top.kids.length} >>`;
      marks = ` /Outlines ${root} 0 R`;
    }
    const labels = this.labels.length ? ` /PageLabels << /Nums [${this.labels.map((l) => `${l.from} << /S /${l.style} /St ${l.start} >>`).join(' ')}] >>` : '';
    objs[catalog] = `<< /Type /Catalog /Pages ${tree} 0 R${marks}${labels}${this.info.lang ? ` /Lang (${this.info.lang.replace(/[^\w-]/g, '')})` : ''} >>`;
    const info = add(`<< /Title ${text(this.info.title)} /Author ${text(this.info.author)} /Producer (Folio) >>`);
    // all of it in a row
    const parts = [];
    let at = 0;
    const put = (b) => {
      const x = typeof b === 'string' ? enc.encode(b) : b;
      parts.push(x);
      at += x.length;
    };
    put('%PDF-1.7\n%\u00e2\u00e3\n');
    const where = [];
    let sum = 2166136261;
    for (let i = 1; i < objs.length; i++) {
      where[i] = at;
      const o = objs[i];
      if (typeof o === 'string') put(`${i} 0 obj\n${o}\nendobj\n`);
      else {
        put(`${i} 0 obj\n${o.dict}\nstream\n`);
        put(o.b);
        put('\nendstream\nendobj\n');
        for (let k = 0; k < o.b.length; k += 61) sum = Math.imul(sum ^ o.b[k], 16777619) >>> 0;
      }
    }
    const x = at;
    const id = (hex4(sum >>> 16) + hex4(sum & 65535) + hex4(at & 65535) + hex4(objs.length & 65535)).repeat(2).slice(0, 32);
    put(`xref\n0 ${objs.length}\n0000000000 65535 f \n${where.slice(1).map((v) => `${String(v).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length} /Root ${catalog} 0 R /Info ${info} 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${x}\n%%EOF\n`);
    const out = new Uint8Array(at);
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}
