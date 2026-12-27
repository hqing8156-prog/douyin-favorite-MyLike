// A closer look. A page's picture can only be so large (pages.js: 4096 dots high, 3072 on a tablet): zoomed in further, its
// letters would only be blown up. So once the view rests, the part of a page that can be seen is painted once more, as finely
// as the screen can show it, and laid into the page (bookmats.js, CLOSE): the same ink on the same paper, only sharper.
//
// It costs nothing before that: a page is drawn with it only while there is such a piece on it.

import * as THREE from '../vendor/three/three.module.min.js';
import { NC, NR } from './airleaf.js';
import { lerp } from './anim.js';
import { closeUps } from './bookmats.js';
import { renderPageToCanvas, renderQueue } from './pdfdoc.js';

const REST = 0.12; // s: so long the view has all but stood still. It is looked at now
const DOTS = { touch: 11e6, desk: 14e6 }; // the most dots all pieces have together

/** Is piece p, that high, all of what w sees of the page, and fine enough? */
const does = (p, { sees: [x0, y0, x1, y1] }, want, high) => !!p && high >= 0.9 * want && p.x0 <= x0 && p.y0 <= y0 && p.x1 >= x1 && p.y1 >= y1;

const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();

export class CloseUp {
  constructor(reader) {
    this.reader = reader;
    this.pieces = new Map(); // page → { leaf, tex, x0, y0, x1, y1 (of the page, from its head), high (dots, were it the whole page) }
    this.since = 0; // when the view last moved …
    this.goal = ''; // … or was sent elsewhere
    this.plan = null; // what is being painted: { want, high }
    this.seen = ''; // the view that was last seen to
    this.turn = 0;
    this.shaders = new Map(); // traits → a promise: they are compiled
  }

  /** How high a page's picture would have to be for this view. */
  get wanted() {
    const r = this.reader;
    return r.texH * (r.zoom / (r.alone || 1)) * (r.app.magnifier.enabled ? 1.9 : 1) * 0.95;
  }

  /** Will there be a piece on this page in this view? */
  covers(n) {
    const rec = this.reader.pages.get(n);
    return this.wanted > this.reader.texMax * 1.04 && !!rec && rec.words === true;
  }

  /** Once a frame. */
  step(time) {
    const r = this.reader;
    if (r.phase !== 'reading' || !r.doc) return;
    if (r.zoomTarget > 1.25 * (r.alone || 1)) this.compile(); // (someone is on their way)
    // (the last bit of the way takes a view as long as all the rest of it: that needn't be waited for)
    const goal = `${r.s} ${r.zoomTarget.toFixed(3)} ${r.panTarget.x.toFixed(2)} ${r.panTarget.y.toFixed(2)}`;
    const there = Math.abs(r.zoom / r.zoomTarget - 1) < 0.01 && r.pan.distanceTo(r.panTarget) < 0.12;
    if (!there || goal !== this.goal || r.sheets.length || r.ink.live) {
      this.goal = goal;
      this.since = time;
      return;
    }
    const far = this.wanted <= r.texMax * 1.04;
    if (far) {
      if (this.pieces.size || this.seen) this.clear();
      return;
    }
    if (time - this.since < REST) return;
    const { x, y } = r.pan;
    const view = [r.s, r.zoom.toFixed(2), x.toFixed(1), y.toFixed(1), r.press ? r.press.key : '', r.app.width, r.app.height, r.app.magnifier.enabled].join(' ');
    if (view === this.seen) return;
    this.seen = view;
    this.look().catch((e) => /^stale$|cancelled/i.test(e.message) || console.warn('close', e));
  }

