// MyLike controls inside Folio's own pills (text works, double-page mode).
//
// In MyLike the Folio reader is layered over the whole player, so the player's
// footer (previous / play / next, background music, like, favorite, comments)
// is hidden behind it. This adds those controls to Folio's top bar and bottom
// tray, sends button presses to the app and mirrors the state the app sends:
//
//   host → here: { type: 'mylike:chrome', workId, state }  (state null while a work loads)
//   here → host: { type: 'mylike:action', workId, action, value? }
//
// The double-page reader steps only between text works of the queue, so the
// app's previous / next are text works, not the player's plain queue order.
// The writing tools (pen, pencil, highlighters, eraser, undo, the reading
// glass) are hidden: the tray keeps page turning. Folio's own bookmark pill
// keeps its page-bookmark toggle; the platform favorite is a star pill in the
// bottom tray beside like and comments (a click runs the app's favorite action,
// a right click picks a folder).
import { fill } from './ui-common.js';

const host = window.parent !== window ? window.parent : null;
const post = (message) => host && host.postMessage(message, '*');

const style = document.createElement('style');
style.textContent = `
#tray .tray-tools,
#rb-hand,
#rb-undo,
#rb-redo,
#rb-mag,
#tray-mini {
  display: none !important;
}
body[data-mode='shelf'] .my-reading {
  display: none !important;
}
/* 应用里的 3D 书架视图：保留 Folio 原版顶栏（全部书籍 / 搜索 / 整理书架 / 灯光 / 设置），
   只有本地视频夹的书架（宿主 mylike:shelf canAdd=true，body[data-shelf-add='1']）才有
   “添加书籍”——其他书架不给往 Folio 库里添外部文件的入口。空书架的 Folio 占位按钮
   （含“添加书籍”）同样只在本地视频夹保留，其他书架显示应用自己的空提示。 */
body[data-mode='shelf']:not([data-shelf-add='1']) #add-btn {
  display: none !important;
}
body[data-mode='shelf']:not([data-shelf-add='1']) #empty {
  display: none !important;
}
/* 应用自己的“返回列表”悬浮在左上角，顶栏左侧让出它的位置。 */
body[data-mode='shelf'] #bar {
  padding-left: calc(var(--l) + 12px + 116px);
}
/* The transport pill stands at the bottom-left, clear of Folio's centred bottom tray. */
#my-transport {
  position: fixed;
  left: calc(var(--l) + 12px);
  bottom: calc(var(--b) + 10px);
  z-index: 11;
  display: flex;
  align-items: center;
  height: 62px;
  padding: 0 8px;
  border-radius: 24px;
  background: var(--panel);
  box-shadow: var(--lift);
  transition:
    opacity 0.28s ease,
    transform 0.34s cubic-bezier(0.3, 0.9, 0.3, 1);
}
body[data-mode='reading'][data-chrome='hidden'] #my-transport {
  opacity: 0;
  pointer-events: none;
  transform: translateY(18px) scale(0.94);
}
body[data-chrome='hidden'] #my-transport * {
  pointer-events: none;
}
@media (max-width: 640px) {
  #my-transport {
    bottom: calc(var(--b) + 78px);
  }
}
.my-count {
  padding: 0 8px 0 2px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  color: var(--text2);
  white-space: nowrap;
}
.tray-mylike {
  display: flex;
  align-items: center;
  margin-left: 6px;
}
#my-like[aria-pressed='true'] {
  color: var(--flag);
}
#my-like[aria-pressed='true'] svg {
  fill: currentColor;
}
#my-fav[aria-pressed='true'] {
  color: var(--flag);
}
#my-fav[aria-pressed='true'] svg {
  fill: currentColor;
}
#my-comments[aria-pressed='true'] {
  background: var(--fill2);
}
#my-music-pop {
  width: 266px;
  padding: 8px 14px 10px;
}
.my-music-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 14px;
}
.my-music-head .ib {
  min-width: 38px;
  height: 38px;
  border-radius: 19px;
}
.my-music-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.my-music-row .sl {
  flex: 1;
  min-width: 0;
}
.my-music-time {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--text2);
  white-space: nowrap;
}
`;
document.head.append(style);

