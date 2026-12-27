// A PDF that opens without a password may still be encrypted (its maker only limited what may be done with it). pdf-lib
// can't read such a file: what it wrote back was the scrambled contents under a key that no longer fits. Here it is
// unscrambled while pdf-lib reads it, so that a copy with your marks can be written. Only with the empty password, the one
// any reader opens the file with: one that asks for a password never gets into the library.
//
// The standard security handler, ISO 32000-2, 7.6: RC4 and AES-128 (V 1, 2, 4), AES-256 (V 5).

const PAD = Uint8Array.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08, 0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

// ------------------------------------------------------------------ the ciphers
const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const same = (a, b, n) => {
  if (a.length < n || b.length < n) return false;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
};

const SHIFT = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const SINES = Uint32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
/** (The browser's own crypto has no MD5, which the older kinds are keyed with.) */
function md5(data) {
  const size = ((data.length + 8) >> 6) + 1;
  const all = new Uint8Array(size * 64);
  all.set(data);
  all[data.length] = 0x80;
  const v = new DataView(all.buffer);
  v.setUint32(size * 64 - 8, data.length << 3, true);
  v.setUint32(size * 64 - 4, data.length >>> 29, true);
  let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let at = 0; at < all.length; at += 64) {
    let [a, b, c, d] = [a0, b0, c0, d0];
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      let f;
      let g;
      if (round === 0) [f, g] = [(b & c) | (~b & d), i];
      else if (round === 1) [f, g] = [(d & b) | (~d & c), (5 * i + 1) & 15];
      else if (round === 2) [f, g] = [b ^ c ^ d, (3 * i + 5) & 15];
      else [f, g] = [c ^ (b | ~d), (7 * i) & 15];
      const x = (a + f + SINES[i] + v.getUint32(at + g * 4, true)) | 0;
      const s = SHIFT[round * 4 + (i & 3)];
      [a, d, c, b] = [d, c, b, (b + ((x << s) | (x >>> (32 - s)))) | 0];
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  const out = new Uint8Array(16);
  const o = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((x, i) => o.setInt32(i * 4, x, true));
  return out;
}

function rc4(key, data) {
  const s = Uint8Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = new Uint8Array(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

const aesKey = (key) => crypto.subtle.importKey('raw', key, 'AES-CBC', false, ['encrypt', 'decrypt']);
/** AES-CBC, whole blocks as they are. */
async function aesEncrypt(key, iv, data) {
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, await aesKey(key), data));
  return out.subarray(0, data.length); // (less the block of padding)
}
async function aesDecrypt(key, iv, data) {
  if (!data.length) return data;
  // (the browser insists on padding: a block of it is put after the last one, and taken off again by the browser)
  const k = await aesKey(key);
  const more = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: data.slice(-16) }, k, new Uint8Array(0));
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, k, join(data, new Uint8Array(more))));
}
/** As a PDF keeps it: the starting block first, padding at the end. */
async function aesOpen(key, data) {
  const whole = data.length - (data.length % 16);
  if (whole < 32) return new Uint8Array(0);
  const out = await aesDecrypt(key, data.slice(0, 16), data.slice(16, whole));
  const pad = out[out.length - 1];
  return pad >= 1 && pad <= 16 ? out.slice(0, -pad) : out;
}

const sha = async (bits, data) => new Uint8Array(await crypto.subtle.digest(`SHA-${bits}`, data));
/** Revision 6's hash (algorithm 2.B), for an empty user password. */
async function hardHash(salt) {
  let k = await sha(256, salt);
  for (let i = 0, last = 0; i < 64 || last > i - 32; i++) {
    const block = join(...Array(64).fill(k));
    const e = await aesEncrypt(k.slice(0, 16), k.slice(16, 32), block);
    let sum = 0;
    for (let n = 0; n < 16; n++) sum += e[n];
    k = await sha([256, 384, 512][sum % 3], e);
    last = e[e.length - 1];
  }
  return k.slice(0, 32);
}

// ------------------------------------------------------------------ the file's key
class Locked extends Error {
  constructor() {
    super('its protection can’t be read');
  }
}

