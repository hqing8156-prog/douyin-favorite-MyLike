// Which page lies on which leaf.
//
// A PDF's pages go onto the leaves one after another, page 1 on the front of the first. But where page 1 is the book's
// cover it is printed on the outside of the front board (look.coverMode 'image'), and doesn't come again inside (under a
// picture of your own, coverMode 'own', it does: it would be nowhere else). What
// follows then lies as it does in a real book, which meta.from says, the page on the front of the first leaf:
//   1  every page is inside, the first too (a stamped cover; or you have written on page 1: that stays within reach)
//   3  page 2 is the cover's own back, pasted down inside the front board, and the leaves begin with page 3: so it is in
//      scanned books, and wherever the odd numbers in print stand on the PDF's odd pages
//   2  the leaves begin with page 2: a cover was put before a typeset book, whose odd pages are the PDF's even ones
// What was found out about a book is kept (meta.cut), so a cover can go in and out again.
//
// Places in a book (meta.spread, bookmarks, flagNames) say how many leaves lie on the left; when the pages move to other
// leaves, those are counted anew (relay).
//
// A book read from right to left lies in Folio's hand like any other, but begun at the other end: its last page is page 1
// here. One that Folio set itself (js/type) is made that way. A PDF isn't: meta.turned says how many pages the file has, and
// its page n is called turned + 1 − n (turnedDoc in pdfdoc.js; realPage). A cover printed outside is then the last page and
// left out of meta.pages. Odd pages lie on the left in such a book: meta.from is 0 (nothing on the front of the first leaf)
// where that takes a blank.

export const fromOf = (meta) => meta.from ?? 1;

/** What the PDF itself calls page n of a book that is read from its other end (and the other way round). */
export const realPage = (meta, n) => (meta.turned ? meta.turned + 1 - n : n);

/** The first page there is inside. */
export const firstInside = (from) => (from > 1 ? 2 : 1);

export const leavesOf = (pages, from = 1) => Math.max(1, Math.ceil((pages - from + 1) / 2));

/** Does page n lie on the right-hand side? */
export const onRight = (from, n) => (n - from) % 2 === 0;

/** How many leaves lie on the left where page n is open. */
export const spreadOf = (from, n) => Math.max(0, Math.floor((n - from + 1) / 2));

/** The pages open there: { left, right }, null where there is none. */
export function pagesAt(from, pages, s) {
  const l = 2 * s + from - 1;
  return { left: l >= firstInside(from) && l <= pages ? l : null, right: l + 1 >= firstInside(from) && l + 1 <= pages ? l + 1 : null };
}

/** The page a place is called by: the left-hand one; at the very front the first there is. */
export const pageOf = (from, pages, s) => Math.min(pages, Math.max(firstInside(from), 2 * s + from - 1));

/** How far a book has been read: the last page seen (0: not begun). One read from right to left begins at the other end. */
export function readTo(meta) {
  if (meta.rtl) return meta.spread == null || meta.spread >= startOf(meta) ? 0 : meta.pages - pageOf(fromOf(meta), meta.pages, meta.spread) + 1;
  return meta.spread ? pageOf(fromOf(meta), meta.pages || 1, meta.spread) : 0;
}

/** Where a book that hasn't been read yet is opened. */
export const startOf = (meta) => (meta.turned ? spreadOf(fromOf(meta), meta.pages) : meta.rtl ? leavesOf(meta.pages, fromOf(meta)) : 0);

/** Is page 1 on the outside, and not a page inside as well? */
const outside = (meta) => !!meta.look && meta.look.coverMode === 'image' && meta.turned > 1 && meta.cut !== 1;
/** How many pages there are inside a book read from the other end. */
export const pagesFor = (meta) => (meta.turned ? meta.turned - +outside(meta) : meta.pages);

/** What `from` should be, by the cover it has. */
export function fromFor(meta) {
  if (meta.turned) {
    // (its odd pages on the left; where a cover was put before a typeset book, the even ones)
    const odd = meta.turned % 2 === 1;
    return meta.cut === 2 && outside(meta) ? +odd : +!odd;
  }
  if (!meta.look || meta.look.coverMode !== 'image' || !(meta.pages > 1)) return 1;
  return Math.min(meta.pages, meta.cut || 3); // (as pages have always faced each other, until more is known)
}

/** The place s, counted for leaves that begin with page `to` instead of `from`: where the same even page is open. */
export function moved(s, from, to) {
  const l = 2 * s + from - 1;
  return spreadOf(to, l % 2 ? l + 1 : l);
}

/** Lay a book's pages on the leaves anew: its places go with the pages. */
export function relay(meta, to) {
  const from = fromOf(meta);
  if (to === from) return false;
  if (meta.spread && meta.side != null) {
    // (one page at a time: exactly that page)
    const n = Math.max(firstInside(to), 2 * meta.spread + from - 1 + meta.side);
    meta.spread = spreadOf(to, n);
    meta.side = onRight(to, n) ? 1 : 0;
  } else if (meta.spread) meta.spread = moved(meta.spread, from, to);
  if (meta.back) meta.back = { ...meta.back, s: moved(meta.back.s, from, to), spot: null };
  if (meta.bookmarks) meta.bookmarks = [...new Set(meta.bookmarks.map((s) => moved(s, from, to)))].sort((a, b) => a - b);
  if (meta.mylikeFav != null) meta.mylikeFav = moved(meta.mylikeFav, from, to);
  if (meta.flagNames) meta.flagNames = Object.fromEntries(Object.entries(meta.flagNames).map(([s, name]) => [moved(+s, from, to), name]));
  if ((to - from) % 2) delete meta.inner; // (the other side of every page is at the spine now: to be measured again)
  if (to === 1) delete meta.from;
  else meta.from = to;
  return true;
}