const svg = (body) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICON = {
  prev: svg('<path d="M19 6v12l-9-6z"/><path d="M5.6 5.8v12.4"/>'),
  next: svg('<path d="M5 6v12l9-6z"/><path d="M18.4 5.8v12.4"/>'),
  play: svg('<path d="M8 5.2v13.6L19 12z" fill="currentColor" stroke-width="1.4"/>'),
  pause: svg('<path d="M8.4 5.4v13.2M15.6 5.4v13.2" stroke-width="2.4"/>'),
  music: svg('<path d="M9.6 17.4V6.2l8.6-1.8v11.2"/><circle cx="7.2" cy="17.4" r="2.4"/><circle cx="15.8" cy="15.6" r="2.4"/>'),
  like: svg('<path d="M12 19.4S4.6 15 4.6 9.7A4.2 4.2 0 0 1 12 7.2a4.2 4.2 0 0 1 7.4 2.5c0 5.3-7.4 9.7-7.4 9.7z"/>'),
  fav: svg('<path d="M12 3.8l2.6 5.2 5.8.9-4.2 4.1 1 5.8L12 17l-5.2 2.8 1-5.8-4.2-4.1 5.8-.9z"/>'),
  comments: svg('<path d="M4.6 6.4a2 2 0 0 1 2-2h10.8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6.8L6.2 19.8v-3.4h-.4a2 2 0 0 1-2-2z"/>'),
  volume: svg('<path d="M4.8 9.6h3.4l4.2-3.6v12l-4.2-3.6H4.8z"/><path d="M15.8 9.2a4 4 0 0 1 0 5.6M18.2 6.8a7.4 7.4 0 0 1 0 10.4"/>'),
  mute: svg('<path d="M4.8 9.6h3.4l4.2-3.6v12l-4.2-3.6H4.8z"/><path d="M16 9.4l5 5.2M21 9.4l-5 5.2"/>'),
};

const clock = (value) => `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, '0')}`;

function button(id, label, icon) {
  const b = document.createElement('button');
  b.type = 'button';
  b.id = id;
  b.className = 'ib my-reading';
  b.setAttribute('aria-label', label);
  b.title = label;
  b.innerHTML = icon;
  return b;
}

// —— the transport pill, bottom-left: previous text work, play/pause, next text work, position
const prevBtn = button('my-prev', '上一条文字作品', ICON.prev);
const playBtn = button('my-play', '播放背景音乐', ICON.play);
const nextBtn = button('my-next', '下一条文字作品', ICON.next);
prevBtn.disabled = true;
playBtn.disabled = true;
nextBtn.disabled = true;
const count = document.createElement('span');
count.id = 'my-count';
count.className = 'my-count my-reading';
count.setAttribute('aria-live', 'polite');
const transport = document.createElement('div');
transport.id = 'my-transport';
transport.className = 'my-reading';
transport.setAttribute('role', 'group');
transport.setAttribute('aria-label', '文字作品播放');
transport.append(prevBtn, playBtn, nextBtn, count);
document.body.append(transport);

// —— the bottom tray, beside the page turner: music, like, favorite (a star), comments
const musicBtn = button('my-music', '背景音乐设置', ICON.music);
musicBtn.setAttribute('aria-haspopup', 'dialog');
musicBtn.setAttribute('aria-expanded', 'false');
musicBtn.hidden = true;
const likeBtn = button('my-like', '取消当前点赞', ICON.like);
likeBtn.hidden = true;
const favBtn = button('my-fav', '收藏当前作品（右键选择收藏夹）', ICON.fav);
favBtn.hidden = true;
const commentsBtn = button('my-comments', '查看评论', ICON.comments);
commentsBtn.hidden = true;
const trayGroup = document.createElement('div');
trayGroup.className = 'tray-mylike my-reading';
trayGroup.setAttribute('role', 'group');
trayGroup.setAttribute('aria-label', '作品');
trayGroup.append(musicBtn, likeBtn, favBtn, commentsBtn);
document.getElementById('tray')?.querySelector('.tray-pages')?.after(trayGroup);

