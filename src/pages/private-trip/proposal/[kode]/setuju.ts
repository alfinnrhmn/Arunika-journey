import type { APIRoute } from 'astro';
import { isSameOriginRequest } from '../../../../server/auth/origin';
import { getDb } from '../../../../server/db';
import { clientIp, rateLimit } from '../../../../server/rate-limit';
import {
  approveProposal,
  isQuoteError,
  isRequestCode,
  readProposalToken,
} from '../../../../features/quotes';

/**
 * Pelanggan menyetujui proposal (POST dari form di halaman proposal). Keputusan diambil server: token akses dari
 * cookie, status dan masa berlaku diperiksa di domain; form hanya membawa pernyataan persetujuan. Hasil lewat
 * redirect 303 (POST-Redirect-GET) dengan kunci tetap `?galat=kedaluwarsa|status|setuju|batas`.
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
  const limit = rateLimit(`prop-ok:${clientIp(request)}:${kode}`, 10, 10 * 60_000);
  if (!limit.allowed) return see(`${page}?galat=batas`);

  // Tanpa token di cookie: jalan keluarnya Cek Status (verifikasi kode + email), bukan pesan galat.
  const token = readProposalToken(cookies, kode);
  if (!token) return see(`/cek-status?tab=private&kode=${encodeURIComponent(kode)}`);

  let agreed = false;
  try {
    agreed = (await request.formData()).get('setuju') === 'ya';
  } catch {
    agreed = false;
  }
  if (!agreed) return see(`${page}?galat=setuju`);

  try {
    await approveProposal(getDb(), { code: kode, token, ip: clientIp(request) });
    return see(page);
  } catch (e) {
    if (!isQuoteError(e)) throw e;
    if (e.code === 'proposal_not_found') {
      return see(`/cek-status?tab=private&kode=${encodeURIComponent(kode)}`);
    }
    return see(`${page}?galat=${e.code === 'proposal_expired' ? 'kedaluwarsa' : 'status'}`);
  }
};
