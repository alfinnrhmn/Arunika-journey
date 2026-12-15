import type { APIContext, MiddlewareNext } from 'astro';
import { defineMiddleware } from 'astro:middleware';
import { isSameOriginRequest } from './server/auth/origin';
import { getStaff } from './server/auth/session';
import { TWO_FACTOR_SETUP_PATH, twoFactorGate } from './server/auth/two-factor-gate';
import { applyCsp } from './server/csp';
import { dashboardEnabled, isDashboardPath } from './server/dashboard-switch';
import { applySecurityHeaders } from './server/security-headers';

/**
 * Pagar dashboard: semua `/dashboard/**` kecuali halaman masuk dan halaman status akses mewajibkan sesi staf
 * aktif. Tanpa sesi, pengunjung diarahkan ke halaman masuk (dengan penanda "sesi berakhir" bila cookie sesi
 * ada tetapi tidak lagi valid). Izin per kemampuan diperiksa di tiap halaman dan endpoint aksi (`can`), bukan
 * hanya di sini. Semua respons dashboard bersifat pribadi: tidak di-cache dan tidak diindeks.
 */
const OPEN_PATHS = new Set([
  '/dashboard/masuk',
  '/dashboard/masuk/verifikasi',
  '/dashboard/sesi-berakhir',
  '/dashboard/tidak-ada-akses',
  // Pemulihan dan permintaan akses: publik (orang yang belum bisa masuk), tetap lewat cek asal di atas.
  '/dashboard/lupa-sandi',
  '/dashboard/minta-akses',
]);

/** Halaman publik bertoken (terima undangan, atur ulang sandi): tanpa sesi, tetap diperiksa asal permintaannya. */
const OPEN_PREFIXES = ['/dashboard/undangan/', '/dashboard/atur-sandi/'];
const isOpenPath = (pathname: string) =>
  OPEN_PATHS.has(pathname) || OPEN_PREFIXES.some((p) => pathname.startsWith(p));

/** Nama cookie sesi Better Auth (cookiePrefix "arj"); di produksi (cookie aman) diberi awalan __Secure-. */
const SESSION_COOKIES = ['arj.session_token', '__Secure-arj.session_token'];

function markPrivate(response: Response): Response {
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  return response;
}

/** Dashboard (pagar sesi), lalu CSP dan header keamanan; halaman publik hanya dua yang terakhir. */
export const onRequest = defineMiddleware(async (context, next) => {
  const response = await guarded(context, next);
  return applySecurityHeaders(applyCsp(response, process.env), process.env);
});

async function guarded(context: APIContext, next: MiddlewareNext): Promise<Response> {
  const { pathname, search } = context.url;
  if (!isDashboardPath(pathname)) return next();

  // Dashboard dimatikan (DASHBOARD_ENABLED): jawab "tidak ditemukan" sebelum sesi atau database disentuh.
  if (!dashboardEnabled(process.env)) return markPrivate(await context.rewrite('/404'));

  // Permintaan yang mengubah data harus berasal dari situs ini (termasuk POST masuk, agar tidak ada login CSRF).
  const siteOrigin = new URL(process.env.PUBLIC_SITE_URL ?? context.url.origin).origin;
  if (!isSameOriginRequest(context.request, [context.url.origin, siteOrigin])) {
    return markPrivate(new Response('Permintaan ditolak', { status: 403 }));
  }

  const staff = await getStaff(context.request.headers);
  if (staff) context.locals.staff = staff;
  // 2FA wajib: staf tanpa 2FA hanya boleh ke halaman aktivasi dan keluar; selebihnya (halaman maupun endpoint aksi)
  // diarahkan ke aktivasi, sehingga tidak ada rute yang bisa lupa memeriksanya.
  if (staff && !isOpenPath(pathname) && twoFactorGate(staff, pathname) === 'setup') {
    return markPrivate(context.redirect(`${TWO_FACTOR_SETUP_PATH}?wajib=1`, 303));
  }
  if (staff || isOpenPath(pathname)) return markPrivate(await next());

  const params = new URLSearchParams({ lanjut: pathname + search });
  if (SESSION_COOKIES.some((name) => context.cookies.has(name))) params.set('sesi', 'berakhir');
  return markPrivate(context.redirect(`/dashboard/masuk?${params}`, 303));
}