// —— the background music panel (volume, mute, progress), in Folio's popover style
const pop = document.createElement('div');
pop.id = 'my-music-pop';
pop.className = 'pop';
pop.hidden = true;
pop.tabIndex = -1;
pop.setAttribute('role', 'dialog');
pop.setAttribute('aria-label', '背景音乐设置');
pop.innerHTML = `
  <div class="my-music-head">
    <span>背景音乐</span>
    <button type="button" class="ib" id="my-music-mute" aria-pressed="false" aria-label="静音背景音乐" title="静音背景音乐">${ICON.volume}</button>
  </div>
  <div class="my-music-row">
    <div class="sl"><input type="range" id="my-music-seek" min="0" max="1" step="0.1" value="0" aria-label="音乐进度" title="音乐进度" style="--v:0"></div>
    <span class="my-music-time" id="my-music-time"></span>
  </div>
  <div class="my-music-row">
    <div class="sl"><input type="range" id="my-music-volume" min="0" max="1" step="0.05" value="0.7" aria-label="背景音乐音量" title="背景音乐音量" style="--v:0.7"></div>
  </div>`;
document.body.append(pop);
const muteBtn = pop.querySelector('#my-music-mute');
const seekRange = pop.querySelector('#my-music-seek');
const timeEl = pop.querySelector('#my-music-time');
const volRange = pop.querySelector('#my-music-volume');
fill(volRange);
fill(seekRange);

// —— Folio's own UI object (popovers etc.), once the app is ready
let ui = window.folio?.ui || null;

// —— legacy favorite bookmark (`meta.mylikeFav`)
//
// An earlier build wrote the platform favorite as a page bookmark in the book
// (a red strip on the spread it was saved at). The favorite now has its own
// star pill and Folio's bookmark pill is left to Folio; when a book opens, any
// bookmark left behind by the old build is taken out again, without touching
// the user's own bookmarks.
let legacyBusy = false;
let legacyPending = false;

async function dropLegacyFavBookmark() {
  const reader = window.folio?.reader;
  if (!reader || !reader.isOpen || !reader.meta) return;
  const meta = reader.meta;
  if (typeof meta.mylikeFav !== 'number') return;
  const fav = meta.mylikeFav;
  delete meta.mylikeFav;
  if (Array.isArray(meta.bookmarks) && meta.bookmarks.includes(fav)) {
    meta.bookmarks = meta.bookmarks.filter((n) => n !== fav);
  }
  if (meta.flagNames && Object.prototype.hasOwnProperty.call(meta.flagNames, fav)) {
    const names = { ...meta.flagNames };
    delete names[fav];
    if (Object.keys(names).length) meta.flagNames = names;
    else delete meta.flagNames;
  }
  const store = await import('./store.js');
  await store.putBook(meta).catch(() => {});
  if (window.folio?.reader?.meta === meta && window.folio.reader.isOpen) {
    window.folio.reader.syncFlags();
    window.folio.reader.updateBar();
  }
}

function dropLegacySoon() {
  if (legacyBusy) {
    legacyPending = true;
    return;
  }
  legacyBusy = true;
  dropLegacyFavBookmark()
    .catch(() => {})
    .finally(() => {
      legacyBusy = false;
      if (legacyPending) {
        legacyPending = false;
        dropLegacySoon();
      }
    });
}

