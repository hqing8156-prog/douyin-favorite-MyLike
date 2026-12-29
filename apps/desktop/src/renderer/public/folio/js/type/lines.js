// A paragraph into lines, all of them weighed together (Knuth and Plass): not each line filled as it comes, but the breaks
// that leave the spaces most alike over the whole paragraph. The type itself may give a hair, a hundredth and a half either
// way, before the spaces do.
//
// A paragraph is a row of items:
//   box      { w, … }
//   space    { s: 1, w, y (may grow), z (may shrink) }
//   break    { p: penalty, w: what is added if the line ends here (a hyphen), h: it is a hyphen }
// The last items end it: a space that grows without limit and a break that must be taken.

const FORCED = -10000;
const NEVER = 10000;

/**
 * @returns [{ a, b, r }] lines: items a … b (b: the break it ends with), r: how far the spaces are stretched (> 0) or shrunk,
 *   as a share of what they may; or null if it can't be done within `most`.
 */
function solve(items, widthOf, { most, give, hyphen, loose = 0, last = 0 }) {
  const n = items.length;
  const W = new Float64Array(n + 1);
  const Y = new Float64Array(n + 1);
  const Z = new Float64Array(n + 1);
  const T = new Float64Array(n + 1); // (type alone, which gives a little)
  const F = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const it = items[i];
    const br = it.p !== undefined;
    W[i + 1] = W[i] + (br ? 0 : it.w);
    Y[i + 1] = Y[i] + (it.s ? (it.f ? 0 : it.y) : 0);
    F[i + 1] = F[i] + (it.s && it.f ? 1 : 0);
    Z[i + 1] = Z[i] + (it.s ? it.z : 0);
    T[i + 1] = T[i] + (it.s || br ? 0 : it.w);
  }
  // where a line that starts after break i begins
  const from = (i) => {
    let k = i + 1;
    while (k < n && (items[k].s || (items[k].p !== undefined && items[k].p > FORCED))) k++;
    return k;
  };
  let active = [{ at: -1, start: 0, line: 0, fit: 1, dem: 0, h: 0, prev: null }];
  for (let i = 0; i < n; i++) {
    const it = items[i];
    const isBreak = it.p !== undefined ? it.p < NEVER : it.s && i > 0 && !items[i - 1].s && items[i - 1].p === undefined;
    if (!isBreak) continue;
    const forced = it.p === FORCED;
    const best = new Map();
    const keep = [];
    for (const a of active) {
      const len = widthOf(a.line);
      let w = W[i] - W[a.start] + (it.p !== undefined ? it.w || 0 : 0);
      if (a.start < n) w -= items[a.start].hl || 0;
      const lastBox = items[i - 1];
      w -= it.h ? it.hr || 0 : (lastBox && lastBox.hr) || 0;
      const bend = give * (T[i] - T[a.start]);
      let r = 0;
      if (w < len) {
        const y = Y[i] - Y[a.start] + bend;
        r = F[i] - F[a.start] > 0 ? 0 : y > 0 ? (len - w) / y : 1e6;
      } else if (w > len) {
        const z = Z[i] - Z[a.start] + bend;
        r = z > 0 ? (len - w) / z : -1e6;
      }
      if (r < -1 || forced) {
        if (r < -1 && !forced) continue; // (too full: this start is done with)
      } else keep.push(a);
      if (r < -1 || r > most) continue;
      const bad = 100 * Math.abs(r) ** 3;
      const p = it.p ?? 0;
      let d = (1 + bad) ** 2;
      if (p > 0) d = (1 + bad + p) ** 2;
      else if (p > FORCED) d -= p * p;
      if (it.h && a.h) d += hyphen * hyphen * 3 * a.h; // (two hyphens running, three …)
      const fit = r < -0.5 ? 0 : r <= 0.5 ? 1 : r <= 1 ? 2 : 3;
      if (Math.abs(fit - a.fit) > 1) d += 3000;
      if (forced && last && i === n - 1 && a.line) {
        // (a last line shorter than the indent of the next looks like a hole)
        if (w < last) d += 6000 * (1 - w / last) + 800;
      }
      const node = { at: i, start: from(i), line: a.line + 1, fit, dem: a.dem + d, h: it.h ? a.h + 1 : 0, r, prev: a };
      const key = loose || forced ? node.line * 8 + fit : fit + 8 * (node.line % 64) * (widthOf.steady ? 0 : 1);
      const b = best.get(key);
      if (!b || node.dem < b.dem) best.set(key, node);
    }
    active = forced ? [] : keep;
    for (const x of best.values()) active.push(x);
    if (!active.length) return null;
    if (active.length > 60) {
      active.sort((x, y) => x.dem - y.dem);
      active.length = 60;
    }
  }
  const ends = active.filter((a) => a.at === n - 1);
  if (!ends.length) return null;
  let pick = ends.reduce((x, y) => (y.dem < x.dem ? y : x));
  if (loose) {
    const aim = pick.line + loose;
    const c = ends.filter((a) => a.line === aim);
    if (!c.length) return null;
    pick = c.reduce((x, y) => (y.dem < x.dem ? y : x));
  }
  const out = [];
  for (let a = pick; a.prev; a = a.prev) out.push({ a: a.prev.start, b: a.at, r: a.r });
  out.dem = pick.dem;
  return out.reverse();
}

/** The lines of a paragraph; always an answer, if need be with wide spaces. `loose`: that many lines more or fewer (or null). */
export function breakLines(items, widthOf, o = {}) {
  const opt = { most: 2.2, give: 0.015, hyphen: 60, ...o };
  if (o.loose) return solve(items, widthOf, { ...opt, most: 2.6 });
  return solve(items, widthOf, opt) || solve(items, widthOf, { ...opt, most: 6 }) || solve(items, widthOf, { ...opt, most: 40 }) || fill(items, widthOf);
}

/** Line by line, as it comes: for a word longer than a line, and for text that isn't justified. */
export function fill(items, widthOf) {
  const out = [];
  let a = 0;
  while (a < items.length) {
    const len = widthOf(out.length);
    let w = 0;
    let b = -1;
    let i = a;
    for (; i < items.length; i++) {
      const it = items[i];
      if (it.p !== undefined) {
        if (it.p === FORCED) {
          b = b >= 0 && w > len ? b : i;
          break;
        }
        if (it.p < NEVER && (w + (it.w || 0) <= len || b < 0)) b = i;
        if (b === i && w > len) break; // (longer than the line, whatever is done: at least only that)
        continue;
      }
      if (it.s && i > a && (w <= len || b < 0)) b = i;
      if (b === i && w > len) break;
      w += it.w;
      if (w > len && b >= 0) break;
    }
    if (b < 0) b = Math.min(i, items.length - 1);
    out.push({ a, b, r: 0 });
    a = b + 1;
    while (a < items.length && (items[a].s || (items[a].p !== undefined && items[a].p > FORCED))) a++;
  }
  return out;
}
export { FORCED, NEVER };
