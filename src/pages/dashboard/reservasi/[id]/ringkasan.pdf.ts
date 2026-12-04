import type { APIRoute } from 'astro';
import {
  bookingSummaryPdf,
  loadBookingSummary,
  summaryFilename,
} from '../../../../features/pdf/booking-summary';
import { pdfSiteUrl } from '../../../../features/pdf/common';
import { getDb } from '../../../../server/db';
import { guard, isUuid, seeOther } from '../../../../server/auth/guard';
import { pdfResponse } from '../../../../server/pdf/layout';

/** Ringkasan reservasi (PDF) untuk staf, misalnya untuk dikirim lewat WhatsApp. Izin `reservasi.kelola`. */
export const GET: APIRoute = async ({ params, locals, url }) => {
  const g = guard(locals, 'reservasi.kelola');
  if ('response' in g) return g.response;
  const id = params.id ?? '';
  if (!isUuid(id)) return seeOther('/dashboard/reservasi');
  const input = await loadBookingSummary(getDb(), id, pdfSiteUrl(url));
  if (!input) return seeOther(`/dashboard/reservasi/${id}?galat=pdf`);
  return pdfResponse(await bookingSummaryPdf(input), summaryFilename(input.view.code));
};