// Folio's updateReaderBar runs whenever a book opens or is re-set: the moment
// its meta is there to be cleaned.
let barWrapped = false;
function wrapReaderBar() {
  const uiObj = window.folio?.ui;
  if (barWrapped || !uiObj || typeof uiObj.updateReaderBar !== 'function') return;
  barWrapped = true;
  const orig = uiObj.updateReaderBar.bind(uiObj);
  uiObj.updateReaderBar = (s) => {
    orig(s);
    dropLegacySoon();
  };
}

// The transport pill keeps Folio's chrome awake the way its own bars do (ui.js).
let chromeBound = false;
function holdChrome() {
  const uiObj = window.folio?.ui;
  if (chromeBound || !uiObj) return;
  chromeBound = true;
  transport.addEventListener('pointerdown', () => uiObj.pokeChrome());
  transport.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'mouse') uiObj.chromeHover = true;
  });
  transport.addEventListener('pointerleave', () => {
    uiObj.chromeHover = false;
    if (uiObj.reading) uiObj.pokeChrome(1800);
  });
}

window.addEventListener('folio:ready', () => {
  if (window.folio?.ui) ui = window.folio.ui;
  wrapReaderBar();
  holdChrome();
  dropLegacySoon();
});
if (ui) {
  wrapReaderBar();
  holdChrome();
  dropLegacySoon();
}

function shutMusic() {
  if (pop.hidden) return;
  if (ui?.popped?.id === 'my-music-pop') ui.shut('my-music-pop');
  else {
    pop.hidden = true;
    musicBtn.setAttribute('aria-expanded', 'false');
  }
}

// Keys the app owns before Folio or the bridge sees them:
// - Escape closes the music panel (the bridge turns Escape into "back").
// - Up / down arrows step between text works (left / right arrows keep turning Folio's pages,
//   and B keeps toggling Folio's own page bookmark).
window.addEventListener(
  'keydown',
  (event) => {
    if (event.key === 'Escape') {
      if (pop.hidden) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      shutMusic();
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
    )
      return;
    const app = window.folio;
    const reader = app?.reader;
    if (!reader || !reader.isOpen || reader.phase !== 'reading') return;
    if ((ui || app.ui)?.panelMode) return; // Folio's own panels (Aa, contents…) keep the keys
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    act(event.key === 'ArrowUp' ? 'previousText' : 'nextText');
  },
  true
);

// The wheel over the book turns Folio's leaves; on the desk around the book it steps between
// text works instead (the app's own wheel navigation for the other views).
//
// A step is not instant: the host fetches the next work and Folio puts the old book away
// before the new one lies open (`reader` is not `reading` all that while). The wheel stays
// live through that gap: what is scrolled meanwhile is queued and taken as soon as the new
// book is open, so a quick spin steps on instead of being swallowed.
const OUT_STEP = 24; // px of wheel travel that makes one step (a mouse notch is ~100, a touchpad 1–10 an event)
const OUT_IDLE = 300; // ms without a wheel event: the gesture is over
const OUT_WAIT = 360; // ms between two steps: one gesture moves one work
const OUT_SWITCH_MAX = 5000; // ms: a step whose book never opens is given up
let outAcc = 0;
let outReset = 0;
let outLast = 0;
let outSettle = 0;
let outQueued = 0;
let outSwitching = false;
let outSince = 0;
let outFrom = '';
let outPoll = 0;

const outReady = () => {
  const reader = window.folio && window.folio.reader;
  return !!(reader && reader.isOpen && reader.phase === 'reading');
};

/** Step to the next (dir > 0) or previous text work and wait until its book is open. */
function outStep(dir) {
  clearTimeout(outSettle);
  outSwitching = true;
  outSince = outLast = performance.now();
  outAcc = 0;
  outQueued = 0;
  outFrom = currentWorkId;
  act(dir > 0 ? 'nextText' : 'previousText');
  outWatch();
}

