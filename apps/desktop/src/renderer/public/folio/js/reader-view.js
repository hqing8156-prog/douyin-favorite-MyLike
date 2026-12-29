// What you see of the open book. A screen that lies wide shows both pages. Held upright, it shows one, as large as it
// goes: the book stays the open book it is, you only look at one of its pages, on to the other, and with the leaf as it
// turns. Closer than that (zoomed in), a page you turn to is read from its top. Mixed into Reader (reader.js).
import * as THREE from '../vendor/three/three.module.min.js';
import { NR } from './airleaf.js';
import { clamp, lerp } from './anim.js';
import { NARC, STATIONS } from './block.js';
import { FLAG } from './markers.js';
import { DEG } from './reader-common.js';

const ROOM = { side: 8, top: 10, bottom: 8 }; // px round a page alone
const WORTH = 1.3; // one page has to come out this much larger, or both stay
const NEAR = 1.05; // zoomed in from here on (against the page or the book at rest)
const SOFT = { usual: 0.14, slide: 0.17, ride: 0.045 }; // s: how closely the view follows (in your hand: at once)
const MARGIN = 0.88; // of a page's width from the spine: its outer margin begins (where the print ends, if that is known)
const SIDE = 0.1; // of the screen's width, at either side
const SPARE = 0.07; // so much of a page may be off the screen, and it's still whole: there is nothing on it but paper
const INSET = 0.025; // of the screen: how far in from its side the lines begin on a page you come to

const _p = new THREE.Vector3();
const _view = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), scale: 1 };

export class View {
  startView() {
    this.side = 1; // the page you look at, when it is one: 0 the left, 1 the right
    this.both = false; // both pages asked for, on a screen that would show one
    this.riding = null; // the leaf the view goes over with
    this.rest = { z: 1, x: 0, y: 0 };
    this.panSoft = SOFT.usual;
    this.alone = 0; // the zoom at which one page fills the screen (0: this one shows both)
    this.cameFrom = null; // zoomed in, the page you came from and where you were on it
    this.refit = false;
  }

  /** One page at a time? */
  /** As close as it goes: four times what there is to see at rest, both pages or the one. */
  get closest() {
    return 4 * (this.alone && !this.both ? this.alone : 1);
  }
  get solo() {
    return this.alone > 0 && !this.both && this.phase === 'reading';
  }
  get zoomed() {
    return this.zoomTarget > this.rest.z * NEAR;
  }

  /** All that you're shown at rest is on the screen: a little closer than that, the book is still handled as at rest. */
  get whole() {
    if (!this.zoomed) return true;
    const { width: W, height: H } = this.app;
    const k = this.worldPerPx(this.zoomTarget);
    return (this.solo ? [this.side] : [0, 1]).every((side) => {
      const p = this.pageAt(side, this.zoomTarget);
      return p.w / 2 + Math.abs(p.x - this.panTarget.x) / k - W / 2 < SPARE * p.w && p.h / 2 + Math.abs(p.y - this.panTarget.y) / k - H / 2 < SPARE * p.h;
    });
  }
  /** So close that it isn't. */
  get near() {
    return !this.whole;
  }

  /** A page at zoom z: where the view has to go to have it in the middle (x, y), and how large it is there (w, h, in px). */
  pageAt(side, z) {
    const { d, app } = this;
    const { pos, quat, scale } = this.readPose(_view, z);
    const at = (x, y) => _p.set(x, y, d.tp * 0.5).sub(d.center).multiplyScalar(scale).applyQuaternion(quat).add(pos);
    const x = (side ? 0.5 : -0.5) * d.Wp;
    const top = at(x, d.Hp / 2).y;
    const foot = at(x, -d.Hp / 2).y;
    const mid = at(x, 0);
    const k = (app.height * z) / (2 * Math.tan((app.camera.fov * DEG) / 2) * (app.cameraBase.z - mid.z));
    return { x: mid.x - app.cameraBase.x, y: (top + foot) / 2 - app.cameraBase.y, w: d.Wp * scale * k, h: (top - foot) * k, cm: scale * k };
  }

