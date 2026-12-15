/**
 * Fungsi murni untuk build situs demo statis (scripts/build-demo.ts): pemetaan alamat ke berkas, pengambilan
 * tautan dan aset dari HTML, dan penyisipan skrip demo. Dipisah dari skrip utama agar bisa diuji tanpa server.
 */

/** Awalan alamat yang tidak ikut disalin: dashboard, alur bertoken, dan rute teknis. */
const SKIP_PREFIXES = [
  '/dashboard',
  '/api',
  '/beri-tahu',
  '/booking',
  '/pesanan',
  '/ulasan',
  '/csp-report',
  '/healthz',
  '/readyz',
  '/sitemap',
  '/robots',
  '/_actions',
  '/private-trip/proposal',
];

/** Alamat halaman (tanpa query atau hash) yang boleh disalin, atau null bila harus dilewati. */
export function pagePath(href: string, origin: string): string | null {
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.origin !== new URL(origin).origin) return null;
  const path = url.pathname.replace(/\/{2,}/g, '/');
  if (SKIP_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) return null;
  // Berkas dengan ekstensi (gambar, PDF, dan lainnya) bukan halaman.
  if (/\.[a-z0-9]{2,5}$/i.test(path)) return null;
  return path.length > 1 ? path.replace(/\/$/, '') : '/';
}

/** Lokasi berkas hasil build untuk sebuah alamat: halaman jadi `<alamat>/index.html`. */
export function fileFor(pathname: string): string {
  const clean = decodeURIComponent(pathname.split('?')[0]!.split('#')[0]!);
  if (clean.includes('..')) throw new Error(`Alamat tidak aman: ${pathname}`);
  if (/\.[a-z0-9]{2,5}$/i.test(clean)) return clean.replace(/^\//, '');
  return `${clean.replace(/^\/|\/$/g, '')}/index.html`.replace(/^\//, '');
}

/** Semua nilai href="/..." di HTML (alamat sama-situs saja). */
export function linksIn(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/\bhref="(\/[^"]*)"/g)) {
    if (!m[1]!.startsWith('//')) out.add(m[1]!.replace(/&amp;/g, '&'));
  }
  return [...out];
}

/** Aset gambar dinamis yang dilayani aplikasi (bukan berkas bawaan build): /foto/... dan /media/.... */
export function dynamicAssetsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\/(?:foto|media)\/[A-Za-z0-9._~%\-/]+\.[A-Za-z0-9]{2,5}/g)) {
    out.add(m[0]);
  }
  return [...out];
}

/** Nilai radio `jadwal` yang tidak dinonaktifkan di halaman pilih jadwal, sesuai urutan di halaman. */
export function openSchedules(html: string): string[] {
  const out: string[] = [];
  for (const tag of html.match(/<input\b[^>]*>/g) ?? []) {
    if (!/\bname="jadwal"/.test(tag) || /\bdisabled\b/.test(tag)) continue;
    const value = /\bvalue="([^"]+)"/.exec(tag);
    if (value) out.push(value[1]!);
  }
  return out;
}

/** Kode pesanan dari alamat pengalihan `/pesanan/<kode>`. */
export function bookingCodeFrom(location: string | null): string | null {
  const m = /\/pesanan\/(ARJ-\d{4}-\d{4})/.exec(location ?? '');
  return m ? m[1]! : null;
}

/**
 * Menyiapkan HTML untuk situs demo: alamat server pembuat dihapus (jadi relatif), mesin pencari dilarang
 * mengindeks, hitung mundur diganti versi demo, dan skrip demo dipasang. Bagian lain tidak diubah.
 */
export function prepareHtml(html: string, serverOrigin: string): string {
  let out = html.split(serverOrigin).join('');
  // Hitung mundur batas bayar: waktunya tetap di HTML dan akan lewat. Skrip halaman tidak boleh memakainya;
  // skrip demo menghitung mundur dua jam dari saat halaman dibuka.
  out = out.replace(/\sdata-countdown="[^"]*"/g, ' data-demo-countdown');
  if (!out.includes('/demo.js')) {
    out = out.replace(/<\/body>/i, '<script src="/demo.js" defer></script></body>');
  }
  if (!/name="robots"[^>]*noindex/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, '<head$1><meta name="robots" content="noindex, nofollow">');
  }
  return out;
}

export interface DemoMap {
  /** Alamat halaman form -> halaman contoh berikutnya (alur booking, Cek Status). */
  next: Record<string, string>;
  /** Tujuan setelah Request a Quote "terkirim". */
  requestConfirm: string | null;
}

/** Berkas `_headers` Cloudflare Pages: header dasar dan larangan indeks. */
export const HEADERS_FILE = `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Robots-Tag: noindex, nofollow
/_astro/*
  Cache-Control: public, max-age=31536000, immutable
`;

export const ROBOTS_FILE = 'User-agent: *\nDisallow: /\n';