function outWatch() {
  clearTimeout(outPoll);
  const check = () => {
    if (!outSwitching) return;
    if (performance.now() - outSince > OUT_SWITCH_MAX) {
      // The next work never came open (the queue ends here, or its body failed): stop waiting.
      outSwitching = false;
      outQueued = 0;
      return;
    }
    if (!outReady() || !currentWorkId || currentWorkId === outFrom) {
      outPoll = setTimeout(check, 80);
      return;
    }
    outSwitching = false;
    if (Math.abs(outQueued) >= OUT_STEP) outStep(outQueued > 0 ? 1 : -1);
    else outQueued = 0;
  };
  outPoll = setTimeout(check, 80);
}

/** One of the neighbour buttons: the same step as the wheel's. */
function outRequest(dir) {
  if (outSwitching) outQueued = dir * OUT_STEP;
  else outStep(dir);
}

/** Make a step from what the wheel has gathered, waiting out the cooldown without losing it. */
function outSettleNow() {
  clearTimeout(outSettle);
  if (outSwitching || Math.abs(outAcc) < OUT_STEP) return;
  const wait = OUT_WAIT - (performance.now() - outLast);
  if (wait > 0) {
    outSettle = setTimeout(outSettleNow, wait + 1);
    return;
  }
  outStep(outAcc > 0 ? 1 : -1);
}

window.addEventListener(
  'wheel',
  (event) => {
    if (event.ctrlKey || event.metaKey) return; // ctrl+wheel / pinch zooms the book
    const app = window.folio;
    const reader = app?.reader;
    if (!reader) return;
    const ready = reader.isOpen && reader.phase === 'reading';
    if (!ready && !outSwitching) return; // the shelf, or a book not open: Folio's own wheel
    if (ready && reader.zoomed) return; // zoomed in, Folio pans the page with the wheel
    if (event.deltaX === 0 && event.deltaY === 0) return;
    const target = event.target;
    if (target instanceof Element && target.closest('.pop, #panel, #bar, #tray, #note-in, #my-transport')) return;
    if (ready && reader.hitBook(event.clientX, event.clientY)) return; // on the book: Folio turns a leaf
    event.preventDefault();
    event.stopImmediatePropagation();
    const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
    const d = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * unit;
    clearTimeout(outReset);
    outReset = setTimeout(() => (outAcc = 0), OUT_IDLE);
    if (outSwitching) {
      // The next work is on its way: keep the intent and take it once the book is open.
      outQueued += d;
      return;
    }
    outAcc += d;
    outSettleNow();
  },
  { capture: true, passive: false }
);

// —— messages
let currentWorkId = '';

function act(action, value) {
  const message = { type: 'mylike:action', action };
  if (typeof value === 'number' && Number.isFinite(value)) message.value = value;
  if (currentWorkId) message.workId = currentWorkId;
  post(message);
}

