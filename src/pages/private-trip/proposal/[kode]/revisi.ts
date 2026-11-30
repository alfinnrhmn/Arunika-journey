import type { APIRoute } from 'astro';
import { isSameOriginRequest } from '../../../../server/auth/origin';
import { getDb } from '../../../../server/db';
import { clientIp, rateLimit } from '../../../../server/rate-limit';
import {
  isQuoteError,
  isRequestCode,
  readProposalToken,
  requestRevision,
} from '../../../../features/quotes';

/**
 * Pelanggan meminta revisi proposal (POST dari form di halaman proposal). Catatan wajib 3 sampai 1000 karakter;
 * aturan status, masa berlaku, dan token ada di domain. Hasil lewat redirect 303 dengan kunci tetap
 * `?galat=kedaluwarsa|status|catatan|batas`; berhasil kembali ke halaman proposal (kini berstatus Revisi diminta).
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
  const limit = rateLimit(`prop-rev:${clientIp(request)}:${kode}`, 10, 10 * 60_000);
  if (!limit.allowed) return see(`${page}?galat=batas`);

  const token = readProposalToken(cookies, kode);
  if (!token) return see(`/cek-status?tab=private&kode=${encodeURIComponent(kode)}`);

  let note = '';
  try {
    note = String((await request.formData()).get('catatan') ?? '').slice(0, 2000);
  } catch {
    note = '';
  }

  try {
    await requestRevision(getDb(), { code: kode, token, note, ip: clientIp(request) });
    return see(page);
  } catch (e) {
    if (!isQuoteError(e)) throw e;
    if (e.code === 'proposal_not_found') {
      return see(`/cek-status?tab=private&kode=${encodeURIComponent(kode)}`);
    }
    const key =
      e.code === 'proposal_expired'
        ? 'kedaluwarsa'
        : e.code === 'reason_required'
          ? 'catatan'
          : 'status';
    return see(`${page}?galat=${key}`);
  }
};