/** What an /Encrypt dictionary says: { key, streams, strings (how each is scrambled: 'rc4', 'aes', 'aes256' or null), meta }. */
async function unlock(lib, dict, id) {
  const { PDFName, PDFNumber, PDFDict, PDFBool, PDFString, PDFHexString } = lib;
  const get = (d, name) => d.lookup(PDFName.of(name));
  const num = (name, or = 0) => {
    const x = get(dict, name);
    return x instanceof PDFNumber ? x.asNumber() : or;
  };
  const bytes = (name) => {
    const x = get(dict, name);
    if (x instanceof PDFString || x instanceof PDFHexString) return Uint8Array.from(x.asBytes());
    throw new Locked();
  };
  const V = num('V');
  const R = num('R');
  if (get(dict, 'Filter') !== PDFName.of('Standard') || ![1, 2, 4, 5].includes(V)) throw new Locked();
  const U = bytes('U');
  const metaFlag = get(dict, 'EncryptMetadata');
  const meta = !(metaFlag instanceof PDFBool && !metaFlag.asBoolean());

  let streams = 'rc4';
  let strings = 'rc4';
  if (V >= 4) {
    const filters = get(dict, 'CF');
    const how = (name) => {
      const which = get(dict, name);
      if (!which || which === PDFName.of('Identity')) return null;
      const f = filters instanceof PDFDict && filters.lookup(which);
      const cfm = f instanceof PDFDict && get(f, 'CFM');
      if (cfm === PDFName.of('None')) return null;
      const kind = { '/V2': 'rc4', '/AESV2': 'aes', '/AESV3': 'aes256' }[String(cfm)];
      if (!kind) throw new Locked();
      return kind;
    };
    streams = how('StmF');
    strings = how('StrF');
  }

  if (V === 5) {
    const check = U.slice(32, 40);
    const salt = U.slice(40, 48);
    const hash = R >= 6 ? hardHash : (s) => sha(256, s);
    if (!same(await hash(check), U, 32)) throw new Locked();
    return { key: await aesDecrypt(await hash(salt), new Uint8Array(16), bytes('UE').slice(0, 32)), streams, strings, meta };
  }

  const n = V === 1 ? 5 : V === 4 ? 16 : Math.min(16, Math.max(5, num('Length', 40) >> 3));
  const p = new Uint8Array(4);
  new DataView(p.buffer).setInt32(0, num('P') | 0, true);
  let key = md5(join(PAD, bytes('O').slice(0, 32), p, id, R >= 4 && !meta ? Uint8Array.of(255, 255, 255, 255) : new Uint8Array(0)));
  if (R >= 3) for (let i = 0; i < 50; i++) key = md5(key.slice(0, n));
  key = key.slice(0, n);
  let test;
  if (R >= 3) {
    test = md5(join(PAD, id));
    for (let i = 0; i < 20; i++) test = rc4(key.map((b) => b ^ i), test);
  } else test = rc4(key, PAD);
  if (!same(test, U, R >= 3 ? 16 : 32)) throw new Locked();
  return { key, streams, strings, meta };
}

// ------------------------------------------------------------------ the file
/** Is there anything of the kind in the file? (Its name can only stand in the open: a trailer is never scrambled.) */
function mentions(bytes, word) {
  const w = new TextEncoder().encode(word);
  for (let i = bytes.indexOf(w[0]); i >= 0; i = bytes.indexOf(w[0], i + 1)) {
    let k = 1;
    while (k < w.length && bytes[i + k] === w[k]) k++;
    if (k === w.length) return true;
  }
  return false;
}

/** Read a file object by object, `take(ref, object)` for each: what it returns is kept (null: it is left out). */
function read(lib, bytes, take) {
  const { PDFParser, PDFRawStream, PDFName, PDFObjectStreamParser, PDFXRefStreamParser, ParseSpeeds } = lib;
  const parser = new PDFParser(bytes, ParseSpeeds.Slow, false, false);
  const { context } = parser;
  // (as pdf-lib's own does it, with `take` between reading an object and keeping it)
  parser.parseIndirectObject = async function () {
    const ref = this.parseIndirectObjectHeader();
    this.skipWhitespaceAndComments();
    let object = this.parseObject();
    this.skipWhitespaceAndComments();
    this.matchKeyword([...'endobj'].map((c) => c.charCodeAt(0)));
    const type = object instanceof PDFRawStream ? object.dict.lookup(PDFName.of('Type')) : null;
    if (type === PDFName.of('XRef')) {
      PDFXRefStreamParser.forStream(object).parseIntoContext();
      return ref;
    }
    object = await take(ref, object);
    if (!object) return ref;
    if (type === PDFName.of('ObjStm')) await PDFObjectStreamParser.forStream(object, this.shouldWaitForTick).parseIntoContext();
    else context.assign(ref, object);
    return ref;
  };
  return parser.parseDocument().then(() => context);
}