  /** What can be seen of each page: page → [x0, y0, x1, y1], from its upper left corner. */
  inView() {
    const r = this.reader;
    const { camera } = r.app;
    const out = new Map();
    r.app.aim(); // (it is a picture behind)
    camera.updateMatrixWorld();
    for (const n of Object.values(r.spreadPages())) {
      const leaf = n && r.leafOf.get(r.leafWith(n));
      if (!leaf || !leaf.resting) continue;
      const front = leaf.side === 0;
      const { position, uv } = leaf.geometry.attributes;
      leaf.mesh.updateWorldMatrix(true, false);
      _m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(leaf.mesh.matrixWorld);
      const at = Array.from({ length: position.count }, (_, i) => _v.fromBufferAttribute(position, i).applyMatrix4(_m).toArray());
      const p = [1, 1, 0, 0];
      const see = (u, v) => {
        const x = front ? u : 1 - u;
        p[0] = Math.min(p[0], x);
        p[1] = Math.min(p[1], 1 - v);
        p[2] = Math.max(p[2], x);
        p[3] = Math.max(p[3], 1 - v);
      };
      // the points of its surface on the screen, and where the lines between them leave it
      const off = ([x, y]) => Math.max(Math.abs(x), Math.abs(y));
      const line = (a, b) => {
        const inside = off(at[a]) <= 1;
        if (inside) see(uv.getX(a), uv.getY(a));
        if (inside === off(at[b]) <= 1) return;
        let [lo, hi] = inside ? [0, 1] : [1, 0]; // (lo: on it, hi: not)
        for (let i = 0; i < 6; i++) {
          const t = (lo + hi) / 2;
          if (off([lerp(at[a][0], at[b][0], t), lerp(at[a][1], at[b][1], t)]) <= 1) lo = t;
          else hi = t;
        }
        see(lerp(uv.getX(a), uv.getX(b), lo), lerp(uv.getY(a), uv.getY(b), lo));
      };
      for (let j = 0; j < NR; j++)
        for (let i = 0; i < NC; i++) {
          const q = j * NC + i;
          line(q, i < NC - 1 ? q + 1 : q - 1);
          line(q, j < NR - 1 ? q + NC : q - NC);
        }
      if (p[2] > p[0] && p[3] > p[1]) out.set(n, p);
    }
    return out;
  }

  async look() {
    const r = this.reader;
    const { visit, press } = r;
    const { d } = r;
    const most = Math.min(r.app.renderer.capabilities.maxTextureSize, 8192);
    const want = [];
    let dots = 0;
    for (const [n, [x0, y0, x1, y1]] of this.inView()) {
      const rec = r.pages.get(n);
      // a page without letters is a picture (a scan): finer than that is, there's nothing to be seen
      // (not known yet? Its large picture will tell, if one is to come: see `again`; else the first piece does)
      if (rec && (rec.words === undefined ? rec.h < r.texMax * 0.85 : !rec.words && rec.native && rec.native <= r.texMax * 1.1)) {
        this.drop(n);
        continue;
      }
      // a little more all round, so that a small move needs nothing new
      const mx = 0.14 * (x1 - x0) + 0.01;
      const my = 0.16 * (y1 - y0) + 0.01;
      const at = { n, sees: [x0, y0, x1, y1], x0: Math.max(0, x0 - mx), y0: Math.max(0, y0 - my), x1: Math.min(1, x1 + mx), y1: Math.min(1, y1 + my) };
      at.size = (at.x1 - at.x0) * (at.y1 - at.y0);
      dots += at.size;
      want.push(at);
    }
    for (const n of [...this.pieces.keys()]) if (!want.some((w) => w.n === n)) this.drop(n);
    if (!want.length) return;
    const wide = d.Wp / d.Hp;
    let high = Math.min(this.wanted, Math.sqrt((r.app.isTouch ? DOTS.touch : DOTS.desk) / (dots * wide)));
    for (const w of want) high = Math.min(high, most / (w.y1 - w.y0), most / ((w.x1 - w.x0) * wide));
    if (high <= r.texMax * 1.04) return this.clear(true);
    high = Math.round(high);
    want.sort((a, b) => b.size - a.size); // (the one that fills most of the view comes first)
    const { plan } = this;
    if (plan && want.every((w) => does(plan.want.find((p) => p.n === w.n), w, high, plan.high))) return; // (on its way already)
    const turn = ++this.turn;
    this.plan = { want, high };
    try {
      await this.paint(want, high, turn, visit, press);
    } finally {
      if (this.turn === turn) this.plan = null;
    }
  }

