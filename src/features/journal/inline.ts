/**
 * Penanda teks di dalam paragraf, pembuka, kutipan, dan butir daftar post. Diurai menjadi pohon simpul (tanpa HTML
 * mentah, jadi tidak ada `set:html` dan tidak ada celah injeksi):
 *
 *   **tebal**   *miring*   __garis bawah__   [teks tautan](https://alamat)
 *   \* \_ \[ \\   tanda yang ditulis apa adanya (escape)
 *
 * Bisa bersarang (mis. `**tebal dan *miring***`). Penanda yang tidak berpasangan, atau yang isinya diawali/diakhiri
 * spasi, dibiarkan sebagai teks biasa. Tautan hanya diterima untuk https://, http://, mailto:, tel:, jalur situs
 * ("/...") dan "#..."; alamat lain ditolak (dilaporkan ke pemanggil, tampil sebagai teks biasa).
 */
export type RichNode =
  | { t: 'text'; v: string }
  | { t: 'b' | 'i' | 'u'; c: RichNode[] }
  | { t: 'a'; href: string; c: RichNode[] };

export const MAX_HREF = 300;
const ESCAPABLE = '\\*_[';
const LINK = /^\[([^\]]+)\]\(([^)\s]+)\)/;

export function safeHref(href: string): string | null {
  if (href.length > MAX_HREF) return null;
  // Browser membaca "/\\" sama dengan "//" (menuju domain lain).
  if (href.startsWith('/') && !/^\/[/\\]/.test(href)) return href;
  if (href.startsWith('#') && href.length > 1) return href;
  if (/^https?:\/\/[^\s]+$/i.test(href)) return href;
  if (/^(mailto:|tel:)[^\s]+$/i.test(href)) return href;
  return null;
}

/** Posisi penutup `mark` mulai dari `from` (melewati karakter ber-escape); -1 bila tidak ada. */
function findClose(s: string, from: number, mark: string): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === '\\') {
      i++;
      continue;
    }
    if (!s.startsWith(mark, i)) continue;
    // Tiga tanda berurutan: dua yang terakhir menutup (mis. `**tebal *miring***`).
    if (mark === '**' && s[i + 2] === '*') {
      continue;
    }
    // Tanda miring tunggal tidak boleh memakai separuh dari penanda tebal.
    if (mark === '*' && s[i + 1] === '*') {
      i++;
      continue;
    }
    return i;
  }
  return -1;
}

const padded = (inner: string) => /^\s|\s$/.test(inner);

function parse(src: string, bad: string[] | null): RichNode[] {
  const out: RichNode[] = [];
  let buf = '';
  const flush = () => {
    if (buf) out.push({ t: 'text', v: buf });
    buf = '';
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\\' && i + 1 < src.length && ESCAPABLE.includes(src[i + 1]!)) {
      buf += src[i + 1];
      i += 2;
      continue;
    }
    // `***a** b*`: miring yang diawali tebal. Dipakai bila penutup miringnya menyisakan penanda tebal yang lengkap.
    if (src.startsWith('***', i)) {
      const end = findClose(src, i + 1, '*');
      const inner = end === -1 ? '' : src.slice(i + 1, end);
      if (inner && !padded(inner) && (inner.match(/\*\*/g)?.length ?? 0) % 2 === 0) {
        flush();
        out.push({ t: 'i', c: parse(inner, bad) });
        i = end + 1;
        continue;
      }
    }
    const mark = src.startsWith('**', i)
      ? '**'
      : src.startsWith('__', i)
        ? '__'
        : c === '*'
          ? '*'
          : '';
    if (mark) {
      const end = findClose(src, i + mark.length, mark);
      const inner = end === -1 ? '' : src.slice(i + mark.length, end);
      if (end !== -1 && inner && !padded(inner)) {
        flush();
        out.push({ t: mark === '**' ? 'b' : mark === '__' ? 'u' : 'i', c: parse(inner, bad) });
        i = end + mark.length;
        continue;
      }
    }
    if (c === '[') {
      const m = LINK.exec(src.slice(i));
      if (m) {
        const href = safeHref(m[2]!);
        if (href) {
          flush();
          out.push({ t: 'a', href, c: parse(m[1]!, null) });
        } else {
          bad?.push(m[2]!.slice(0, 80));
          buf += m[1];
        }
        i += m[0].length;
        continue;
      }
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

export const parseRich = (src: string): RichNode[] => parse(src, null);

/** Alamat tautan yang tidak diterima di dalam `src` (untuk galat di form). */
export function badLinks(src: string): string[] {
  const bad: string[] = [];
  parse(src, bad);
  return bad;
}

const plain = (nodes: RichNode[]): string =>
  nodes.map((n) => (n.t === 'text' ? n.v : plain(n.c))).join('');

/** Teks polos tanpa penanda (hitung kata, ringkasan, daftar isi). */
export const stripRich = (src: string): string => plain(parseRich(src));

/** Teks biasa -> teks yang aman ditulis di antara penanda (penanda yang kebetulan ada ditulis apa adanya). */
export const escapeRich = (text: string): string =>
  text.replace(/[\\*[]/g, '\\$&').replace(/_(?=_)|(?<=_)_/g, '\\_');
