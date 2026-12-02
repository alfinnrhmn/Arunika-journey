import type { APIRoute } from 'astro';
import { getDb } from '../../../server/db';
import { clientIp, rateLimit } from '../../../server/rate-limit';
import {
  attempt,
  isBookingCode,
  readAccessToken,
  requestCancellation,
} from '../../../features/booking';

/**
 * Pelanggan membatalkan (booking belum dibayar) atau mengajukan pembatalan (booking Confirmed). POST-Redirect-GET:
 * sukses `?batal=dibatalkan|diajukan`, gagal `?batal=gagal|ditahan|status` (kunci tetap, teks dipetakan di halaman).
 * Keputusan boleh atau tidaknya sepenuhnya di domain; rute ini hanya memeriksa pemegang token akses dan membatasi laju.
 */
const back = (code: string, query: string) =>
  new Response(null, { status: 303, headers: { Location: `/pesanan/${code}?${query}#batalkan` } });

export const POST: APIRoute = async ({ params, request, cookies }) => {
  const code = (params.code ?? '').toUpperCase();
  if (!isBookingCode(code))
    return new Response(null, { status: 303, headers: { Location: '/cek-status' } });
  const token = readAccessToken(cookies, code);
  if (!token) {
    return new Response(null, {
      status: 303,
      headers: { Location: `/cek-status?kode=${encodeURIComponent(code)}` },
    });
  }
  if (!rateLimit(`batal:${clientIp(request)}:${code}`, 5, 10 * 60_000).allowed) {
    return back(code, 'batal=gagal');
  }

  let reason = '';
  let confirmed = false;
  try {
    const form = await request.formData();
    const r = form.get('alasan');
    reason = typeof r === 'string' ? r.trim().slice(0, 500) : '';
    confirmed = form.get('konfirmasi') === 'ya';
  } catch {
    return back(code, 'batal=gagal');
  }
  if (!confirmed) return back(code, 'batal=konfirmasi');

  const result = await attempt(() => requestCancellation(getDb(), { code, token, reason }));
  if (!result.ok) {
    if (result.error.code === 'booking_not_found') {
      return new Response(null, {
        status: 303,
        headers: { Location: `/cek-status?kode=${encodeURIComponent(code)}` },
      });
    }
    return back(code, result.error.code === 'cancel_blocked' ? 'batal=ditahan' : 'batal=status');
  }
  return back(code, `batal=${result.value.result === 'cancelled' ? 'dibatalkan' : 'diajukan'}`);
};
