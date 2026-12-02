import type { APIRoute } from 'astro';
import { attempt, declineCancelRequest } from '../../../../features/booking';
import { getDb } from '../../../../server/db';
import { guard, isUuid, seeOther } from '../../../../server/auth/guard';

/**
 * Menolak pengajuan pembatalan dari pelanggan (izin `reservasi.kelola`). Alasan wajib dan dikirim ke pelanggan lewat
 * email; booking tetap Confirmed. Hasil: `hasil=batal-ditolak` atau `galat=alasan|status|tidak-ditemukan`.
 */
export const POST: APIRoute = async ({ params, request, locals }) => {
  const g = guard(locals, 'reservasi.kelola');
  if ('response' in g) return g.response;

  const id = params.id ?? '';
  if (!isUuid(id)) return seeOther('/dashboard/reservasi');
  const back = (query: string) => seeOther(`/dashboard/reservasi/${id}?${query}`);

  let reason = '';
  try {
    const v = (await request.formData()).get('alasan');
    reason = typeof v === 'string' ? v.trim().slice(0, 600) : '';
  } catch {
    return back('galat=alasan');
  }
  const result = await attempt(() =>
    declineCancelRequest(getDb(), { bookingId: id, actorId: g.staff.id, reason }),
  );
  if (!result.ok) {
    const KEY: Record<string, string> = {
      reason_required: 'alasan',
      booking_not_found: 'tidak-ditemukan',
    };
    return back(`galat=${KEY[result.error.code] ?? 'status'}`);
  }
  return back('hasil=batal-ditolak');
};
