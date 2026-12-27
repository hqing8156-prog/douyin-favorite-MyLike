// The catalogue: free libraries searched from inside Folio (catalogue.js). A tap on a text brings it onto the shelf; one that is
// there already is opened.
import { ICON } from './icons.js';
import { clearing, $, esc, field, typing } from './ui-common.js';

let C = null; // (catalogue.js, fetched when it is first wanted)
const names = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'code' });
const tongue = (l) => (l === 'grc' ? 'Ancient Greek' : l === 'el' ? 'Greek' : l ? names.of(l) : '');
const PAGE = 60;

export class CatalogueUI {
  async openCatalogue() {
    this.pop('add-menu', false);
    C ||= await import('./catalogue.js');
    const c = (this.cat ||= { words: '', lib: null, lang: null, jobs: new Map() });
    const body = this.openPanel('catalogue', 'Catalogue', '<div class="strips"><div class="strip" data-k="lib" role="group" aria-label="Library"></div><div class="strip" data-k="lang" role="group" aria-label="Language" hidden></div></div><div class="found"></div>', field('f-cat', 'Search free libraries', c.words));
    const input = $('f-cat');
    c.lib = c.lang = null; // (all libraries again; the words stay, marked, so that new ones take their place)
    clearing(input);
    const box = body.querySelector('.found');
    const here = () => this.panelMode === 'catalogue' && body.contains(box);
    let wait = 0;
    const ask = (ms = 0) => {
      clearTimeout(wait);
      wait = setTimeout(() => here() && this.lookUp(box), ms);
    };
    input.addEventListener('input', () => {
      c.words = input.value;
      ask(260);
    });
    typing(input, () => {
      input.blur();
      ask();
    });
    body.querySelector('.strips').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const k = b.parentElement.dataset.k;
      c[k] = c[k] === b.dataset.v ? null : b.dataset.v || null;
      if (k === 'lib') c.lang = null;
      body.scrollTop = 0;
      ask();
    });
    box.addEventListener('click', (e) => {
      const more = e.target.closest('[data-lib]');
      if (more) {
        c.lib = more.dataset.lib;
        body.scrollTop = 0;
        return ask();
      }
      const b = e.target.closest('[data-row]');
      if (b) this.takeRow(box.rows[+b.dataset.row], b);
    });
    body.onscroll = () => here() && box.more && body.scrollTop + body.clientHeight > body.scrollHeight - 500 && box.more();
    this.lookUp(box);
    if (!matchMedia('(pointer: coarse)').matches || !c.words) input.focus({ preventScroll: true });
    if (c.words) input.select();
  }

  /** What there is, for what stands in the field. */
  async lookUp(box) {
    const c = this.cat;
    const turn = (box.turn = (box.turn || 0) + 1);
    if (this.catStop) this.catStop.abort();
    const { signal } = (this.catStop = new AbortController());
    const now = () => box.turn === turn && this.panelMode === 'catalogue';
    const words = c.words.trim();
    const { lib, lang } = c;
    const live = (key) => C.LIBRARIES.find((l) => l.key === key).live;
    this.catStrips(lib, []);
    box.more = null;
    if (!words && (!lib || live(lib))) {
      // (nothing asked yet: the libraries themselves)
      box.rows = [];
      box.innerHTML = lib ? '' : `<ul class="rows">${C.LIBRARIES.map((l) => `<li><button type="button" data-lib="${l.key}"><span class="w">${esc(l.name)}</span>${ICON.right}</button></li>`).join('')}</ul>`;
      return;
    }
    const online = { archive: C.searchArchive, wikisource: C.searchWiki };
    box.setAttribute('aria-busy', 'true');
    if (lib) {
      // one library, all of it
      let from = 0;
      let total = 1;
      let busy = false;
      box.rows = [];
      const list = document.createElement('ul');
      list.className = 'rows books cat';
      const next = async () => {
        if (busy || from >= total) return;
        busy = true;
        try {
          const many = lib === 'archive' ? 25 : PAGE;
          const r = online[lib] ? await online[lib]({ words, lang, from, many, signal }) : await C.search({ words, lib, lang, from, many });
          if (!now()) return;
          if (!from) box.replaceChildren(list);
          total = r.lost ? 0 : r.total;
          if (r.lost) throw new Error('lost');
          from += many;
          if (r.langs) this.catStrips(lib, r.langs);
          else this.catStrips(lib, lang ? [[lang, 0]] : [...new Set(r.rows.map((x) => x.lang).filter(Boolean))].map((x) => [x, 0]));
          this.catCount(total);
          list.insertAdjacentHTML('beforeend', r.rows.map((x) => this.catRow(x, box)).join(''));
          if (!total) box.innerHTML = this.catNone();
        } catch (e) {
          if (now() && e.name !== 'AbortError') box.innerHTML = this.catNone(true);
          total = 0;
        }
        busy = false;
        box.removeAttribute('aria-busy');
      };
      box.more = next;
      return next();
    }
    // all of them: the best of each, and how many more it has
    const part = new Map();
    const show = (key, r) => {
      if (!now()) return;
      if (!part.size) (box.innerHTML = ''), (box.rows = []);
      if (part.has(key) || !r.rows.length) return;
      const l = C.LIBRARIES.find((x) => x.key === key);
      const el = document.createElement('section');
      const more = r.total > r.rows.length;
      el.innerHTML = `<h3><button type="button" data-lib="${key}">${esc(l.name)}${more ? `<span class="n">${r.total.toLocaleString('en')}</span>${ICON.right}` : ''}</button></h3><ul class="rows books cat">${r.rows.map((x) => this.catRow(x, box)).join('')}</ul>`;
      part.set(key, el);
      box.append(el);
    };
    const own = await C.search({ words, lib: null, lang, many: 4 });
    if (!now()) return;
    for (const g of own.groups || []) show(g.lib, g);
    this.catStrips(null, own.langs || []);
    let failed = 0;
    await Promise.all(Object.entries(online).map(([key, fn]) => fn({ words, lang, from: 0, many: key === 'archive' ? 25 : 12, signal }).then((r) => show(key, { total: r.total, rows: r.rows.slice(0, 4) })).catch((e) => e.name !== 'AbortError' && failed++)));
    if (!now()) return;
    box.removeAttribute('aria-busy');
    if (!part.size) box.innerHTML = this.catNone(failed > 1);
  }

  catNone(lost = false) {
    return `<p class="none">${lost ? 'No connection' : 'Nothing found'}</p>`;
  }

  catCount(n) {
    const el = this.panel.querySelector('.find .n');
    if (el) el.textContent = n ? n.toLocaleString('en') : '';
  }

  /** The libraries, and the languages of what was found. */
  catStrips(lib, langs) {
    const c = this.cat;
    const [a, b] = this.panelBody.querySelectorAll('.strips .strip');
    if (!a) return;
    this.catCount(0);
    a.hidden = !c.words.trim() && !lib;
    const chip = (v, on, text) => `<button type="button" data-v="${v}" aria-pressed="${on}">${esc(text)}</button>`;
    const libs = C.LIBRARIES.map((l) => chip(l.key, l.key === lib, l.name)).join('');
    if (a.dataset.now !== `${lib}`) (a.innerHTML = libs), (a.dataset.now = `${lib}`), a.querySelector('[aria-pressed="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
    const some = langs.slice(0, 14);
    if (c.lang && !some.some(([l]) => l === c.lang)) some.unshift([c.lang, 0]);
    b.hidden = some.length < 2 && !c.lang;
    b.innerHTML = some.map(([l]) => chip(l, l === c.lang, tongue(l))).join('');
  }

  catRow(row, box) {
    const i = box.rows.push(row) - 1;
    const about = [row.author, tongue(row.lang), row.more && !/^(?:eulogikon|greeklibrary|idealism)$/.test(row.lib) ? `tr. ${row.more}` : row.more, row.volume, row.year].filter(Boolean).join(' · ');
    const pic = row.lib === 'archive' ? `<span class="pic"><img src="https://archive.org/services/img/${encodeURIComponent(row.key)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"></span>` : '';
    return `<li><button type="button" data-row="${i}" data-src="${esc(C.sourceOf(row))}">${pic}<span class="w"><b>${esc(row.title)}</b><small>${esc(about)}</small></span><span class="state">${this.catState(row)}</span></button></li>`;
  }

  catState(row) {
    const src = C.sourceOf(row);
    const job = this.cat.jobs.get(src);
    if (job) return `<i class="ring" style="--p:${Math.round(job.p * 100)}" role="progressbar" aria-label="Fetching it"></i>`;
    return this.app.metas.some((m) => m.source === src) ? `<span role="img" aria-label="On the shelf">${ICON.book}</span>` : `<span role="img" aria-label="Fetch it">${ICON.fetch}</span>`;
  }

  /** A tap: fetch it, stop fetching it, or go to it. */
  async takeRow(row, el) {
    const src = C.sourceOf(row);
    const { jobs } = this.cat;
    const mark = () => this.panel.querySelectorAll(`[data-src="${CSS.escape(src)}"] .state`).forEach((s) => (s.innerHTML = this.catState(row)));
    const has = this.app.metas.find((m) => m.source === src);
    if (has) {
      this.closePanel();
      return this.app.reader.isOpen ? this.app.openBookById(has.id) : this.app.selectBook(has.id);
    }
    if (jobs.has(src)) return jobs.get(src).stop.abort();
    const job = { p: 0.02, stop: new AbortController() };
    jobs.set(src, job);
    mark();
    let drawn = 0;
    const step = (p) => {
      job.p = Math.max(job.p, p);
      if (performance.now() - drawn < 90) return;
      drawn = performance.now();
      this.panel.querySelectorAll(`[data-src="${CSS.escape(src)}"] .ring`).forEach((r) => r.style.setProperty('--p', Math.round(job.p * 100)));
    };
    try {
      await this.app.fetchBook(row, { step, signal: job.stop.signal });
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.warn('catalogue', src, e);
        this.toast(e.status === 404 ? `Not to be had: ${row.title}` : navigator.onLine === false || !e.status ? 'No connection' : `${row.title}: ${e.status}`, 4200);
      }
    } finally {
      jobs.delete(src);
      mark();
    }
  }
}
