/**
 * Content-Security-Policy. Bawaan MODE LAPOR (`Content-Security-Policy-Report-Only`): tidak memblokir apa pun,
 * hanya melaporkan pelanggaran ke /csp-report supaya kebijakan bisa dipantau dulu. Setelah laporan bersih selama
 * beberapa hari, pindah ke `CSP_MODE=enforce`. `CSP_MODE=off` mematikan header.
 *
 * `'unsafe-inline'` pada script/style masih diperlukan: Astro menyisipkan skrip kecil inline dan beberapa halaman
 * memakai `is:inline`. Pengetatan (nonce/hash) menyusul bila laporan menunjukkan itu layak.
 */
export type CspMode = 'off' | 'report-only' | 'enforce';

export function cspMode(env: { CSP_MODE?: string }): CspMode {
  const v = env.CSP_MODE?.trim().toLowerCase();
  return v === 'off' || v === 'enforce' ? v : 'report-only';
}

const originOf = (v: string | undefined): string | null => {
  if (!v?.trim()) return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
};

/** Foto stok sementara (src/lib/photo.ts) di-host di sini; hapus bila foto sudah milik klien. */
const STOCK_PHOTO_ORIGIN = 'https://doop.folkastudio.com';
const TURNSTILE = 'https://challenges.cloudflare.com';

export function buildCsp(env: { PUBLIC_MEDIA_BASE?: string }, reportUri = '/csp-report'): string {
  const media = originOf(env.PUBLIC_MEDIA_BASE);
  const img = ["'self'", 'data:', 'blob:', STOCK_PHOTO_ORIGIN, ...(media ? [media] : [])];
  return [
    `default-src 'self'`,
    `script-src 'self' 'unsafe-inline' ${TURNSTILE}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src ${img.join(' ')}`,
    `font-src 'self' data:`,
    `connect-src 'self'`,
    `frame-src ${TURNSTILE}`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `frame-ancestors 'self'`,
    `report-uri ${reportUri}`,
  ].join('; ');
}

/** Pasang header pada respons HTML saja (gambar, PDF, CSV tidak perlu). Mengembalikan respons yang sama. */
export function applyCsp(
  response: Response,
  env: { CSP_MODE?: string; PUBLIC_MEDIA_BASE?: string },
): Response {
  const mode = cspMode(env);
  if (mode === 'off') return response;
  if (!response.headers.get('content-type')?.toLowerCase().includes('text/html')) return response;
  const name =
    mode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';
  response.headers.set(name, buildCsp(env));
  return response;
}

export interface CspSummary {
  directive: string;
  blocked: string;
  page: string;
}

/** Kutip hanya asal + segmen pertama jalur: kode booking, token, dan query tidak boleh masuk log. */
export function scrub(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return '';
  if (raw === 'inline' || raw === 'eval' || raw === 'data' || raw === 'blob' || raw === 'self')
    return raw;
  try {
    const u = new URL(raw);
    const first = u.pathname.split('/').filter(Boolean)[0];
    return `${u.origin}${first ? `/${first}` : ''}`.slice(0, 120);
  } catch {
    return raw.slice(0, 40).replace(/[^\w:./-]/g, '');
  }
}

/** Satu laporan dari dua format (`application/csp-report` lama dan Reporting API baru). */
export function parseCspReport(body: unknown): CspSummary[] {
  const list = Array.isArray(body) ? body : [body];
  const out: CspSummary[] = [];
  for (const item of list.slice(0, 10)) {
    const rec = item as Record<string, unknown> | null;
    const r = (
      rec && typeof rec === 'object' ? (rec['csp-report'] ?? rec['body'] ?? rec) : null
    ) as Record<string, unknown> | null;
    if (!r || typeof r !== 'object') continue;
    const directive = String(
      r['effective-directive'] ?? r['effectiveDirective'] ?? r['violated-directive'] ?? '',
    );
    if (!directive) continue;
    out.push({
      directive: directive
        .split(' ')[0]!
        .slice(0, 40)
        .replace(/[^\w-]/g, ''),
      blocked: scrub(r['blocked-uri'] ?? r['blockedURL']),
      page: scrub(r['document-uri'] ?? r['documentURL']),
    });
  }
  return out;
}
