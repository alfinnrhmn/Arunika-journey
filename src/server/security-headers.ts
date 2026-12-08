/**
 * Header keamanan dasar, dipasang aplikasi supaya berlaku di jalur deploy mana pun, bukan hanya di balik Caddy.
 * Hanya mengisi yang belum ada: halaman bertoken yang memasang `Referrer-Policy` lebih ketat tetap menang.
 * `deploy/Caddyfile` memuat nilai yang sama sebagai cadangan (diperiksa tes agar tidak menyimpang).
 * Berkas statis (`/_astro`, `public/`) dilayani adapter tanpa middleware, jadi di sana tetap tugas lapisan depan.
 */
export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
} as const;

export const HSTS = 'max-age=31536000; includeSubDomains';

/** HSTS hanya bila situs memang HTTPS (menurut `PUBLIC_SITE_URL`), agar pengembangan lokal tidak terkena. */
export function applySecurityHeaders(
  response: Response,
  env: { PUBLIC_SITE_URL?: string },
): Response {
  const wanted: Record<string, string> = { ...SECURITY_HEADERS };
  if (env.PUBLIC_SITE_URL?.trim().toLowerCase().startsWith('https://')) {
    wanted['Strict-Transport-Security'] = HSTS;
  }
  for (const [name, value] of Object.entries(wanted)) {
    if (!response.headers.has(name)) response.headers.set(name, value);
  }
  return response;
}
