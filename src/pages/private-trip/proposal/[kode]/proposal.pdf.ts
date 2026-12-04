import type { APIRoute } from 'astro';
import {
  findProposalByAccess,
  isRequestCode,
  readProposalToken,
} from '../../../../features/quotes';
import { pdfSiteUrl } from '../../../../features/pdf/common';
import { proposalFilename, proposalPdf } from '../../../../features/pdf/proposal';
import { getDb } from '../../../../server/db';
import { pdfResponse } from '../../../../server/pdf/layout';
import { clientIp, rateLimit } from '../../../../server/rate-limit';

/**
 * Unduh proposal Private Trip (PDF). Akses sama dengan halaman proposal (cookie per kode); tanpa token yang cocok
 * menjawab 404 tanpa data, seperti halamannya.
 */
const notFound = () =>
  new Response('Tidak ditemukan', {
    status: 404,
    headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
  });

export const GET: APIRoute = async ({ params, cookies, request, url }) => {
  const kode = (params.kode ?? '').trim().toUpperCase();
  if (!isRequestCode(kode)) return notFound();
  const view = await findProposalByAccess(getDb(), kode, readProposalToken(cookies, kode));
  if (!view) return notFound();

  const limit = rateLimit(`pdf:${clientIp(request)}:${kode}`, 20, 10 * 60_000);
  if (!limit.allowed) {
    return new Response('Terlalu sering. Coba lagi beberapa menit lagi.', {
      status: 429,
      headers: { 'Retry-After': String(limit.retryAfter), 'Cache-Control': 'no-store' },
    });
  }
  const bytes = await proposalPdf(view, { siteUrl: pdfSiteUrl(url) });
  return pdfResponse(bytes, proposalFilename(kode, view.proposal.version));
};
