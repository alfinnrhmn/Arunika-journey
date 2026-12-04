import type { APIRoute } from 'astro';
import { findBookingByAccess, isBookingCode, readAccessToken } from '../../../features/booking';
import {
  bookingSummaryPdf,
  loadBookingSummary,
  summaryAvailable,
  summaryFilename,
} from '../../../features/pdf/booking-summary';
import { pdfSiteUrl } from '../../../features/pdf/common';
import { getDb } from '../../../server/db';
import { pdfResponse } from '../../../server/pdf/layout';
import { clientIp, rateLimit } from '../../../server/rate-limit';

/**
 * Unduh ringkasan reservasi (PDF) untuk pemesan. Akses sama dengan halaman pesanan (cookie akses per kode); tanpa
 * cookie yang cocok ke Cek Status. Hanya booking Confirmed atau Selesai.
 */
const go = (location: string) =>
  new Response(null, { status: 303, headers: { Location: location } });

export const GET: APIRoute = async ({ params, cookies, request, url }) => {
  const code = (params.code ?? '').toUpperCase();
  if (!isBookingCode(code)) return go('/cek-status');
  const token = readAccessToken(cookies, code);
  const db = getDb();
  const view = token ? await findBookingByAccess(db, code, token) : null;
  if (!view) return go(`/cek-status?kode=${encodeURIComponent(code)}`);
  if (!summaryAvailable(view.status)) return go(`/pesanan/${code}`);

  const limit = rateLimit(`pdf:${clientIp(request)}:${code}`, 20, 10 * 60_000);
  if (!limit.allowed) {
    return new Response('Terlalu sering. Coba lagi beberapa menit lagi.', {
      status: 429,
      headers: { 'Retry-After': String(limit.retryAfter), 'Cache-Control': 'no-store' },
    });
  }
  const input = await loadBookingSummary(db, view.id, pdfSiteUrl(url));
  if (!input) return go(`/pesanan/${code}`);
  return pdfResponse(await bookingSummaryPdf(input), summaryFilename(code));
};
