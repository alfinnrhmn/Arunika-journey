import type { APIRoute } from 'astro';
import { safeBack } from '../../../../components/dashboard/lib';
import {
  claimRequest,
  convertToBooking,
  declineRequest,
  isQuoteError,
  releaseRequest,
  resendPaymentLink,
  startWork,
  type QuoteErrorCode,
} from '../../../../features/quotes';
import { guard, isUuid, seeOther } from '../../../../server/auth/guard';
import { getDb } from '../../../../server/db';

/**
 * Aksi tinjauan Request Private Trip (DB-03): `aksi` = mulai | ambil | lepas | tutup | booking | tautan. Izin `request.kelola`.
 * Siapa pelaku dan perannya diambil dari sesi, bukan dari form. Hasil dikembalikan ke halaman detail lewat
 * redirect 303 dengan kunci tetap (bukan teks dari masukan): `hasil=mulai|ambil|lepas|ditutup` atau
 * `galat=tidak-ditemukan|status|sudah-ada-pic|bukan-pic|alasan|aksi`. Aturan status ada di domain
 * (features/quotes/admin.ts), bukan di sini: tombol di halaman hanya mengikuti apa yang boleh.
 */
const ERROR_KEY: Record<QuoteErrorCode, string> = {
  request_not_found: 'tidak-ditemukan',
  invalid_state: 'status',
  already_assigned: 'sudah-ada-pic',
  forbidden: 'bukan-pic',
  reason_required: 'alasan',
  invalid_input: 'status',
  too_many_requests: 'status',
  // Kode proposal tidak pernah dilempar oleh aksi tinjauan; dipetakan agar pemetaan ini tetap lengkap.
  invalid_proposal: 'status',
  proposal_not_found: 'tidak-ditemukan',
  proposal_expired: 'status',
};

export const POST: APIRoute = async ({ params, request, locals }) => {
  const g = guard(locals, 'request.kelola');
  if ('response' in g) return g.response;

  const id = params.id ?? '';
  if (!isUuid(id)) return seeOther('/dashboard/request?galat=tidak-ditemukan');

  let form: FormData | null = null;
  try {
    form = await request.formData();
  } catch {
    form = null;
  }
  const field = (name: string, max: number) => String(form?.get(name) ?? '').slice(0, max);
  const back = safeBack(field('balik', 300) || null, '/dashboard/request');
  const to = (query: string) =>
    seeOther(`/dashboard/request/${id}?${query}&balik=${encodeURIComponent(back)}`);

  const db = getDb();
  const actor = { id, actorId: g.staff.id, role: g.staff.role };
  const aksi = field('aksi', 12);
  try {
    switch (aksi) {
      case 'mulai':
        await startWork(db, actor);
        return to('hasil=mulai');
      case 'ambil':
        await claimRequest(db, actor);
        return to('hasil=ambil');
      case 'lepas':
        await releaseRequest(db, actor);
        return to('hasil=lepas');
      case 'tutup':
        await declineRequest(db, { ...actor, reason: field('alasan', 1000) });
        return to('hasil=ditutup');
      case 'booking':
        // Dari proposal yang sudah disetujui pelanggan; angka diambil dari proposal di server, bukan dari form.
        await convertToBooking(db, { requestId: id, actorId: g.staff.id });
        return to('hasil=booking');
      case 'tautan':
        await resendPaymentLink(db, { requestId: id, actorId: g.staff.id });
        return to('hasil=tautan');
      default:
        return to('galat=aksi');
    }
  } catch (e) {
    if (isQuoteError(e)) {
      const key = ERROR_KEY[e.code];
      // Permintaan tidak ada: tidak ada halaman detail untuk kembali, jadi ke daftar.
      if (e.code === 'request_not_found') return seeOther(`/dashboard/request?galat=${key}`);
      return to(`galat=${key}`);
    }
    throw e;
  }
};