  /** The screen, the book or its flags have changed: is there room for one page only, and how large is it? */
  measureView() {
    const { app, d } = this;
    const W = app.width - 2 * ROOM.side;
    const H = app.height - ROOM.top - ROOM.bottom;
    let z = 1;
    let up = 0;
    if (app.height > 1.05 * app.width)
      for (let i = 0; i < 6; i++) {
        const p = this.pageAt(1, z);
        up = this.flagsUp ? (FLAG.H - FLAG.STUCK + 0.15) * (d.Hc / 22.6) * p.cm : 0;
        z *= Math.min(W / p.w, (H - up) / p.h);
      }
    this.alone = z > WORTH ? Math.min(z, 4) : 0;
    this.flagRoom = up;
    if (!this.alone) this.both = false;
    this.side = this.sideOf(this.s, this.side);
    this.setRest();
    this.placeFlags();
  }

  /**
   * Where the flags stand along the pages' heads (`at`, 0 at the spine): each at its own place (`u`); but with one page filling
   * the screen, not under the buttons up there, whichever side it comes to lie on.
   */
  placeFlags() {
    const { app, flags } = this;
    if (!flags) return;
    for (const f of flags) f.at = f.u;
    if (!this.alone || !flags.length) return;
    const p = this.pageAt(1, this.alone);
    const half = (0.5 * FLAG.W + 0.1) * p.cm + 12;
    const buttons = [...document.querySelectorAll('#bar > :not([hidden])')].map((b) => b.getBoundingClientRect());
    const free = (u) =>
      [u - 0.5, 0.5 - u].every((k) => {
        const x = app.width / 2 + k * p.w;
        return buttons.every((b) => x + half < b.left || x - half > b.right);
      });
    const taken = [];
    for (const f of flags) {
      if (!free(f.u)) {
        let best = null;
        for (let u = 0.04; u < 0.97; u += 0.01) if (free(u) && taken.every((t) => Math.abs(t - u) * p.w > 2 * half) && (best === null || Math.abs(u - f.u) < Math.abs(best - f.u))) best = u;
        if (best !== null) f.at = best;
      }
      taken.push(f.at);
    }
  }

  /** The side of spread s there is a page on: the one asked for, if it has one. */
  sideOf(s, side) {
    const { left, right } = this.spreadPages(s);
    if (side && !right) return 0;
    if (!side && !left && right) return 1;
    return side ? 1 : 0;
  }

  setRest() {
    if (!this.solo) this.rest = { z: 1, x: 0, y: 0 };
    else {
      const z = this.alone;
      const p = this.pageAt(this.side, z);
      this.rest = { z, x: p.x, y: p.y + ((this.flagRoom + ROOM.top - ROOM.bottom) / 2) * this.worldPerPx(z) };
    }
    return this.rest;
  }

  /** Back to the page (or both), as large as it is at rest. */
  home() {
    this.makeRoom();
    const { z, x, y } = this.setRest();
    this.zoomTarget = z;
    this.panTarget.set(x, y);
    this.panSoft = SOFT.slide;
    this.app.invalidate();
  }

  /** The page you are at. */
  pageHere(s = this.s, side = this.side) {
    const { left, right } = this.spreadPages(s);
    return (this.solo && side ? right || left : left || right) || this.d.pages;
  }

  /** The spread you'll be at when all that is in the air has come down. */
  get ahead() {
    let s = this.s;
    for (const f of this.flights) if (this.flightCompletes(f)) s += f.dir;
    return clamp(s, 0, this.d.leaves);
  }

  /** The page you look at: the one you're shown, or, close to both, the one in the middle of the screen (on the way that
   *  way, if the spine is there). */
  facing(dir = 0) {
    if (this.solo) return this.side;
    const x = this.panTarget.x / (this.d.Wp * this.root.scale.x);
    return Math.abs(x) < 0.1 && dir ? (dir > 0 ? 0 : 1) : x > 0 ? 1 : 0;
  }

