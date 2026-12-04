import type { APIRoute } from 'astro';
import { latestSentProposalView } from '../../../../features/quotes';
import { pdfSiteUrl } from '../../../../features/pdf/common';
import { proposalFilename, proposalPdf } from '../../../../features/pdf/proposal';
import { getDb } from '../../../../server/db';
import { guard, isUuid, seeOther } from '../../../../server/auth/guard';
import { pdfResponse } from '../../../../server/pdf/layout';

/** Proposal terkini yang sudah dikirim (PDF), untuk staf. Draf tidak dicetak. Izin `request.kelola`. */
export const GET: APIRoute = async ({ params, locals, url }) => {
  const g = guard(locals, 'request.kelola');
  if ('response' in g) return g.response;
  const id = params.id ?? '';
  if (!isUuid(id)) return seeOther('/dashboard/request');
  const view = await latestSentProposalView(getDb(), id);
  if (!view) return seeOther(`/dashboard/request/${id}`);
  const bytes = await proposalPdf(view, { siteUrl: pdfSiteUrl(url) });
  return pdfResponse(bytes, proposalFilename(view.request.code, view.proposal.version));
};
