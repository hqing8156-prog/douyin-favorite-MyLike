// Which letters a text file is written in. Files from before everybody used UTF-8 don't say: every likely reading is tried on
// a piece of it, and the one that looks like a language wins.

const HAN = '的一是不了人我在有他這这中大來来上國国之以為为而其也於于曰者不無无與与';
const GREEK = 'αοιετσνηυρπκμλςωδγχθφβξζψάέήίόύώ';
const RUSSIAN = 'оеаинтсрвлкмдпуяыьгзбчйхжшюцщэфъё';
const EAST = 'ąćęłńóśźżěščřžýáíéúůďťňőűăâîșțĄĆĘŁŃÓŚŹŻĚŠČŘŽ’”„–—«»…§';
const TURKISH = 'ıİğĞşŞçÇöÖüÜâî’“”–—«»…';
const KOREAN = '이다는을가에의고하지은도로니를한기어그사리아나자시';
const KANA = /[\u3040-\u30ff]/g;
const HANGUL = /[\uac00-\ud7a3]/g;
const LATIN = 'éèêëàâçùûîïôäöüßáíóúñæœøåãõì’“”–—«»…°§';

const share = (s, set) => {
  let n = 0;
  for (const c of s) if (set.includes(c)) n++;
  return n / Math.max(1, s.length);
};

/** A file that is no text: a picture, a program, a packed file. */
export function noText(bytes) {
  const b = bytes.subarray(0, 4096);
  const head = String.fromCharCode(...b.subarray(0, 8));
  if (/^(?:\xff\xd8\xff|\x89PNG|GIF8|%PDF|PK\x03\x04|\x7fELF|MZ|Rar!|\x1f\x8b|ID3|RIFF|\xd0\xcf\x11\xe0)/.test(head)) return true;
  let odd = 0;
  let zero = 0;
  for (const c of b) {
    if (!c) zero++;
    else if (c < 9 || (c > 13 && c < 27) || (c > 27 && c < 32)) odd++;
  }
  return odd > b.length * 0.03 || (zero > b.length * 0.02 && !wide(b));
}

/** UTF-16 without its mark: every other byte is nought. */
function wide(b) {
  let [even, odd] = [0, 0];
  for (let i = 0; i < b.length; i++) if (!b[i]) i % 2 ? odd++ : even++;
  const n = b.length / 2;
  if (odd > 0.2 * n && even < 0.05 * n) return 'utf-16le';
  if (even > 0.2 * n && odd < 0.05 * n) return 'utf-16be';
  return null;
}

export function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  const two = wide(bytes.subarray(0, 4096));
  if (two) return new TextDecoder(two).decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    /* (older) */
  }
  // (mostly UTF-8, with a few bytes broken?)
  const loose = new TextDecoder('utf-8').decode(bytes);
  const bad = (loose.match(/\ufffd/g) || []).length;
  const high = (loose.match(/[\u0080-\uffff]/g) || []).length;
  if (high > 40 && bad < 0.04 * high) return loose;
  // the first piece that has enough letters beyond the plain ones
  let from = 0;
  while (from < bytes.length && bytes[from] < 128) from++;
  const bit = bytes.subarray(Math.max(0, from - 200), from + 60000);
  let best = ['windows-1252', 0.02];
  for (const name of ['windows-1252', 'macintosh', 'windows-1250', 'iso-8859-2', 'windows-1254', 'windows-1251', 'koi8-r', 'ibm866', 'iso-8859-5', 'windows-1253', 'big5', 'gb18030', 'shift_jis', 'euc-jp', 'euc-kr']) {
    let t;
    try {
      t = new TextDecoder(name).decode(bit);
    } catch {
      continue;
    }
    const far = t.replace(/[\x00-\x7f]/g, '');
    if (!far) continue;
    const wrong = (far.match(/[\ufffd\u0080-\u009f\ue000-\uf8ff]/g) || []).length / far.length;
    let score = 0;
    if (/shift_jis|euc-/.test(name)) {
      // (half the signs of a Japanese page are syllables, nearly all of a Korean one)
      const own = (far.match(name === 'euc-kr' ? HANGUL : KANA) || []).length / far.length;
      const all = (far.match(/[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7a3\uff00-\uff65]/g) || []).length / far.length;
      score = all > 0.95 && own > (name === 'euc-kr' ? 0.7 : 0.3) && (name !== 'euc-kr' || share(far, KOREAN) > 0.15) ? 0.95 + own * 0.1 : 0;
    } else if (/big5|gb/.test(name)) {
      // (a wrong reading gives signs too, but not the ones every page is full of)
      const han = (far.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length / far.length;
      const often = share(far, HAN);
      score = han > 0.9 && often > 0.035 ? 0.9 + often : often;
    } else if (/125[13]|koi|866|8859-5/.test(name)) {
      const set = name === 'windows-1253' ? GREEK : RUSSIAN;
      score = share(far, set) * (/1253/.test(name) || (far.match(/[а-яё]/g) || []).length > (far.match(/[А-ЯЁ]/g) || []).length * 2 ? 0.98 : 0.3);
      if (far.length < 30) score *= 0.5;
    } else if (/1250|8859-2/.test(name)) {
      // (ł, ě, ő … : letters no other language has must be among them, not only é and ü)
      const own = share(far, 'ąćęłńśźżěščřžůďťňőűășțşţĄĆĘŁŃŚŹŻĚŠČŘŽ');
      score = own > 0.25 ? share(far, EAST + 'öüäß') * (name === 'iso-8859-2' ? 1.001 : 1.002) : 0;
    } else if (/1254/.test(name)) score = share(far, 'ıİğĞşŞ') > 0.3 ? share(far, TURKISH) * 1.001 : 0;
    else score = share(far, LATIN) * (name === 'macintosh' ? 0.97 : 1);
    score -= wrong * 3;
    if (score > best[1]) best = [name, score];
  }
  return new TextDecoder(best[0]).decode(bytes);
}