function apply(state) {
  const has = !!state;
  prevBtn.disabled = !has || state.prevIndex == null;
  const prevLabel =
    has && state.prevIndex != null
      ? `上一条文字作品：${state.prevTitle || '未命名作品'}`
      : '没有上一条文字作品';
  prevBtn.title = prevLabel;
  prevBtn.setAttribute('aria-label', prevLabel);
  nextBtn.disabled = !has || state.nextIndex == null;
  const nextLabel =
    has && state.nextIndex != null
      ? `下一条文字作品：${state.nextTitle || '未命名作品'}`
      : '没有下一条文字作品';
  nextBtn.title = nextLabel;
  nextBtn.setAttribute('aria-label', nextLabel);
  count.textContent = has && state.textTotal > 1 ? `${state.textPosition || 1} / ${state.textTotal}` : '';

  const playing = has && !!state.playing;
  playBtn.disabled = !has || !state.hasMusic;
  playBtn.setAttribute('aria-pressed', String(playing));
  playBtn.innerHTML = playing ? ICON.pause : ICON.play;
  playBtn.title = !has || !state.hasMusic ? '本作品没有背景音乐' : playing ? '暂停背景音乐' : '播放背景音乐';
  playBtn.setAttribute('aria-label', playBtn.title);

  const showMusic = has && !!state.hasMusic;
  musicBtn.hidden = !showMusic;
  if (!showMusic) shutMusic();

  likeBtn.hidden = !has || !state.canUnlike;
  likeBtn.disabled = has && !!state.unlikeBusy;
  likeBtn.setAttribute('aria-pressed', String(has && !!state.liked));
  likeBtn.title = '取消当前点赞（需确认）';

  favBtn.hidden = !has || !state.canFavorite;
  favBtn.disabled = has && !!state.favoriteDisabled;
  favBtn.setAttribute('aria-pressed', String(has && !!state.collected));
  const favLabel =
    has && state.collected ? '取消当前收藏（右键选择收藏夹）' : '收藏当前作品（右键选择收藏夹）';
  favBtn.title = favLabel;
  favBtn.setAttribute('aria-label', favLabel);

  commentsBtn.hidden = !has || !state.canComments;
  commentsBtn.setAttribute('aria-pressed', String(has && !!state.commentsOpen));
  commentsBtn.title = has && state.commentsOpen ? '关闭评论' : '查看评论';

  if (!has) {
    volRange.value = '0';
    fill(volRange);
    seekRange.disabled = true;
    seekRange.value = '0';
    fill(seekRange);
    timeEl.textContent = '';
    return;
  }
  const muted = !!state.musicMuted;
  muteBtn.setAttribute('aria-pressed', String(muted));
  muteBtn.innerHTML = muted ? ICON.mute : ICON.volume;
  muteBtn.title = muted ? '恢复背景音乐音量' : '静音背景音乐';
  muteBtn.setAttribute('aria-label', muteBtn.title);
  if (document.activeElement !== volRange) {
    volRange.value = String(Math.max(0, Math.min(1, Number(state.musicVolume) || 0)));
    fill(volRange);
  }
  const duration = Math.max(0, Math.min(86400, Number(state.musicDuration) || 0));
  const time = Math.max(0, Number(state.musicTime) || 0);
  seekRange.max = String(Math.max(1, duration));
  seekRange.disabled = duration <= 0;
  if (document.activeElement !== seekRange) {
    seekRange.value = String(Math.min(time, Math.max(1, duration)));
    fill(seekRange);
  }
  timeEl.textContent = duration > 0 ? `${clock(time)} / ${clock(duration)}` : '';
}

window.addEventListener('message', (event) => {
  if (!host || event.source !== host) return;
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'mylike:chrome') {
    if (typeof data.workId === 'string' && data.workId) currentWorkId = data.workId;
    apply(data.state || null);
    dropLegacySoon();
  }
});

// —— button presses
prevBtn.addEventListener('click', () => outRequest(-1));
nextBtn.addEventListener('click', () => outRequest(1));
playBtn.addEventListener('click', () => act('playPause'));
likeBtn.addEventListener('click', () => act('unlike'));
favBtn.addEventListener('click', () => {
  if (favBtn.disabled) return;
  act('favorite');
});
favBtn.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  if (favBtn.disabled) return;
  act('favoriteFolders');
});
commentsBtn.addEventListener('click', () => act('comments'));
muteBtn.addEventListener('click', () => act('musicMute'));
volRange.addEventListener('input', () => {
  fill(volRange);
  act('musicVolume', Number(volRange.value));
});
seekRange.addEventListener('input', () => {
  fill(seekRange);
  act('musicSeek', Number(seekRange.value));
});
musicBtn.addEventListener('click', () => {
  if (!ui) return;
  if (!pop.hidden) {
    ui.shut('my-music-pop');
    return;
  }
  if (ui.pop('my-music-pop', true)) {
    ui.placePop();
    pop.focus({ preventScroll: true });
  }
});
// A click on the page or another pill closes the panel (Folio's own popovers do the same).
document.addEventListener(
  'pointerdown',
  (event) => {
    if (pop.hidden) return;
    const target = event.target;
    if (target instanceof Node && (pop.contains(target) || musicBtn.contains(target))) return;
    shutMusic();
  },
  true
);
