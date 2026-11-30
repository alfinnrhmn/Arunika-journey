import type { APIRoute } from 'astro';
import { isSameOriginRequest } from '../../../../server/auth/origin';
import { getDb } from '../../../../server/db';
import { clientIp, rateLimit } from '../../../../server/rate-limit';
import { setAccessCookie } from '../../../../features/booking';
import {
  findProposalByAccess,
  isRequestCode,
  issueBookingAccessForRequest,
  readProposalToken,
} from '../../../../features/quotes';

/**
 * Pelanggan membuka halaman pembayaran DP dari halaman proposal (POST dari tombol). Yang sudah memegang akses
 * proposal (cookie token yang cocok) menerima cookie akses booking yang baru, lalu diarahkan ke /pesanan/<kode>.
 * Token booking lama dicabut saat token baru terbit, jadi ini hanya dijalankan atas klik pelanggan, bukan saat
 * halaman proposal dibuka. Tanpa akses proposal yang cocok: Cek Status. Hasil lewat redirect 303.
 */
const see = (location: string) =>
  new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });

export const POST: APIRoute = async ({ params, request, cookies, url }) => {
  const kode = (params.kode ?? '').trim().toUpperCase();
  if (!isRequestCode(kode)) return see('/cek-status?tab=private');
  const page = `/private-trip/proposal/${kode}`;

  const siteOrigin = new URL(process.env.PUBLIC_SITE_URL ?? url.origin).origin;
  if (!isSameOriginRequest(request, [url.origin, siteOrigin])) {
    return new Response('Permintaan ditolak', { status: 403 });
  }
  const limit = rateLimit(`prop-pay:${clientIp(request)}:${kode}`, 10, 10 * 60_000);
  if (!limit.allowed) return see(`${page}?galat=batas`);

  const db = getDb();
  const token = readProposalToken(cookies, kode);
  const fallback = `/cek-status?tab=private&kode=${encodeURIComponent(kode)}`;
  if (!token || !(await findProposalByAccess(db, kode, token))) return see(fallback);

  const access = await issueBookingAccessForRequest(db, kode);
  // Belum jadi booking, atau bookingnya sudah tidak berlaku: kembali ke halaman proposal yang menampilkan keadaan terbaru.
  if (!access) return see(page);
  setAccessCookie(cookies, access.code, access.token);
  return see(`/pesanan/${access.code}`);
};