/**
 * A PDF for pdf-lib to work on, unscrambled if it has to be. `lib`: pdf-lib. What is saved from it is not encrypted.
 */
export async function loadPdf(lib, bytes) {
  const { PDFDocument, PDFName, PDFDict, PDFArray, PDFString, PDFHexString, PDFRawStream } = lib;
  bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!mentions(bytes, '/Encrypt')) return PDFDocument.load(bytes, { updateMetadata: false });

  // once for the key (what is packed in object streams can't be read yet; the key never is)
  const isPack = (o) => o instanceof PDFRawStream && o.dict.lookup(PDFName.of('Type')) === PDFName.of('ObjStm');
  const { trailerInfo, ...first } = await read(lib, bytes, (_, o) => (isPack(o) ? null : o)).then((c) => ({ trailerInfo: c.trailerInfo, lookup: (x) => c.lookup(x) }));
  const lock = trailerInfo.Encrypt && first.lookup(trailerInfo.Encrypt);
  if (!lock) return PDFDocument.load(bytes, { updateMetadata: false });
  const ids = trailerInfo.ID && first.lookup(trailerInfo.ID);
  const id = ids instanceof PDFArray && ids.size() ? Uint8Array.from(ids.lookup(0).asBytes()) : new Uint8Array(0);
  const { key, streams, strings, meta } = await unlock(lib, lock, id);

  // … and once more with it
  const own = new Map();
  /** The key of one object, by its number. */
  const keyOf = (ref, how) => {
    if (how === 'aes256') return key;
    const name = `${ref.objectNumber} ${ref.generationNumber} ${how}`;
    if (!own.has(name)) {
      const { objectNumber: n, generationNumber: g } = ref;
      const salt = how === 'aes' ? [0x73, 0x41, 0x6c, 0x54] : [];
      if (own.size > 8) own.clear();
      own.set(name, md5(join(key, Uint8Array.of(n, n >> 8, n >> 16, g, g >> 8, ...salt))).slice(0, Math.min(16, key.length + 5)));
    }
    return own.get(name);
  };
  const open = (ref, how, data) => (!how ? data : how === 'rc4' ? rc4(keyOf(ref, how), data) : aesOpen(keyOf(ref, how), data));
  const hex = (data) => PDFHexString.of(Array.from(data, (b) => b.toString(16).padStart(2, '0')).join(''));
  const clear = async (ref, o) => {
    if (o instanceof PDFString || o instanceof PDFHexString) return hex(await open(ref, strings, Uint8Array.from(o.asBytes())));
    if (o instanceof PDFArray) {
      for (let i = 0; i < o.size(); i++) o.set(i, await clear(ref, o.get(i)));
    } else if (o instanceof PDFDict) {
      const signed = o.has(PDFName.of('ByteRange')); // (a signature itself is never scrambled)
      for (const [k, v] of o.entries()) if (!(signed && k === PDFName.of('Contents'))) o.set(k, await clear(ref, v));
    } else if (o instanceof PDFRawStream) {
      if (strings) await clear(ref, o.dict);
      const filter = o.dict.lookup(PDFName.of('Filter'));
      const named = filter instanceof PDFArray ? filter.size() && filter.lookup(0) : filter;
      const apart = named === PDFName.of('Crypt') || (!meta && o.dict.lookup(PDFName.of('Type')) === PDFName.of('Metadata'));
      if (!apart) return PDFRawStream.of(o.dict, await open(ref, streams, o.contents));
    }
    return o;
  };
  const isLock = (ref) => ref === trailerInfo.Encrypt;
  const context = await read(lib, bytes, (ref, o) => (isLock(ref) ? null : clear(ref, o)));
  context.trailerInfo.Encrypt = undefined;
  return new PDFDocument(context, false, false);
}