  /** The other page of the open two is the next one, that way? (With both before you, on is over the leaf.) */
  across(dir) {
    const side = this.facing(dir);
    if ((dir > 0) === (side === 1) || (!this.solo && this.whole)) return false;
    return this.sideOf(this.ahead, 1 - side) !== side;
  }

  /** On by a page: over to the other one of the two, or over the leaf. */
  step(dir) {
    if (!this.canTurn()) return false;
    if (!this.across(dir)) return this.turnOne(dir);
    this.look(1 - this.facing(dir), dir);
    this.app.ui.restChrome();
    return true;
  }

  /** Look at that page. dir: come to it reading on (+1) or back (−1), or 0. head: asked for by its number, it's read from its top. */
  look(side, dir = 0, head = false) {
    this.dropPicked();
    const was = this.zoomed && this.spot(this.ahead); // (a leaf may still be coming down)
    this.side = side;
    this.riding = null;
    this.setRest();
    if (was && head) this.arrive(1, side);
    else if (was) this.comeTo(dir, side, was, true);
    else this.home();
    this.looked();
  }

  /** (the bar's number, your place) */
  looked() {
    this.updateBar();
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => this.saveSpread(), 600);
  }

  /** A leaf goes over by itself, or is let go to: the view goes with it to the page it uncovers. */
  turning(fl) {
    if (this.zoomed) {
      // (both pages whole before you: the view stays as it is)
      if (!this.solo && this.whole) return void (this.cameFrom = null);
      const was = this.spot(this.ahead - fl.dir);
      if (this.alone) this.side = fl.dir > 0 ? 0 : 1;
      this.setRest();
      this.comeTo(fl.dir, fl.dir > 0 ? 0 : 1, was);
      return;
    }
    if (!this.solo) return;
    this.side = fl.dir > 0 ? 0 : 1;
    this.riding = fl;
    this.setRest();
  }

  /** … and back, if it lies down again. */
  returning(fl) {
    if (!this.alone) return;
    this.side = this.sideOf(this.s, fl.dir > 0 ? 1 : 0);
    this.setRest();
  }

  // =============================================================== where you are on a page, zoomed in
  /** What is in the middle of the screen: a spot of a page (u, v), and how large it's seen (cm: px for one of the book's). */
  spot(s = this.s) {
    const z = this.zoomTarget;
    const side = this.panTarget.x > 0 ? 1 : 0;
    const p = this.pageAt(side, z);
    const k = this.worldPerPx(z);
    return { s, side, u: 0.5 + (this.panTarget.x - p.x) / (p.w * k), v: 0.5 - (this.panTarget.y - p.y) / (p.h * k), cm: p.cm };
  }

  /** That spot to the middle of the screen, as large as it is now or (whole) as it was. */
  toSpot({ side, u, v, cm }, whole = false) {
    if (whole) {
      let z = this.zoomTarget;
      for (let i = 0; i < 3; i++) z = clamp((z * cm) / this.pageAt(side, z).cm, 1, this.closest);
      if (this.alone) {
        this.both = false;
        this.side = this.sideOf(this.s, side);
        this.setRest();
      }
      if (z <= this.rest.z * NEAR) return this.home();
      this.zoomTarget = z;
    }
    const p = this.pageAt(side, this.zoomTarget);
    const k = this.worldPerPx(this.zoomTarget);
    this.panTarget.set(p.x + (u - 0.5) * p.w * k, p.y + (0.5 - v) * p.h * k);
    this.clampPan();
    this.panSoft = SOFT.slide;
    this.app.invalidate();
  }

  /** Zoomed in, on to a page or back to one; straight back to the one you came from, to where you were on it (to those lines, if
   *  they began outside the screen). */
  comeTo(dir, side, was, same = this.alone > 0) {
    const l = this.cameFrom;
    this.cameFrom = was;
    if (l && l.s === this.ahead && (!same || l.side === side)) {
      this.toSpot(l);
      this.toLines(l.side, this.ahead, null, true);
    } else this.arrive(this.meta.rtl ? -dir : dir, side);
  }

  /** Moved about by hand: the page in the middle of the screen is the one you're at. */
  seen() {
    if (!this.solo || !this.zoomed) return;
    const side = this.sideOf(this.s, this.panTarget.x > 0 ? 1 : 0);
    if (side === this.side) return;
    this.side = side;
    this.setRest();
    this.looked();
  }

  /** Zoomed in, a tap on the text is no turn. One beside it is: in a page's outer margin, on the block or the cover, on
   *  what lies round the book, or at the very side of the screen. +1 on, −1 back, 0 neither. */
  turnAt(x, y) {
    const at = x / this.app.width;
    if (this.near) {
      const bp = this.bookPoint(x, y);
      if (bp && Math.abs(bp.y) > this.d.Hp / 2) return bp.x < 0 ? -1 : 1;
      const beside = this.besideText(bp);
      if (beside) return beside;
      return at > 1 - SIDE ? 1 : at < SIDE ? -1 : 0;
    }
    return at > 0.6 ? 1 : at < 0.4 ? -1 : 0;
  }

  /** Is a spot of the book (or null) further out than a page's print? +1 on the right, −1 on the left, else 0. */
  besideText(bp) {
    if (!bp) return 0;
    const side = bp.x < 0 ? 0 : 1;
    const t = this.column(this.spreadPages()[side ? 'right' : 'left']);
    const from = t ? clamp((side ? t.r : 1 - t.l) + 0.01, 0.8, 0.95) : MARGIN;
    return Math.abs(bp.x) > this.d.Wp * from ? (side ? 1 : -1) : 0;
  }

  /** Zoomed in, a drag inward from there takes the page (one on the text, up, down or outward moves the view): +1, −1 or 0. */
  takeAt(x, y) {
    const bp = this.bookPoint(x, y);
    return bp && Math.abs(bp.y) < this.d.Hp / 2 + 1 ? this.besideText(bp) : 0;
  }

  /** The first flag wants room over the page (the last one gives it back): not while you're close, the text would move. */
  makeRoom() {
    if (!this.refit) return false;
    this.refit = false;
    this.flagsUp = this.flags.length > 0;
    this.measureView();
    this.computeTexHeight();
    return true;
  }

  /** Zoomed in, a page you come to is read from its top; gone back to, from its end. */
  arrive(dir, side = this.alone ? this.side : dir > 0 ? 0 : 1, s = this.ahead) {
    const z = this.zoomTarget;
    const p = this.pageAt(side, z);
    const u = this.worldPerPx(z);
    const { height: H } = this.app;
    let { y } = p;
    if (p.h > H) {
      // (a chapter that begins far down, or ends soon: to its first line, its last)
      const c = this.printed(this.spreadPages(s)[side ? 'right' : 'left']);
      const empty = c ? (dir < 0 ? 1 - c.end : c.top) * p.h : 0;
      const off = empty > 0.35 * H ? Math.min(empty - 0.12 * H, p.h - H) : 0;
      y += (dir < 0 ? -1 : 1) * ((p.h - H) / 2 - off) * u;
    }
    this.panTarget.set(p.x, y);
    this.toLines(side, s, () => this.arrive(dir, side, s));
    this.panSoft = SOFT.slide;
    this.app.invalidate();
  }

  /**
   * Sideways to where the lines of a page begin (in a book read from right to left: at their right end); all of them, if there's
   * room. again: what to do when its words, still on their way, have come and you haven't moved. keep: not at all, if they begin
   * on the screen already.
   */
  toLines(side, s = this.ahead, again = null, keep = false) {
    const { width: W } = this.app;
    const n = this.spreadPages(s)[side ? 'right' : 'left'];
    const go = () => {
      const c = this.printed(n);
      const a = this.edgeAt(side, c ? c.l : 0.05);
      const b = this.edgeAt(side, c ? c.r : 0.95);
      const inset = Math.max(10, INSET * W);
      const from = this.meta.rtl ? W / 2 - (b.x - this.panTarget.x) / b.per : W / 2 + (a.x - this.panTarget.x) / a.per;
      if (keep && from > 0 && from < 0.4 * W) return;
      if ((b.x - a.x) / Math.min(a.per, b.per) <= W - 2 * inset) this.panTarget.x = c ? (a.x + b.x) / 2 : this.pageAt(side, this.zoomTarget).x;
      else this.panTarget.x = this.meta.rtl ? b.x - (W / 2 - inset) * b.per : a.x + (W / 2 - inset) * a.per;
      this.clampPan();
      this.app.invalidate();
    };
    go();
    if (!this.text || !n || this.text.words(n)) return;
    const { x, y } = this.panTarget;
    const z = this.zoomTarget;
    this.text.words(n, () => {
      const t = this.panTarget;
      if (this.phase === 'reading' && t.x === x && t.y === y && this.zoomTarget === z && !this.pointers.size && this.printed(n)) (again || go)();
    });
  }

  /** The print on page n: { l, r, top, end } of its width and height (not the numbers beside it), or null while that isn't known. */
  printed(n) {
    const t = this.text && n ? this.text.words(n) : null;
    if (!t || t.lines.length < 2) return null;
    const { lines } = t;
    const most = Math.max(...lines.map((q) => q.x1 - q.x0));
    const body = lines.filter((q) => q.x1 - q.x0 > 0.3 * most);
    const l = Math.min(...body.map((q) => q.x0));
    const r = Math.max(...body.map((q) => q.x1));
    return r - l > 0.1 ? { l, r, top: Math.min(...lines.map((q) => q.y0)), end: Math.max(...lines.map((q) => q.y1)) } : null;
  }

  /** A line down a page, u of its width from its left: where the view has to go to have it in the middle of the screen, and how far
   *  a px is there. As the paper lies: near the spine it bends down and in. */
  edgeAt(side, u) {
    const { d, app } = this;
    const z = this.zoomTarget;
    const { pos, quat, scale } = this.readPose(_view, z);
    const out = side ? u : 1 - u;
    let x = (side ? 1 : -1) * out * d.Wp;
    let h = d.tp * 0.5;
    const n = this.spreadPages()[side ? 'right' : 'left'];
    const leaf = n && this.leafOf.get(this.leafWith(n));
    if (leaf && leaf.resting) {
      let i = 0;
      while (i < NARC - 1 && STATIONS[i + 1] < out) i++;
      const f = clamp((out - STATIONS[i]) / (STATIONS[i + 1] - STATIONS[i]), 0, 1);
      const at = 3 * ((NR >> 1) * (NARC + 1) + i);
      x = lerp(leaf.P[at], leaf.P[at + 3], f);
      h = lerp(leaf.P[at + 2], leaf.P[at + 5], f);
    }
    const q = _p.set(x, 0, h).sub(d.center).multiplyScalar(scale).applyQuaternion(quat).add(pos);
    return { x: q.x - app.cameraBase.x, per: (2 * Math.tan((app.camera.fov * DEG) / 2) * (app.cameraBase.z - q.z)) / (app.height * z) };
  }

  /** Zoomed in: a spot of a page to the middle of the screen. */
  lookAt(page, u, v) {
    const side = this.sideWith(page);
    if (this.alone) this.side = side;
    this.setRest();
    const p = this.pageAt(side, this.zoomTarget);
    const k = this.worldPerPx(this.zoomTarget);
    this.panTarget.set(p.x + (u - 0.5) * p.w * k, p.y + (0.5 - v) * p.h * k);
    this.clampPan();
    this.panSoft = SOFT.slide;
    this.app.invalidate();
  }

  /** Every frame, before the view moves on: with one page, it goes along with the leaf. */
  steer() {
    const fl = this.riding;
    if (!fl) return;
    if (!this.flights.includes(fl) || this.zoomed || !this.solo) {
      this.riding = null;
      if (this.solo && !this.zoomed) this.home();
      return;
    }
    // (the finger's place over the book moves with the view: what it holds has to be told)
    if (fl.mode === 'drag') for (const p of this.pointers.values()) if (this.gesture && this.gesture.mode === 'turn') this.updateDrag(p.x, p.y);
    const c = Math.abs(this.rest.x);
    this.panTarget.set(c * Math.cos(Math.PI * clamp(fl.t, 0, 1)), this.rest.y);
    this.zoomTarget = this.rest.z;
    this.panSoft = SOFT.ride;
  }

  // =============================================================== from one page to the other by hand
  startSlide(g) {
    g.mode = 'slide';
    g.from = this.rest.x;
    this.riding = null;
  }

  slide(g, dx) {
    const c = Math.abs(this.rest.x);
    this.panTarget.set(clamp(g.from - dx * this.worldPerPx(this.rest.z), -c, c), this.rest.y);
    this.panSoft = SOFT.ride;
    this.app.invalidate();
  }

  endSlide(vx) {
    const c = Math.abs(this.rest.x);
    const way = this.panTarget.x / c; // −1 the left page … 1 the right
    const to = Math.abs(vx) > 350 ? (vx < 0 ? 1 : 0) : (this.side ? way > 0.4 : way > -0.4) ? 1 : 0;
    this.look(this.sideOf(this.s, to), to === this.side ? 0 : to ? 1 : -1);
  }

  // =============================================================== nearer and further
  /** After two fingers: on a page or on both, not somewhere between. */
  settleView() {
    if (!this.alone) return;
    const z = this.zoomTarget;
    const far = 1 + 0.6 * (this.alone - 1);
    if (!this.both) {
      if (z >= this.alone * 0.985) return this.seen();
      this.both = z < far;
      this.home();
    } else if (z > far) {
      this.both = false;
      this.side = this.sideOf(this.s, this.panTarget.x > 0 ? 1 : 0);
      this.setRest();
      if (!this.zoomed) this.home();
    }
    this.updateBar();
  }

  /** The zoom a step of `k` leads to; past the whole book or a page's own size, in or out, it stops there first. */
  zoomStep(k) {
    const z0 = this.zoomTarget;
    const z1 = clamp(z0 * k, 0.85, this.closest);
    if (this.alone) {
      if (!this.both && z1 < this.alone * 0.999) {
        if (z0 > this.alone * 1.001) return this.alone;
        this.both = true; // (from one page out: both)
        this.setRest();
        this.updateBar();
        return 1;
      }
      if (this.both && z1 >= this.alone) {
        this.both = false;
        this.side = this.sideOf(this.s, this.panTarget.x > 0 ? 1 : 0);
        this.setRest();
        this.updateBar();
        return this.alone;
      }
    }
    return (z0 > 1.001 && z1 < 1) || (z0 < 0.999 && z1 > 1) ? 1 : z1;
  }

  clampPan() {
    const { d, rest } = this;
    const s = this.root.scale.x;
    const z = this.zoomTarget;
    if (this.solo && z <= rest.z) {
      // at rest on the page; on the way out, toward the middle of both
      const k = clamp((z - 1) / (rest.z - 1), 0, 1);
      this.panTarget.set(rest.x * k, rest.y * k);
      return;
    }
    // Close up, as far as the book goes. That room opens little by little on the way in: a view in your hand must not leap.
    const from = this.solo ? rest : { z: 1, x: 0, y: 0 };
    const k = clamp((z / from.z - 1) * 4, 0, 1);
    const limX = this.halfWidth * s * Math.max(0, 1 - 0.6 / z) + 0.5;
    const limY = (d.Hc / 2) * s * Math.max(0, 1 - 0.75 / z) + 0.5;
    this.panTarget.x = clamp(this.panTarget.x, lerp(from.x, -limX, k), lerp(from.x, limX, k));
    this.panTarget.y = clamp(this.panTarget.y, lerp(from.y, -limY, k), lerp(from.y, limY, k));
  }

  toggleZoomAt(x, y) {
    this.dropPicked();
    if (this.zoomed) return this.home();
    const { app, d } = this;
    const hit = this.hitPage(x, y);
    if (this.alone && this.both) {
      this.both = false;
      this.side = this.sideOf(this.s, (hit ? hit.front : x > app.width / 2) ? 1 : 0);
      this.home();
      this.updateBar();
      return;
    }
    this.panSoft = SOFT.usual;
    if (this.solo) {
      this.fitText(x, y);
      return;
    }
    // Both pages: the one under the pointer as wide as the screen, with the line under the pointer staying where it is.
    const side = (hit ? hit.front : x > app.width / 2) ? 1 : 0;
    const s = this.root.scale.x;
    const p = this.pageAt(side, 1);
    this.zoomAround(x, y, this.zoomTarget, clamp((0.96 * app.width) / p.w, 1.4, 2.6), this.panTarget.clone());
    this.panTarget.x = (side ? 1 : -1) * (d.Wp / 2 + 0.1) * s;
    this.clampPan();
    app.invalidate();
  }

  /** From where to where the print goes across page n: { l, r } of its width, or null while that isn't known. */
  column(n, then = null) {
    const t = this.text && n ? this.text.words(n, then) : null;
    if (!t || !t.lines.length) return null;
    const l = Math.min(...t.lines.map((l) => l.x0));
    const r = Math.max(...t.lines.map((l) => l.x1));
    return r - l > 0.2 ? { l, r } : null;
  }

  /** One page in view: its text as wide as the screen, the line under the finger staying where it is. */
  fitText(x, y) {
    const n = this.pageHere();
    const z0 = this.zoomTarget;
    const pan0 = this.panTarget.clone();
    const { width: W } = this.app;
    let z1 = 0;
    const to = (c) => {
      // (as the page lies: near the spine it bends away, and the column looks narrower there)
      const [a, b] = c && !this.nearing ? [this.pagePx(n, c.l, 0.5), this.pagePx(n, c.r, 0.5)] : [];
      const w = a && b ? ((b[0] - a[0]) * z0) / this.zoom : 0;
      z1 = Math.min(4, z0 * (w ? clamp((0.95 * W) / w, 1.2, 1.7) : 1.35));
      this.zoomAround(x, y, z0, z1, pan0);
      if (w) {
        this.panTarget.x = this.pan.x + ((a[0] + b[0]) / 2 - W / 2) * this.worldPerPx();
        this.clampPan();
      }
      this.app.invalidate();
    };
    // (its words may only just be on their way)
    to(this.column(n, () => this.solo && this.pageHere() === n && this.zoomTarget === z1 && !this.pointers.size && to(this.column(n))));
  }

  /** The view is in your hand: it stays where it is, on its way or not, and from now on goes with the fingers. */
  holdView() {
    if (this.riding) return;
    this.zoomTarget = this.zoom;
    this.panTarget.copy(this.pan);
  }
  get nearing() {
    return Math.abs(this.zoom / this.zoomTarget - 1) > 0.002;
  }

  /** How the view moves to where it should be. True while it does. */
  moveView(dt, smooth) {
    const z0 = this.zoom;
    this.steer();
    const hand = !this.riding && this.gesture ? this.gesture.mode : '';
    if ((hand === 'pan' && !this.nearing) || (hand === 'pinch' && !this.gesture.hand)) {
      const moved = this.zoom !== this.zoomTarget || this.pan.x !== this.panTarget.x || this.pan.y !== this.panTarget.y;
      this.zoom = this.zoomTarget;
      this.pan.copy(this.panTarget);
      this.zoomV.v = this.panVX.v = this.panVY.v = 0;
      this.panSoft = SOFT.usual;
      return moved;
    }
    if (hand === 'pan') this.panSoft = SOFT.ride; // (still on its way in or out)
    this.zoom = smooth(this.zoom, this.zoomTarget, this.zoomV, 0.16, dt);
    this.pan.x = smooth(this.pan.x, this.panTarget.x, this.panVX, this.panSoft, dt);
    this.pan.y = smooth(this.pan.y, this.panTarget.y, this.panVY, this.panSoft, dt);
    const moves = Math.abs(this.zoom - z0) > 1e-5 || Math.abs(this.pan.x - this.panTarget.x) > 1e-4 || Math.abs(this.pan.y - this.panTarget.y) > 1e-4;
    if (!moves && !this.riding) this.panSoft = SOFT.usual;
    return moves;
  }
}