  async paint(want, high, turn, visit, press) {
    const r = this.reader;
    const { d } = r;
    const wide = d.Wp / d.Hp;
    const ready = this.compile();
    for (const w of want) {
      const p = this.pieces.get(w.n);
      if (does(p, w, high, p && p.high)) continue;
      const canvas = await renderQueue.push({
        key: `${r.meta.id}:${w.n}:close:${turn}`,
        page: w.n,
        priority: -1,
        run: async (lane) => {
          if (this.turn !== turn || r.visit !== visit || !r.doc) throw new Error('stale');
          const W = Math.round(high * wide);
          const how = { press: press && { ...press, perCm: high / d.Hp }, part: { x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 } };
          // (in the background if somebody is there for it: painted here, it would hold up whatever moves)
          const painter = r.painters[lane] || r.painters[0];
          return (
            (painter && (await painter.page({ n: w.n, W, H: high, ...how }))) ||
            renderPageToCanvas(r.docs[lane] || r.doc, w.n, W, high, { ...how, wanted: () => this.turn === turn && r.visit === visit })
          );
        },
      });
      const rec = r.visit === visit && r.pages.get(w.n);
      if (canvas && rec) Object.assign(rec, { words: canvas.words, native: canvas.native });
      await ready;
      const still = () => this.turn === turn && r.visit === visit && press === r.press;
      if (!canvas) continue;
      if (!still()) {
        if (!canvas.data) canvas.width = canvas.height = 1;
        return;
      }
      await new Promise((done) =>
        r.carrier.send(canvas, () => true, (tex) => {
          if (still()) this.lay(w, canvas.piece, tex, high);
          else tex.dispose();
          done();
        }, true),
      );
    }
  }

  /** A piece is there: into its page. w: what was asked for; piece: what it is (beside a page of another shape, less than that). */
  lay(w, piece, tex, high) {
    const r = this.reader;
    const { n, x0, y0, x1, y1 } = w;
    const leaf = r.leafOf.get(r.leafWith(n));
    this.drop(n);
    if (!leaf || !leaf.resting) return tex.dispose();
    leaf.setClose(n === r.sidesOf(leaf.k)[0] ? 0 : 1, tex, piece);
    this.pieces.set(n, { leaf, k: leaf.k, tex, x0, y0, x1, y1, high });
    r.app.invalidate();
  }

  drop(n) {
    const p = this.pieces.get(n);
    if (!p) return;
    this.pieces.delete(n);
    if (p.leaf.close === p.tex) p.leaf.setClose(0, null);
    p.tex.dispose();
    this.reader.app.invalidate();
  }

  /** A page's own picture has come: more may be known about it now. */
  again(n) {
    if (this.seen && !this.pieces.has(n)) this.seen = '';
  }

  /** From farther away the page's own picture is fine enough. seen: this view has been seen to. */
  clear(seen = false) {
    this.turn++;
    this.plan = null;
    if (!seen) this.seen = '';
    for (const n of [...this.pieces.keys()]) this.drop(n);
  }

  /** The graphics chip was taken away and has come back empty. */
  restore() {
    this.shaders.clear();
    this.clear();
  }

  /** The shader for it, compiled while nothing waits for it. paper: for a book on another one than now (paper.js). */
  compile(paper = null) {
    const { app, ends } = this.reader;
    const { key, all } = closeUps(app.shared.paper, paper);
    if (!this.shaders.has(key)) {
      const g = new THREE.Group();
      for (const m of all) g.add(new THREE.Mesh(ends[0].geometry, m));
      this.shaders.set(key, app.renderer.compileAsync(g, app.camera, app.scene).catch(() => {}));
    }
    return this.shaders.get(key);
  }
}
